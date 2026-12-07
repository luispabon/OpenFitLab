'use strict';

/**
 * Read and rewrite Fitbeing (Creek Wearable) TCX documents.
 *
 * parseTcx keeps the DOM plus a flat, document-order view of every Trackpoint so the
 * time-correction module can work on plain arrays. rewriteTcx puts corrected times back
 * into the received DOM and returns the serialized XML. Lap summary fields are left
 * untouched (the app recomputes stats from the streams), except that the first Lap
 * StartTime and a matching Activity Id move earlier when corrected times precede them.
 */

const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');

const TRACKPOINT_ELEMENT = 'Trackpoint';
const TIME_ELEMENT = 'Time';
const TRACK_ELEMENT = 'Track';
// Telemetry that moves to the new Trackpoint when a located point is split.
const DATA_CHILDREN = ['HeartRateBpm', 'Cadence', 'Extensions'];
const LOCATION_CHILDREN = ['Position', 'AltitudeMeters', 'DistanceMeters'];
const ZONE_SUFFIX_PATTERN = /(?:Z|[+-]\d{2}:?\d{2})$/i;

function isElement(node) {
  return Boolean(node) && node.nodeType === 1;
}

function localNameOf(node) {
  if (!node) return '';
  return (
    node.localName ||
    String(node.nodeName || '')
      .split(':')
      .pop()
  );
}

function elementChildren(el) {
  return Array.from(el.childNodes).filter(isElement);
}

function childByName(el, name) {
  return elementChildren(el).find((child) => localNameOf(child) === name) ?? null;
}

/** Namespace-agnostic descendant lookup: TCX children are default-namespace, TPX ones are not. */
function descendantsByLocalName(el, name) {
  const nodes = el.getElementsByTagNameNS('*', name);
  const out = [];
  for (let i = 0; i < nodes.length; i += 1) out.push(nodes[i]);
  return out;
}

function textOf(el) {
  return el && el.textContent != null ? String(el.textContent).trim() : '';
}

function numberOrNull(el) {
  if (!el) return null;
  const text = textOf(el);
  if (text === '') return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function hasZoneDesignator(text) {
  return ZONE_SUFFIX_PATTERN.test(String(text).trim());
}

function parseTimeMs(text, where) {
  const raw = String(text).trim();
  if (raw === '') throw new Error(`${where}: <Time> is empty`);
  // Fitbeing writes "2026-12-07T13:26:53.000" with no zone; the device clock is UTC.
  const ms = Date.parse(hasZoneDesignator(raw) ? raw : `${raw}Z`);
  if (Number.isNaN(ms)) throw new Error(`${where}: invalid <Time> value "${raw}"`);
  return ms;
}

function formatTimeMs(ms, withZone) {
  const iso = new Date(ms).toISOString();
  return withZone ? iso : iso.replace(/Z$/, '');
}

function hasLocation(el) {
  return LOCATION_CHILDREN.some((name) => childByName(el, name) !== null);
}

function hasData(el) {
  return DATA_CHILDREN.some((name) => childByName(el, name) !== null);
}

function readHr(el) {
  const hrEl = childByName(el, 'HeartRateBpm');
  if (!hrEl) return null;
  const valueEl = childByName(hrEl, 'Value');
  if (valueEl) return numberOrNull(valueEl);
  return elementChildren(hrEl).length === 0 ? numberOrNull(hrEl) : null;
}

function readTpxChild(el, name) {
  const extensions = childByName(el, 'Extensions');
  if (!extensions) return null;
  const tpx = descendantsByLocalName(extensions, 'TPX')[0];
  if (!tpx) return null;
  return descendantsByLocalName(tpx, name)[0] ?? null;
}

function readCad(el) {
  const runCadence = numberOrNull(readTpxChild(el, 'RunCadence'));
  if (runCadence !== null) return runCadence;
  return numberOrNull(childByName(el, 'Cadence'));
}

function readWatts(el) {
  return numberOrNull(readTpxChild(el, 'Watts'));
}

function parseDocument(xmlString) {
  try {
    // Silent onError keeps parser chatter off stderr; fatal errors still throw below.
    return new DOMParser({ onError: () => {} }).parseFromString(xmlString, 'application/xml');
  } catch (error) {
    throw new Error(`Invalid TCX XML: ${error.message}`, { cause: error });
  }
}

/**
 * Parse a TCX document into the DOM plus a flat view of its trackpoints.
 *
 * @param {string} xmlString
 * @returns {{ doc: Document, points: Array<{ el: Element, timeMs: number, hasLocation: boolean }>,
 *   track: { times: number[], hr: (number|null)[], cad: (number|null)[], watts: (number|null)[] },
 *   originalXml: string }}
 * @throws {Error} When the document has no single Activity or a Trackpoint has no valid Time
 */
function parseTcx(xmlString) {
  if (typeof xmlString !== 'string' || xmlString.trim() === '') {
    throw new Error('TCX input is empty');
  }

  const xml = xmlString.charCodeAt(0) === 0xfeff ? xmlString.slice(1) : xmlString;
  const doc = parseDocument(xml);
  const activities = descendantsByLocalName(doc, 'Activity');
  if (activities.length !== 1) {
    throw new Error(`TCX must contain exactly one Activity, found ${activities.length}`);
  }

  const trackpointElements = descendantsByLocalName(activities[0], TRACKPOINT_ELEMENT);
  if (trackpointElements.length === 0) {
    throw new Error('TCX Activity has no Trackpoints');
  }

  const points = [];
  const track = { times: [], hr: [], cad: [], watts: [] };

  trackpointElements.forEach((el, index) => {
    const where = `Trackpoint ${index + 1}`;
    const timeEl = childByName(el, TIME_ELEMENT);
    if (!timeEl) throw new Error(`${where}: missing <Time>`);

    const timeMs = parseTimeMs(textOf(timeEl), where);
    points.push({ el, timeMs, hasLocation: hasLocation(el) });
    track.times.push(timeMs);
    track.hr.push(readHr(el));
    track.cad.push(readCad(el));
    track.watts.push(readWatts(el));
  });

  return { doc, points, track, originalXml: xmlString };
}

function setElementText(el, text) {
  const doc = el.ownerDocument;
  while (el.firstChild) el.removeChild(el.firstChild);
  el.appendChild(doc.createTextNode(text));
}

function setTime(el, timeMs, withZone) {
  const timeEl = childByName(el, TIME_ELEMENT);
  if (!timeEl) throw new Error('rewriteTcx: Trackpoint has no <Time>');
  setElementText(timeEl, formatTimeMs(timeMs, withZone));
}

function stripDataChildren(el) {
  for (const name of DATA_CHILDREN) {
    const child = childByName(el, name);
    if (child) el.removeChild(child);
  }
}

/**
 * A located point cannot carry the corrected time without moving its location later, so the
 * original keeps its own time plus location and a new Trackpoint gets the corrected time and
 * the telemetry. Order is fixed up by reorderTrackpoints.
 */
function splitLocatedPoint(doc, el, timeMs, withZone) {
  const parent = el.parentNode;
  if (!parent) throw new Error('rewriteTcx: Trackpoint has no parent element');

  const timeEl = childByName(el, TIME_ELEMENT);
  const name = el.prefix ? `${el.prefix}:${localNameOf(el)}` : localNameOf(el);
  const splitPoint = doc.createElementNS(el.namespaceURI ?? null, name);

  const splitTime = doc.createElementNS(
    timeEl ? (timeEl.namespaceURI ?? null) : null,
    timeEl ? timeEl.nodeName : TIME_ELEMENT
  );
  splitTime.appendChild(doc.createTextNode(formatTimeMs(timeMs, withZone)));
  splitPoint.appendChild(splitTime);

  for (const childName of DATA_CHILDREN) {
    const child = childByName(el, childName);
    if (child) splitPoint.appendChild(el.removeChild(child));
  }

  parent.appendChild(splitPoint);
}

function reorderTrack(track) {
  const children = Array.from(track.childNodes);
  const entries = [];
  children.forEach((node, index) => {
    if (isElement(node) && localNameOf(node) === TRACKPOINT_ELEMENT) {
      entries.push({ node, index, order: entries.length });
    }
  });
  if (entries.length < 2) return;

  const sortable = entries.map((entry) => {
    const timeEl = childByName(entry.node, TIME_ELEMENT);
    if (!timeEl) throw new Error('rewriteTcx: Trackpoint has no <Time>');
    return {
      node: entry.node,
      order: entry.order,
      timeMs: parseTimeMs(textOf(timeEl), 'rewriteTcx'),
      locationOnly: hasLocation(entry.node) && !hasData(entry.node),
    };
  });

  sortable.sort(
    (a, b) =>
      a.timeMs - b.timeMs ||
      (a.locationOnly === b.locationOnly ? 0 : a.locationOnly ? -1 : 1) ||
      a.order - b.order
  );

  const slots = new Set(entries.map((entry) => entry.index));
  const rest = children.filter((_, index) => !slots.has(index));
  const ordered = [];
  let restIndex = 0;
  let pointIndex = 0;
  children.forEach((_, index) => {
    if (slots.has(index)) {
      ordered.push(sortable[pointIndex].node);
      pointIndex += 1;
    } else {
      ordered.push(rest[restIndex]);
      restIndex += 1;
    }
  });

  while (track.firstChild) track.removeChild(track.firstChild);
  for (const node of ordered) track.appendChild(node);
}

function reorderTrackpoints(doc) {
  for (const track of descendantsByLocalName(doc, TRACK_ELEMENT)) reorderTrack(track);
}

function earliestTrackpointMs(doc) {
  let earliest = null;
  for (const el of descendantsByLocalName(doc, TRACKPOINT_ELEMENT)) {
    const timeEl = childByName(el, TIME_ELEMENT);
    if (!timeEl) continue;
    const timeMs = parseTimeMs(textOf(timeEl), 'rewriteTcx');
    if (earliest === null || timeMs < earliest) earliest = timeMs;
  }
  return earliest;
}

/**
 * A corrected first sample can land before the original Lap start (negative lag) and the app
 * drops samples outside the lap. Move the first Lap StartTime, and a matching Activity Id,
 * earlier so the earliest Trackpoint is covered.
 */
function alignLapStartToEarliest(doc) {
  const lap = descendantsByLocalName(doc, 'Lap')[0];
  if (!lap) return;

  const startAttr = String(lap.getAttribute('StartTime') ?? '').trim();
  if (!startAttr) return;
  const startMs = parseTimeMs(startAttr, 'rewriteTcx Lap StartTime');

  const earliest = earliestTrackpointMs(doc);
  if (earliest === null || earliest >= startMs) return;

  lap.setAttribute('StartTime', formatTimeMs(earliest, hasZoneDesignator(startAttr)));

  const activity = descendantsByLocalName(doc, 'Activity')[0];
  const idEl = activity ? childByName(activity, 'Id') : null;
  if (!idEl) return;
  const idText = textOf(idEl);
  if (idText === startAttr) {
    setElementText(idEl, formatTimeMs(earliest, hasZoneDesignator(idText)));
  }
}

/**
 * Apply a correction result to a parsed TCX document.
 *
 * @param {ReturnType<typeof parseTcx>} parsed
 * @param {{ method: string, keepCount: number, paddingCount: number, times: number[] }} result
 * @returns {string} TCX XML
 */
function rewriteTcx(parsed, result) {
  if (!parsed || !parsed.doc || !Array.isArray(parsed.points)) {
    throw new Error('rewriteTcx requires the object returned by parseTcx');
  }
  if (!result || typeof result !== 'object') {
    throw new Error('rewriteTcx requires a correction result');
  }
  if (result.method === 'unchanged') {
    return parsed.originalXml != null
      ? parsed.originalXml
      : new XMLSerializer().serializeToString(parsed.doc);
  }
  if (result.method !== 'aligned' && result.method !== 'stretch') {
    throw new Error(`rewriteTcx: unknown method "${result.method}"`);
  }

  const { doc, points } = parsed;
  const keepCount = Number(result.keepCount);
  if (!Number.isInteger(keepCount) || keepCount < 1 || keepCount > points.length) {
    throw new Error(
      `rewriteTcx: keepCount ${result.keepCount} must be between 1 and ${points.length}`
    );
  }
  if (!Array.isArray(result.times) || result.times.length !== keepCount) {
    throw new Error('rewriteTcx: result.times must have one entry per kept Trackpoint');
  }

  const firstTimeEl = childByName(points[0].el, TIME_ELEMENT);
  const withZone = firstTimeEl ? hasZoneDesignator(textOf(firstTimeEl)) : true;

  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];

    if (i >= keepCount) {
      if (point.hasLocation) {
        stripDataChildren(point.el);
      } else if (point.el.parentNode) {
        point.el.parentNode.removeChild(point.el);
      }
      continue;
    }

    const timeMs = result.times[i];
    if (!Number.isFinite(timeMs)) {
      throw new Error(`rewriteTcx: result.times[${i}] is not a timestamp`);
    }
    if (timeMs === point.timeMs) continue;

    if (point.hasLocation) {
      splitLocatedPoint(doc, point.el, timeMs, withZone);
    } else {
      setTime(point.el, timeMs, withZone);
    }
  }

  reorderTrackpoints(doc);
  alignLapStartToEarliest(doc);
  return new XMLSerializer().serializeToString(doc);
}

module.exports = { parseTcx, rewriteTcx };
