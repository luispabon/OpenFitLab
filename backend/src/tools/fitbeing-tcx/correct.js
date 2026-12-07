'use strict';

// Fitbeing WB50 TCX timestamp correction: trailing-padding detection plus a
// monotone-lag DP fitted against a reference heart-rate stream.

const DEFAULTS = {
  minPadding: 10,
  lagMin: -180,
  lagMax: 300,
  jumpOpen: 5,
  jumpPerSecond: 0.1,
  huberDelta: 1,
  missCost: 1,
  priorWeight: 0.01,
  tcxWindow: 91,
  refWindow: 181,
  maxRefGapMs: 5000,
  gateMinCorr: 0.7,
  gateMargin: 0.02,
  limitMarginSeconds: 5,
  minCoverage: 0.9,
  dropRatioMin: 0.5,
  dropRatioMax: 1.5,
};

function resolveOptions(opts) {
  const resolved = { ...DEFAULTS };
  for (const key of Object.keys(resolved)) {
    if (opts[key] !== undefined) resolved[key] = opts[key];
  }
  return resolved;
}

function detectPadding(track, opts = {}) {
  const times = track && track.times;
  const n = Array.isArray(times) ? times.length : 0;
  if (n < 2) return n;

  const minPadding = opts.minPadding ?? DEFAULTS.minPadding;
  const last = n - 1;
  const channels = [track.hr, track.cad, track.watts].filter(
    (channel) => Array.isArray(channel) && channel.some((value) => value != null)
  );
  if (channels.length === 0) return n;

  let start = last;
  while (start > 0) {
    const prev = start - 1;
    const same = channels.every(
      (channel) => channel[prev] != null && channel[prev] === channel[last]
    );
    if (!same) break;
    start = prev;
  }
  const run = n - start;
  if (run === n || run < minPadding || run > n / 2) return n;
  // The repeated value was real at least once, so keep the run's first sample.
  return start + 1;
}

function toNumbers(values) {
  return values.map((value) => (typeof value === 'number' && Number.isFinite(value) ? value : NaN));
}

function movingMean(values, window) {
  const n = values.length;
  const half = Math.floor(window / 2);
  const sum = new Array(n + 1).fill(0);
  const count = new Array(n + 1).fill(0);
  for (let i = 0; i < n; i++) {
    const present = !Number.isNaN(values[i]);
    sum[i + 1] = sum[i] + (present ? values[i] : 0);
    count[i + 1] = count[i] + (present ? 1 : 0);
  }
  const means = new Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - half);
    const hi = Math.min(n, i + half + 1);
    const seen = count[hi] - count[lo];
    means[i] = seen > 0 ? (sum[hi] - sum[lo]) / seen : NaN;
  }
  return means;
}

// Band-pass (subtract moving mean) then z-score over the non-missing values.
function feature(values, window) {
  const mean = movingMean(values, window);
  const out = new Array(values.length);
  let sumSquares = 0;
  let seen = 0;
  for (let i = 0; i < values.length; i++) {
    if (Number.isNaN(values[i])) {
      out[i] = NaN;
      continue;
    }
    out[i] = values[i] - mean[i];
    sumSquares += out[i] * out[i];
    seen++;
  }
  const std = seen > 0 ? Math.sqrt(sumSquares / seen) : 0;
  return std > 0 ? out.map((value) => value / std) : out;
}

function huber(residual, delta) {
  const abs = Math.abs(residual);
  return abs <= delta ? 0.5 * abs * abs : delta * (abs - 0.5 * delta);
}

// HR <= 0 and non-finite values are missing, so they never reach interpolation.
function prepareReference(reference) {
  if (!reference || typeof reference !== 'object' || !Array.isArray(reference.hr)) {
    throw new Error('reference.hr must be an array');
  }
  const times = [];
  const values = [];
  for (let i = 0; i < reference.hr.length; i++) {
    const point = reference.hr[i];
    if (!point || !Number.isFinite(point.time)) {
      throw new Error(`reference.hr[${i}].time must be a finite number`);
    }
    if (i > 0 && point.time < reference.hr[i - 1].time) {
      throw new Error('reference.hr must be ascending by time');
    }
    if (Number.isFinite(point.value) && point.value > 0) {
      times.push(point.time);
      values.push(point.value);
    }
  }
  return { times, values };
}

function interpolateReference(ref, time, maxGapMs) {
  const { times, values } = ref;
  if (times.length === 0) return NaN;
  if (time < times[0] || time > times[times.length - 1]) return NaN;

  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= time) lo = mid;
    else hi = mid - 1;
  }
  if (times[lo] === time) return values[lo];
  if (lo + 1 >= times.length) return NaN;
  const gap = times[lo + 1] - times[lo];
  if (gap <= 0) return values[lo];
  if (gap > maxGapMs) return NaN;
  return values[lo] + ((time - times[lo]) / gap) * (values[lo + 1] - values[lo]);
}

// Grid only covers the reachable lag range plus the feature half-window, so stray
// reference timestamps far outside the track cannot allocate huge arrays.
function buildReferenceGrid(ref, trackTimes, opts) {
  const refStart = ref.times[0];
  const refEnd = ref.times[ref.times.length - 1];
  if (trackTimes.length === 0) return { start: 0, values: [] };
  const halfWindowMs = (opts.refWindow / 2) * 1000;
  const low = trackTimes[0] + Math.round(opts.lagMin) * 1000 - halfWindowMs;
  const high = trackTimes[trackTimes.length - 1] + Math.round(opts.lagMax) * 1000 + halfWindowMs;
  const start = refStart + Math.max(0, Math.floor((low - refStart) / 1000)) * 1000;
  const end = Math.min(high, refEnd);
  if (!(end >= start)) return { start: 0, values: [] };
  const count = Math.floor((end - start) / 1000) + 1;
  const values = new Array(count);
  for (let k = 0; k < count; k++) {
    values[k] = interpolateReference(ref, start + k * 1000, opts.maxRefGapMs);
  }
  return { start, values };
}

function runDp(zTrack, zRef, baseIndex, opts) {
  const m = zTrack.length;
  const lagMin = Math.round(opts.lagMin);
  const lagMax = Math.round(opts.lagMax);
  const states = lagMax - lagMin + 1;
  if (states < 1) throw new Error('lagMin must not exceed lagMax');
  if (states > 32767) throw new Error('lag range too wide for Int16 backpointers');
  const gridSize = zRef.length;

  const emission = (j, s) => {
    const value = zTrack[j];
    const k = baseIndex[j] + lagMin + s;
    if (Number.isNaN(value) || k < 0 || k >= gridSize) return opts.missCost;
    const ref = zRef[k];
    if (Number.isNaN(ref)) return opts.missCost;
    return huber(value - ref, opts.huberDelta);
  };

  const backpointers = new Int16Array(m * states);
  let cost = new Float64Array(states);
  let next = new Float64Array(states);
  for (let s = 0; s < states; s++) {
    cost[s] = emission(0, s) + opts.priorWeight * Math.abs(lagMin + s);
  }

  for (let j = 1; j < m; j++) {
    let bestA = Infinity;
    let bestIndex = -1;
    for (let s = 0; s < states; s++) {
      const lag = lagMin + s;
      const stay = cost[s];
      const jump = bestA + opts.jumpOpen + opts.jumpPerSecond * lag;
      if (jump < stay) {
        next[s] = jump;
        backpointers[j * states + s] = bestIndex;
      } else {
        next[s] = stay;
        backpointers[j * states + s] = s;
      }
      // Exclusive update: a jump must strictly increase the lag.
      const candidate = cost[s] - opts.jumpPerSecond * lag;
      if (candidate <= bestA) {
        bestA = candidate;
        bestIndex = s;
      }
    }
    const swap = cost;
    cost = next;
    next = swap;
    for (let s = 0; s < states; s++) cost[s] += emission(j, s);
  }

  let state = 0;
  for (let s = 1; s < states; s++) {
    if (cost[s] < cost[state]) state = s;
  }
  const lags = new Array(m);
  lags[m - 1] = lagMin + state;
  for (let j = m - 1; j > 0; j--) {
    state = backpointers[j * states + state];
    lags[j - 1] = lagMin + state;
  }
  return lags;
}

function stretchToEnd(times, keepCount) {
  const real = times.slice(0, keepCount);
  if (keepCount < 2) return real;
  const start = times[0];
  const end = times[times.length - 1];
  const span = real[real.length - 1] - start;
  if (!(span > 0)) return real;
  const factor = (end - start) / span;
  return real.map((time) => start + (time - start) * factor);
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    meanX += xs[i];
    meanY += ys[i];
  }
  meanX /= n;
  meanY /= n;
  let sumXY = 0;
  let sumXX = 0;
  let sumYY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    sumXY += dx * dy;
    sumXX += dx * dx;
    sumYY += dy * dy;
  }
  if (!(sumXX > 0) || !(sumYY > 0)) return null;
  return sumXY / Math.sqrt(sumXX * sumYY);
}

function correlate(hr, times, ref, maxGapMs) {
  const xs = [];
  const ys = [];
  for (let j = 0; j < times.length; j++) {
    const value = hr[j];
    if (!Number.isFinite(value)) continue;
    const refValue = interpolateReference(ref, times[j], maxGapMs);
    if (Number.isNaN(refValue)) continue;
    xs.push(value);
    ys.push(refValue);
  }
  return pearson(xs, ys);
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function evaluateGate(input, opts) {
  const { corrRaw, corrUniform, corrAligned } = input;
  if (corrAligned === null) {
    return { passed: false, reasons: ['no overlapping reference heart rate'] };
  }
  const reasons = [];
  const aligned = round3(corrAligned);
  if (!(corrAligned >= opts.gateMinCorr)) {
    reasons.push(`aligned correlation ${aligned} is below ${opts.gateMinCorr}`);
  }
  const baseline = Math.max(corrRaw ?? -Infinity, corrUniform ?? -Infinity);
  if (!Number.isFinite(baseline)) {
    reasons.push('raw and uniform correlations are unavailable for comparison');
  } else if (!(corrAligned >= baseline + opts.gateMargin)) {
    reasons.push(
      `aligned correlation ${aligned} does not beat raw/uniform best ${round3(baseline)} by ${opts.gateMargin}`
    );
  }
  if (!(input.coverage >= opts.minCoverage)) {
    reasons.push(`reference coverage ${round3(input.coverage)} is below ${opts.minCoverage}`);
  }
  const lagMin = Math.round(opts.lagMin);
  const lagMax = Math.round(opts.lagMax);
  const margin = opts.limitMarginSeconds;
  if (input.lagStart <= lagMin + margin) {
    reasons.push(`start lag ${input.lagStart} s is within ${margin} s of lagMin ${lagMin}`);
  }
  if (input.lagEnd >= lagMax - margin) {
    reasons.push(`end lag ${input.lagEnd} s is within ${margin} s of lagMax ${lagMax}`);
  }
  if (input.paddingSeconds > 0) {
    const min = opts.dropRatioMin * input.paddingSeconds;
    const max = opts.dropRatioMax * input.paddingSeconds;
    if (!(input.totalDrop >= min && input.totalDrop <= max)) {
      reasons.push(`total drop ${input.totalDrop} s is outside ${min}-${max} s of padding`);
    }
  }
  return { passed: reasons.length === 0, reasons };
}

function validateTrack(track) {
  if (!track || typeof track !== 'object') throw new Error('track must be an object');
  const channels = ['times', 'hr', 'cad', 'watts'];
  for (const key of channels) {
    if (!Array.isArray(track[key])) throw new Error(`track.${key} must be an array`);
  }
  const times = track.times;
  for (const key of channels.slice(1)) {
    if (track[key].length !== times.length) {
      throw new Error(`track.${key} has ${track[key].length} values, expected ${times.length}`);
    }
  }
  for (let i = 0; i < times.length; i++) {
    if (!Number.isFinite(times[i])) throw new Error(`track.times[${i}] must be a finite number`);
    if (i > 0 && !(times[i] > times[i - 1])) {
      throw new Error(`track.times must be strictly ascending (index ${i})`);
    }
  }
}

function assertIncreasing(times, label) {
  for (let i = 1; i < times.length; i++) {
    if (!(times[i] > times[i - 1])) {
      throw new Error(`${label} times are not strictly increasing at index ${i}`);
    }
  }
}

function correctTimes(track, reference, opts = {}) {
  const resolved = resolveOptions(opts);
  validateTrack(track);
  const ref = reference == null ? null : prepareReference(reference);

  const n = track.times.length;
  const keepCount = detectPadding(track, { minPadding: resolved.minPadding });
  const paddingCount = n - keepCount;
  const hr = toNumbers(track.hr);
  const report = {
    corrRaw: null,
    corrUniform: null,
    corrAligned: null,
    lagStartSeconds: null,
    lagEndSeconds: null,
    totalDropSeconds: null,
    jumps: [],
    gate: null,
  };

  const stretchTimes = stretchToEnd(track.times, keepCount);
  let alignedTimes = null;

  if (ref) {
    const grid = buildReferenceGrid(ref, track.times, resolved);
    const zRef = feature(grid.values, resolved.refWindow);
    const zTrack = feature(hr.slice(0, keepCount), resolved.tcxWindow);
    const baseIndex = new Array(keepCount);
    for (let j = 0; j < keepCount; j++) {
      baseIndex[j] = Math.round((track.times[j] - grid.start) / 1000);
    }

    const lags = keepCount > 0 ? runDp(zTrack, zRef, baseIndex, resolved) : [];
    alignedTimes = lags.map((lag, j) => track.times[j] + lag * 1000);

    let covered = 0;
    for (let j = 0; j < lags.length; j++) {
      const k = baseIndex[j] + lags[j];
      if (k >= 0 && k < zRef.length && !Number.isNaN(zRef[k])) covered++;
    }
    const coverage = keepCount > 0 ? covered / keepCount : 0;

    report.corrRaw = correlate(hr, track.times.slice(0, keepCount), ref, resolved.maxRefGapMs);
    report.corrUniform = correlate(hr, stretchTimes, ref, resolved.maxRefGapMs);
    report.corrAligned = correlate(hr, alignedTimes, ref, resolved.maxRefGapMs);

    if (lags.length > 0) {
      for (let j = 1; j < lags.length; j++) {
        if (lags[j] > lags[j - 1]) {
          report.jumps.push({
            index: j,
            timeMs: alignedTimes[j],
            sizeSeconds: lags[j] - lags[j - 1],
          });
        }
      }
      report.lagStartSeconds = lags[0];
      report.lagEndSeconds = lags[lags.length - 1];
      report.totalDropSeconds = report.lagEndSeconds - report.lagStartSeconds;
    }

    const paddingSeconds =
      paddingCount > 0 ? (track.times[n - 1] - track.times[keepCount - 1]) / 1000 : 0;
    report.gate = evaluateGate(
      {
        corrRaw: report.corrRaw,
        corrUniform: report.corrUniform,
        corrAligned: report.corrAligned,
        lagStart: report.lagStartSeconds,
        lagEnd: report.lagEndSeconds,
        totalDrop: report.totalDropSeconds,
        paddingSeconds,
        coverage,
      },
      resolved
    );
  }

  let method;
  let times;
  if (keepCount < 2) {
    method = 'unchanged';
    times = track.times.slice(0, keepCount);
  } else if (report.gate && report.gate.passed) {
    method = 'aligned';
    times = alignedTimes;
  } else if (paddingCount > 0) {
    method = 'stretch';
    times = stretchTimes;
  } else {
    method = 'unchanged';
    times = track.times.slice(0, keepCount);
  }
  assertIncreasing(times, method);

  return { method, keepCount, paddingCount, times, report };
}

module.exports = { correctTimes, detectPadding };
