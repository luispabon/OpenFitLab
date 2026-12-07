'use strict';

const { describe, it } = require('node:test');
const { deepStrictEqual, ok, rejects } = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadReferenceHr } = require('../../../../src/tools/fitbeing-tcx/reference');

const FIXTURES_DIR = path.join(__dirname, '..', '..', '..', 'fixtures');

describe('loadReferenceHr', () => {
  it('loads ascending, positive epoch-ms heart-rate samples from a TCX fixture', async () => {
    const buffer = fs.readFileSync(path.join(FIXTURES_DIR, 'minimal.tcx'));

    const points = await loadReferenceHr(buffer, 'tcx', 'minimal.tcx');

    deepStrictEqual(points, [
      { time: Date.parse('2021-01-01T00:00:00Z'), value: 118 },
      { time: Date.parse('2021-01-01T00:00:01Z'), value: 122 },
    ]);
    for (const point of points) {
      ok(point.value > 0);
      ok(point.time > 1e12);
    }
    for (let i = 1; i < points.length; i += 1) {
      ok(points[i].time > points[i - 1].time);
    }
  });

  it('throws when the reference file has no heart-rate data', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Activities>
    <Activity Sport="Running">
      <Id>2026-12-07T13:26:53.000Z</Id>
      <Lap StartTime="2026-12-07T13:26:53.000Z">
        <TotalTimeSeconds>4</TotalTimeSeconds>
        <Track>
          <Trackpoint><Time>2026-12-07T13:26:53.000Z</Time><DistanceMeters>1</DistanceMeters></Trackpoint>
        </Track>
      </Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>`;

    await rejects(
      () => loadReferenceHr(Buffer.from(xml, 'utf8'), 'tcx', 'no-hr.tcx'),
      /No heart-rate data/
    );
  });
});
