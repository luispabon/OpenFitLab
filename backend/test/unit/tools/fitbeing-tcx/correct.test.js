'use strict';

const { describe, it } = require('node:test');
const { strictEqual, deepStrictEqual, ok, throws } = require('node:assert/strict');
const {
  correctTimes,
  detectPadding,
} = require('../../../../src/tools/fitbeing-tcx/correct');

const T0 = Date.UTC(2026, 0, 1, 8, 0, 0);
const YEAR_MS = 365 * 86400000;

function flatTrack(count, spacingMs = 1000) {
  return {
    times: Array.from({ length: count }, (_, i) => T0 + i * spacingMs),
    hr: new Array(count).fill(0),
    cad: new Array(count).fill(0),
    watts: new Array(count).fill(0),
  };
}

// Two slow components keep the heart rate moving so drops are locatable.
function primaryHr(seconds) {
  return (
    120 +
    25 * Math.sin(seconds / 37) +
    12 * Math.sin(seconds / 11 + 1.3) +
    8 * Math.sin(seconds / 301)
  );
}

function unrelatedHr(seconds) {
  return 110 + 30 * Math.sin(seconds / 211) + 10 * Math.sin(seconds / 53 + 0.7);
}

function buildTrack({ count, hrAt, cadAt, padCount = 0, padCadence = 80 }) {
  const track = { times: [], hr: [], cad: [], watts: [] };
  for (let j = 0; j < count; j++) {
    track.times.push(T0 + 2000 * j);
    track.hr.push(hrAt(j));
    track.cad.push(cadAt(j));
    track.watts.push(null);
  }
  for (let p = 0; p < padCount; p++) {
    track.times.push(T0 + 2000 * (count + p));
    track.hr.push(track.hr[count - 1]);
    track.cad.push(padCadence);
    track.watts.push(null);
  }
  return track;
}

function referenceFrom(fn, lastSecond) {
  const hr = [];
  for (let k = 0; k <= lastSecond; k++) hr.push({ time: T0 + k * 1000, value: fn(k) });
  return { hr };
}

// 1777 real samples sampled from a 1 Hz reference, with 5/10/8-sample blocks cut out
// and 30 padded points appended; true lags are 0, 10, 30 and 46 s.
function recoveryFixture() {
  const total = 1800;
  const dropped = new Set();
  for (const [start, length] of [
    [400, 5],
    [900, 10],
    [1400, 8],
  ]) {
    for (let i = start; i < start + length; i++) dropped.add(i);
  }
  const trueIndex = [];
  for (let i = 0; i < total; i++) if (!dropped.has(i)) trueIndex.push(i);
  const track = buildTrack({
    count: trueIndex.length,
    hrAt: (j) => primaryHr(2 * trueIndex[j]),
    cadAt: (j) => 76 + (j % 7),
    padCount: 30,
  });
  return { track, reference: referenceFrom(primaryHr, 2 * (total - 1)), realCount: trueIndex.length };
}

describe('detectPadding', () => {
  it('treats a trailing constant run of at least 10 points as padding and keeps its first sample', () => {
    const track = flatTrack(30);
    for (let i = 0; i < 18; i++) track.hr[i] = 100 + i;
    strictEqual(detectPadding(track), 19);
  });

  it('keeps a trailing constant run of 9 points', () => {
    const track = flatTrack(30);
    for (let i = 0; i < 21; i++) track.hr[i] = 100 + i;
    strictEqual(detectPadding(track), 30);
  });

  it('stops at the first channel that changes, even when HR stays constant', () => {
    const track = flatTrack(40);
    for (let i = 0; i < 20; i++) track.hr[i] = 100 + i;
    for (let i = 0; i < 30; i++) track.cad[i] = 60 + i;
    strictEqual(detectPadding(track), 31);
  });

  it('ignores channels with no values at all', () => {
    const track = flatTrack(20);
    track.hr = new Array(20).fill(null);
    track.watts = new Array(20).fill(null);
    for (let i = 0; i < 10; i++) track.cad[i] = 60 + i;
    strictEqual(detectPadding(track), 11);

    const noChannels = flatTrack(20);
    noChannels.hr = new Array(20).fill(null);
    noChannels.cad = new Array(20).fill(null);
    noChannels.watts = new Array(20).fill(null);
    strictEqual(detectPadding(noChannels), 20);
  });

  it('treats a fully constant track as having no padding', () => {
    const track = flatTrack(40);
    strictEqual(detectPadding(track), 40);
    const result = correctTimes(track, null);
    strictEqual(result.method, 'unchanged');
    strictEqual(result.keepCount, 40);
    strictEqual(result.paddingCount, 0);
  });

  it('ignores a zeros-only watts channel instead of trimming everything', () => {
    const track = flatTrack(30);
    track.hr = new Array(30).fill(null);
    track.cad = new Array(30).fill(null);
    strictEqual(detectPadding(track), 30);
  });

  it('treats a plateau over half the track as a standstill, not padding', () => {
    const track = flatTrack(40);
    for (let i = 0; i < 15; i++) track.hr[i] = 100 + i;
    strictEqual(detectPadding(track), 40);
  });

  it('still treats a plateau of exactly half the track as padding', () => {
    const track = flatTrack(40);
    for (let i = 0; i < 20; i++) track.hr[i] = 100 + i;
    strictEqual(detectPadding(track), 21);
  });

  it('handles fewer than two points', () => {
    strictEqual(detectPadding(flatTrack(1)), 1);
    strictEqual(detectPadding(flatTrack(0)), 0);
  });

  it('honours a custom minPadding', () => {
    const track = flatTrack(30);
    for (let i = 0; i < 21; i++) track.hr[i] = 100 + i;
    strictEqual(detectPadding(track, { minPadding: 9 }), 22);
  });
});

describe('correctTimes with a matching reference', () => {
  const { track, reference, realCount } = recoveryFixture();
  const result = correctTimes(track, reference);

  it('detects the padding and keeps the repeated boundary sample', () => {
    strictEqual(result.method, 'aligned');
    strictEqual(result.keepCount, realCount + 1);
    strictEqual(result.paddingCount, 29);
    strictEqual(result.times.length, realCount + 1);
  });

  it('recovers the three planted drops within 2 s and 15 samples', () => {
    const expected = [
      { index: 400, sizeSeconds: 10 },
      { index: 895, sizeSeconds: 20 },
      { index: 1385, sizeSeconds: 16 },
    ];
    strictEqual(result.report.jumps.length, expected.length);
    for (const want of expected) {
      const found = result.report.jumps.find(
        (jump) => Math.abs(jump.index - want.index) <= 15
      );
      ok(found, `no jump within 15 samples of index ${want.index}`);
      ok(
        Math.abs(found.sizeSeconds - want.sizeSeconds) <= 2,
        `jump at ${found.index} has size ${found.sizeSeconds}, expected ${want.sizeSeconds}`
      );
      strictEqual(found.timeMs, result.times[found.index]);
    }
    strictEqual(result.report.totalDropSeconds, 46);
  });

  it('reports correlations and a passing gate', () => {
    ok(result.report.corrAligned > 0.99);
    ok(result.report.corrAligned > result.report.corrUniform);
    deepStrictEqual(result.report.gate, { passed: true, reasons: [] });
    strictEqual(result.report.lagStartSeconds, 0);
    strictEqual(result.report.lagEndSeconds, 46);
  });

  it('returns strictly increasing corrected times', () => {
    for (let i = 1; i < result.times.length; i++) {
      ok(result.times[i] > result.times[i - 1]);
    }
  });
});

describe('correctTimes gate reasons', () => {
  const { track, reference } = recoveryFixture();

  it('reports lags within the margin of both lag limits', () => {
    const result = correctTimes(track, reference, { lagMin: -3, lagMax: 50 });
    strictEqual(result.method, 'stretch');
    const { reasons } = result.report.gate;
    ok(reasons.some((reason) => reason.includes('within 5 s of lagMin -3')));
    ok(reasons.some((reason) => reason.includes('within 5 s of lagMax 50')));
  });

  it('reports a total drop outside the padding range', () => {
    const padded = buildTrack({
      count: 600,
      hrAt: (j) => primaryHr(2 * j),
      cadAt: (j) => 76 + (j % 7),
      padCount: 300,
    });
    const result = correctTimes(padded, referenceFrom(primaryHr, 1198));
    strictEqual(result.method, 'stretch');
    ok(result.report.gate.reasons.some((reason) => reason.includes('of padding')));
  });

  it('reports reference coverage below minCoverage', () => {
    const partial = buildTrack({
      count: 1200,
      hrAt: (j) => primaryHr(2 * j),
      cadAt: (j) => 76 + (j % 7),
      padCount: 20,
    });
    const result = correctTimes(partial, referenceFrom(primaryHr, 800));
    strictEqual(result.method, 'stretch');
    strictEqual(result.report.gate.passed, false);
    ok(result.report.gate.reasons.some((reason) => reason.includes('reference coverage')));
  });

  it('reports unavailable baseline correlations instead of passing the margin check', () => {
    const shifted = buildTrack({
      count: 600,
      hrAt: (j) => primaryHr(2 * j + 150),
      cadAt: (j) => 76 + (j % 7),
      padCount: 20,
    });
    const late = { hr: [] };
    const firstSecond = 2 * 599 + 100;
    for (let k = 0; k <= 400; k++) {
      late.hr.push({ time: T0 + (firstSecond + k) * 1000, value: primaryHr(firstSecond + k) });
    }
    const result = correctTimes(shifted, late);
    strictEqual(result.report.corrRaw, null);
    strictEqual(result.report.corrUniform, null);
    ok(Number.isFinite(result.report.corrAligned));
    ok(
      result.report.gate.reasons.includes(
        'raw and uniform correlations are unavailable for comparison'
      )
    );
  });

  it('ignores a stray reference sample far outside the track', () => {
    const { track: recoveryTrack, reference: recoveryReference } = recoveryFixture();
    const baseline = correctTimes(recoveryTrack, recoveryReference);
    const stray = {
      hr: recoveryReference.hr.concat([{ time: T0 + YEAR_MS, value: 140 }]),
    };
    const started = Date.now();
    const result = correctTimes(recoveryTrack, stray);
    ok(Date.now() - started < 5000);
    strictEqual(result.method, baseline.method);
    deepStrictEqual(result.times, baseline.times);
    deepStrictEqual(result.report.jumps, baseline.report.jumps);
  });
});

describe('correctTimes fallbacks', () => {
  const count = 1200;
  const track = buildTrack({
    count,
    hrAt: (j) => primaryHr(2 * j),
    cadAt: (j) => 76 + (j % 7),
    padCount: 20,
  });

  it('fails the gate and stretches on an uncorrelated reference', () => {
    const result = correctTimes(track, referenceFrom(unrelatedHr, 2 * (count - 1)));
    strictEqual(result.method, 'stretch');
    strictEqual(result.keepCount, count + 1);
    strictEqual(result.paddingCount, 19);
    strictEqual(result.report.gate.passed, false);
    ok(result.report.gate.reasons.some((reason) => reason.includes('aligned correlation')));
    ok(result.report.corrAligned < 0.7);
    strictEqual(result.times[result.times.length - 1], track.times[track.times.length - 1]);
    ok(result.times[1] - result.times[0] > 2000);
  });

  it('reports only the overlap problem when the reference misses the track entirely', () => {
    const future = {
      hr: referenceFrom(primaryHr, 100).hr.map((p) => ({ ...p, time: p.time + YEAR_MS })),
    };
    const result = correctTimes(track, future);
    strictEqual(result.method, 'stretch');
    strictEqual(result.report.corrAligned, null);
    deepStrictEqual(result.report.gate, {
      passed: false,
      reasons: ['no overlapping reference heart rate'],
    });
  });

  it('stretches without a reference when padding exists', () => {
    const result = correctTimes(track, null);
    strictEqual(result.method, 'stretch');
    strictEqual(result.paddingCount, 19);
    strictEqual(result.report.corrRaw, null);
    strictEqual(result.report.corrUniform, null);
    strictEqual(result.report.corrAligned, null);
    strictEqual(result.report.gate, null);
    deepStrictEqual(result.report.jumps, []);
    strictEqual(result.report.lagStartSeconds, null);
    strictEqual(result.times[0], track.times[0]);
    strictEqual(result.times[result.times.length - 1], track.times[track.times.length - 1]);
  });

  it('leaves times unchanged without reference or padding', () => {
    const plain = buildTrack({
      count: 50,
      hrAt: (j) => 100 + j,
      cadAt: (j) => 70 + (j % 5),
    });
    const result = correctTimes(plain, null);
    strictEqual(result.method, 'unchanged');
    strictEqual(result.paddingCount, 0);
    deepStrictEqual(result.times, plain.times);
    strictEqual(result.report.gate, null);
  });

  it('leaves a single kept sample unchanged', () => {
    const single = flatTrack(1);
    const result = correctTimes(single, null);
    strictEqual(result.method, 'unchanged');
    strictEqual(result.keepCount, 1);
    deepStrictEqual(result.times, single.times);
  });

  it('honours option overrides', () => {
    const result = correctTimes(track, null, { minPadding: 10, lagMin: -60, lagMax: 60 });
    strictEqual(result.keepCount, count + 1);
  });
});

describe('correctTimes input validation', () => {
  const valid = flatTrack(20);

  it('rejects a missing or malformed track', () => {
    throws(() => correctTimes(null, null), /track must be an object/);
    throws(() => correctTimes({ times: [] }, null), /track.hr must be an array/);
  });

  it('rejects channels of different lengths', () => {
    const track = { ...valid, hr: valid.hr.slice(0, 19) };
    throws(() => correctTimes(track, null), /track.hr has 19 values, expected 20/);
  });

  it('rejects times that are not strictly ascending', () => {
    const track = {
      ...valid,
      times: valid.times.map((time, i) => (i === 10 ? valid.times[9] : time)),
    };
    throws(() => correctTimes(track, null), /strictly ascending/);
  });

  it('rejects non-finite times', () => {
    const track = { ...valid, times: valid.times.map((t, i) => (i === 5 ? NaN : t)) };
    throws(() => correctTimes(track, null), /track.times\[5\] must be a finite number/);
  });

  it('rejects a malformed or unsorted reference', () => {
    throws(() => correctTimes(valid, {}), /reference.hr must be an array/);
    throws(
      () =>
        correctTimes(valid, {
          hr: [
            { time: T0 + 2000, value: 100 },
            { time: T0, value: 100 },
          ],
        }),
      /ascending by time/
    );
  });
});
