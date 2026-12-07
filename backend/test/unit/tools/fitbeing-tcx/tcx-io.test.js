'use strict';

const { describe, it } = require('node:test');
const { deepStrictEqual, ok, strictEqual, throws } = require('node:assert/strict');
const { parseTcx, rewriteTcx } = require('../../../../src/tools/fitbeing-tcx/tcx-io');

const TCX_NS = 'http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2';
const AX_NS = 'http://www.garmin.com/xmlschemas/ActivityExtension/v2';

const T53 = Date.parse('2026-12-07T13:26:53Z');
const T55 = Date.parse('2026-12-07T13:26:55Z');
const T57 = Date.parse('2026-12-07T13:26:57Z');

function trackpointXml({ time, hr, cadence, runCadence, watts, position } = {}) {
  const parts = [`<Time>${time}</Time>`];
  if (position) {
    parts.push(
      `<Position><LatitudeDegrees>${position.lat}</LatitudeDegrees><LongitudeDegrees>${position.lon}</LongitudeDegrees></Position>`
    );
  }
  if (hr != null) parts.push(`<HeartRateBpm><Value>${hr}</Value></HeartRateBpm>`);
  if (cadence != null) parts.push(`<Cadence>${cadence}</Cadence>`);
  if (runCadence != null || watts != null) {
    const tpx = [];
    if (runCadence != null) tpx.push(`<ns3:RunCadence>${runCadence}</ns3:RunCadence>`);
    if (watts != null) tpx.push(`<ns3:Watts>${watts}</ns3:Watts>`);
    parts.push(`<Extensions><ns3:TPX>${tpx.join('')}</ns3:TPX></Extensions>`);
  }
  return `          <Trackpoint>${parts.join('')}</Trackpoint>`;
}

function tcxXml(trackpoints, { startTime = '2026-12-07T13:26:53.000Z' } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="${TCX_NS}" xmlns:ns3="${AX_NS}">
  <Activities>
    <Activity Sport="Running">
      <Id>${startTime}</Id>
      <Lap StartTime="${startTime}">
        <TotalTimeSeconds>600</TotalTimeSeconds>
        <DistanceMeters>1000</DistanceMeters>
        <Track>
${trackpoints.join('\n')}
        </Track>
      </Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>`;
}

function timeText(point) {
  return point.el.getElementsByTagNameNS('*', 'Time')[0].textContent.trim();
}

function hasChild(point, name) {
  return point.el.getElementsByTagNameNS('*', name).length > 0;
}

function lapStartTime(doc) {
  return doc.getElementsByTagNameNS('*', 'Lap')[0].getAttribute('StartTime');
}

function activityIdText(doc) {
  return doc
    .getElementsByTagNameNS('*', 'Activity')[0]
    .getElementsByTagNameNS('*', 'Id')[0]
    .textContent.trim();
}

describe('parseTcx', () => {
  it('reads heart rate, cadence and watts, and treats a zone-less Time as UTC', () => {
    const xml = tcxXml([
      trackpointXml({
        time: '2026-12-07T13:26:53.000',
        hr: 120,
        runCadence: 88,
        watts: 250,
        position: { lat: 51.5, lon: -0.1 },
      }),
      trackpointXml({ time: '2026-12-07T13:26:55.000', cadence: 90 }),
      trackpointXml({ time: '2026-12-07T13:26:57.000Z', hr: 130, runCadence: 92 }),
    ]);

    const parsed = parseTcx(xml);

    strictEqual(parsed.points.length, 3);
    deepStrictEqual(parsed.track.times, [T53, T55, T57]);
    deepStrictEqual(parsed.track.hr, [120, null, 130]);
    deepStrictEqual(parsed.track.cad, [88, 90, 92]);
    deepStrictEqual(parsed.track.watts, [250, null, null]);
    deepStrictEqual(
      parsed.points.map((point) => point.hasLocation),
      [true, false, false]
    );
  });

  it('throws when the document has more than one Activity', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="${TCX_NS}">
  <Activities>
    <Activity Sport="Running">
      <Lap><Track><Trackpoint><Time>2026-12-07T13:26:53.000Z</Time></Trackpoint></Track></Lap>
    </Activity>
    <Activity Sport="Running">
      <Lap><Track><Trackpoint><Time>2026-12-07T14:26:53.000Z</Time></Trackpoint></Track></Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>`;

    throws(() => parseTcx(xml), /exactly one Activity/);
  });

  it('parses a document that starts with a UTF-8 BOM', () => {
    const xml = tcxXml([trackpointXml({ time: '2026-12-07T13:26:53.000Z', hr: 120 })]);

    const parsed = parseTcx(`\uFEFF${xml}`);

    strictEqual(parsed.points.length, 1);
    strictEqual(parsed.track.times[0], T53);
  });

  it('throws when a Trackpoint has no usable Time', () => {
    throws(
      () =>
        parseTcx(tcxXml(['          <Trackpoint><DistanceMeters>1</DistanceMeters></Trackpoint>'])),
      /missing <Time>/
    );
    throws(() => parseTcx(tcxXml([trackpointXml({ time: 'not-a-time' })])), /invalid <Time>/);
  });
});

describe('rewriteTcx', () => {
  it('removes padding and writes kept times in the source format', () => {
    const xml = tcxXml([
      trackpointXml({ time: '2026-12-07T13:26:53.000', hr: 120 }),
      trackpointXml({ time: '2026-12-07T13:26:55.000', hr: 130 }),
      trackpointXml({ time: '2026-12-07T13:26:57.000', hr: 135 }),
      trackpointXml({ time: '2026-12-07T13:26:59.000', hr: 135 }),
    ]);
    const parsed = parseTcx(xml);

    const rewritten = rewriteTcx(parsed, {
      method: 'stretch',
      keepCount: 3,
      paddingCount: 1,
      times: [T53, T53 + 1000, T53 + 2500],
    });

    const reparsed = parseTcx(rewritten);
    const points = reparsed.points;
    strictEqual(points.length, 3);
    deepStrictEqual(points.map(timeText), [
      '2026-12-07T13:26:53.000',
      '2026-12-07T13:26:54.000',
      '2026-12-07T13:26:55.500',
    ]);
    deepStrictEqual(reparsed.track.hr, [120, 130, 135]);
  });

  it('splits a located point so the location keeps its original time', () => {
    const xml = tcxXml([
      trackpointXml({ time: '2026-12-07T13:26:53.000', hr: 120 }),
      trackpointXml({
        time: '2026-12-07T13:26:55.000',
        hr: 150,
        runCadence: 90,
        watts: 300,
        position: { lat: 51.5, lon: -0.1 },
      }),
    ]);
    const parsed = parseTcx(xml);

    const rewritten = rewriteTcx(parsed, {
      method: 'aligned',
      keepCount: 2,
      paddingCount: 0,
      times: [T53, T53 + 1000],
    });

    const points = parseTcx(rewritten).points;
    strictEqual(points.length, 3);
    deepStrictEqual(points.map(timeText), [
      '2026-12-07T13:26:53.000',
      '2026-12-07T13:26:54.000',
      '2026-12-07T13:26:55.000',
    ]);

    // Corrected-time point carries the telemetry and no location.
    strictEqual(points[1].el.namespaceURI, TCX_NS);
    ok(hasChild(points[1], 'HeartRateBpm'));
    ok(hasChild(points[1], 'Extensions'));
    strictEqual(hasChild(points[1], 'Position'), false);

    // Original element stays at its own time with location only.
    ok(hasChild(points[2], 'Position'));
    strictEqual(hasChild(points[2], 'HeartRateBpm'), false);
    strictEqual(hasChild(points[2], 'Extensions'), false);
  });

  it('keeps a padding point with location as a location-only point', () => {
    const xml = tcxXml([
      trackpointXml({ time: '2026-12-07T13:26:53.000Z', hr: 120 }),
      trackpointXml({ time: '2026-12-07T13:26:55.000Z', hr: 130 }),
      trackpointXml({
        time: '2026-12-07T13:26:59.000Z',
        hr: 130,
        runCadence: 90,
        watts: 300,
        position: { lat: 51.5, lon: -0.1 },
      }),
    ]);
    const parsed = parseTcx(xml);

    const rewritten = rewriteTcx(parsed, {
      method: 'aligned',
      keepCount: 2,
      paddingCount: 1,
      times: [T53, T53 + 1000],
    });

    const points = parseTcx(rewritten).points;
    strictEqual(points.length, 3);
    deepStrictEqual(points.map(timeText), [
      '2026-12-07T13:26:53.000Z',
      '2026-12-07T13:26:54.000Z',
      '2026-12-07T13:26:59.000Z',
    ]);
    strictEqual(points[2].hasLocation, true);
    ok(hasChild(points[2], 'Position'));
    strictEqual(hasChild(points[2], 'HeartRateBpm'), false);
    strictEqual(hasChild(points[2], 'Extensions'), false);
  });

  it('moves the Lap StartTime and Activity Id earlier when corrected times precede them', () => {
    const startTime = '2026-12-07T13:26:53.000';
    const xml = tcxXml(
      [
        trackpointXml({ time: '2026-12-07T13:26:53.000', hr: 90 }),
        trackpointXml({ time: '2026-12-07T13:26:55.000', hr: 95 }),
      ],
      { startTime }
    );
    const parsed = parseTcx(xml);

    const rewritten = rewriteTcx(parsed, {
      method: 'aligned',
      keepCount: 2,
      paddingCount: 0,
      times: [T53 - 2000, T53 - 1000],
    });

    const reparsed = parseTcx(rewritten);
    strictEqual(lapStartTime(reparsed.doc), '2026-12-07T13:26:51.000');
    strictEqual(activityIdText(reparsed.doc), '2026-12-07T13:26:51.000');
  });

  it('throws when nothing is kept', () => {
    const parsed = parseTcx(tcxXml([trackpointXml({ time: '2026-12-07T13:26:53.000Z', hr: 120 })]));

    throws(
      () => rewriteTcx(parsed, { method: 'aligned', keepCount: 0, paddingCount: 1, times: [] }),
      /keepCount/
    );
  });

  it("returns the original document for method 'unchanged'", () => {
    const xml = tcxXml([trackpointXml({ time: '2026-12-07T13:26:53.000Z', hr: 120 })]);
    const parsed = parseTcx(xml);

    const rewritten = rewriteTcx(parsed, {
      method: 'unchanged',
      keepCount: 1,
      paddingCount: 0,
      times: [T53],
      report: null,
    });

    strictEqual(rewritten, xml);
  });
});
