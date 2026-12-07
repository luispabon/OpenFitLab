'use strict';

/**
 * Reference heart-rate loader for Fitbeing TCX time correction.
 *
 * The reference is another recording of the same session (watch FIT, phone TCX or GPX).
 * Only its heart-rate samples are used: they give the correction module an independent
 * timeline to align the Fitbeing track against.
 */

const FileParser = require('../../parsers/file-parser');
const { extractStreamDataPointsFromJSON } = require('../../utils/stream-extractor');
const { toTimestamp } = require('../../utils/transforms');

const HR_STREAM_TYPE = 'Heart Rate';

function toJson(value) {
  return value && typeof value.toJSON === 'function' ? value.toJSON() : value;
}

/**
 * Load heart-rate samples from a reference file. Uses the first activity that yields a
 * usable heart-rate stream. sports-lib may backfill heart rate into empty slots; that is
 * acceptable for a reference timeline.
 *
 * @param {Buffer} buffer - File contents
 * @param {string} extension - Lowercase extension without the dot (fit, tcx, gpx)
 * @param {string} [filename] - Original filename, for error messages
 * @returns {Promise<Array<{ time: number, value: number }>>} absolute epoch-ms samples, ascending
 * @throws {Error} When the file has no heart-rate data
 */
async function loadReferenceHr(buffer, extension, filename = '') {
  const event = await FileParser.parseFile(buffer, extension, filename);
  const eventJson = toJson(event) ?? {};
  const activities = typeof event.getActivities === 'function' ? event.getActivities() : [];
  const eventStartMs = toTimestamp(eventJson.startDate, null);

  for (const activity of activities) {
    const activityJson = toJson(activity);
    if (!activityJson) continue;

    const startMs = toTimestamp(activityJson.startDate, eventStartMs);
    if (startMs === null) continue;

    const streams = extractStreamDataPointsFromJSON(activityJson, startMs);
    const hrStream = streams.find((stream) => stream.type === HR_STREAM_TYPE);
    if (!hrStream) continue;

    const points = hrStream.dataPoints
      .filter(
        (point) => Number.isFinite(point.time) && typeof point.value === 'number' && point.value > 0
      )
      .map((point) => ({ time: point.time, value: point.value }))
      .sort((a, b) => a.time - b.time);

    if (points.length > 0) return points;
  }

  const label = filename ? ` in ${filename}` : '';
  throw new Error(`No heart-rate data found${label}`);
}

module.exports = { loadReferenceHr };
