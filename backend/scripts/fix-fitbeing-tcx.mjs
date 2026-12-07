/**
 * Correct the synthetic timestamps Fitbeing (Creek Wearable) writes into WB50 TCX exports.
 *
 * Usage: node scripts/fix-fitbeing-tcx.mjs <input.tcx> [--reference <file.fit|.tcx|.gpx>]
 *          [-o|--output <out.tcx>] [--force]
 *
 * Writes a new TCX file (default: <input>.fixed.tcx) and never touches the input.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);

const REFERENCE_EXTENSIONS = new Set(['fit', 'tcx', 'gpx']);

const USAGE = `Usage: node scripts/fix-fitbeing-tcx.mjs <input.tcx> [--reference <file.fit|.tcx|.gpx>] [-o|--output <out.tcx>] [--force]

Corrects Fitbeing TCX trackpoint times and drops the padded tail samples.
The corrected track is written to a new file (default: input name with .fixed.tcx).

Options:
  --reference <file>   Heart-rate recording of the same session used to align the times
  -o, --output <file>  Output path (default: <input>.fixed.tcx)
  --force              Overwrite an existing output file
  -h, --help           Show this help`;

class UsageError extends Error {}

function extensionOf(filePath) {
  return path.extname(filePath).replace(/^\./, '').toLowerCase();
}

function defaultOutputPath(inputPath) {
  return /\.tcx$/i.test(inputPath)
    ? inputPath.replace(/\.tcx$/i, '.fixed.tcx')
    : `${inputPath}.fixed.tcx`;
}

/** realpath when the path exists, otherwise the real directory plus the file name. */
function comparablePath(filePath) {
  if (fs.existsSync(filePath)) return fs.realpathSync(filePath);
  try {
    return path.join(fs.realpathSync(path.dirname(filePath)), path.basename(filePath));
  } catch {
    return path.resolve(filePath);
  }
}

function formatNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(4) : 'n/a';
}

function formatSeconds(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(2)}s` : 'n/a';
}

function formatSignedSeconds(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}`;
}

function formatElapsed(ms) {
  const total = Math.round(Math.abs(ms) / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${ms < 0 ? '-' : ''}${mm}:${ss}`;
}

function printSummary(pointCount, result) {
  const report = result.report ?? {};
  const gate = report.gate;
  const jumps = Array.isArray(report.jumps) ? report.jumps : [];
  const startMs = result.times.length > 0 ? result.times[0] : 0;

  const lines = [
    `Points: ${pointCount} (kept ${result.keepCount}, padding removed ${result.paddingCount})`,
    `Method: ${result.method}`,
    gate ? `Gate: ${gate.passed ? 'passed' : 'failed'}` : 'Gate: n/a',
  ];
  for (const reason of gate?.reasons ?? []) lines.push(`  reason: ${reason}`);
  lines.push(
    `Correlation: raw ${formatNumber(report.corrRaw)}, uniform ${formatNumber(report.corrUniform)}, aligned ${formatNumber(report.corrAligned)}`,
    `Lag: start ${formatSeconds(report.lagStartSeconds)}, end ${formatSeconds(report.lagEndSeconds)}`,
    `Total drop: ${formatSeconds(report.totalDropSeconds)}`,
    `Jumps: ${jumps.length}`
  );
  for (const jump of jumps) {
    lines.push(
      `  ${formatElapsed(jump.timeMs - startMs)} ${formatSignedSeconds(jump.sizeSeconds)}s (index ${jump.index})`
    );
  }

  console.error(lines.join('\n'));
}

function parseCli(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        reference: { type: 'string' },
        output: { type: 'string', short: 'o' },
        force: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
}

async function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseCli(argv);

  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length !== 1) {
    throw new UsageError('expected exactly one input file');
  }

  const { parseTcx, rewriteTcx } = require('../src/tools/fitbeing-tcx/tcx-io.js');
  const { loadReferenceHr } = require('../src/tools/fitbeing-tcx/reference.js');

  const inputPath = path.resolve(positionals[0]);
  if (!fs.existsSync(inputPath)) throw new Error(`input file not found: ${positionals[0]}`);

  const outputPath = path.resolve(values.output ?? defaultOutputPath(inputPath));
  if (comparablePath(outputPath) === comparablePath(inputPath)) {
    throw new UsageError('output path must differ from the input path');
  }
  if (fs.existsSync(outputPath) && !values.force) {
    throw new Error(`output file already exists: ${outputPath} (use --force to overwrite)`);
  }

  let reference = null;
  if (values.reference) {
    const extension = extensionOf(values.reference);
    if (!REFERENCE_EXTENSIONS.has(extension)) {
      throw new UsageError(
        `unsupported reference format ".${extension}" (expected .fit, .tcx or .gpx)`
      );
    }
    const referencePath = path.resolve(values.reference);
    if (!fs.existsSync(referencePath)) {
      throw new Error(`reference file not found: ${values.reference}`);
    }
    const hr = await loadReferenceHr(fs.readFileSync(referencePath), extension, values.reference);
    reference = { hr };
  }

  // Required lazily so usage errors work even when the core module is missing.
  const { correctTimes } = require('../src/tools/fitbeing-tcx/correct.js');

  const parsed = parseTcx(fs.readFileSync(inputPath, 'utf8'));
  const result = correctTimes(parsed.track, reference);
  printSummary(parsed.points.length, result);

  if (result.method === 'unchanged') {
    if (result.report?.gate && !result.report.gate.passed) {
      console.error(
        'Alignment rejected by the quality gate (reasons above); times left unchanged; no file written.'
      );
    } else {
      console.error('No correction needed; no file written.');
    }
    return 0;
  }

  fs.writeFileSync(outputPath, rewriteTcx(parsed, result));
  console.error(`Wrote ${outputPath}`);
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    if (error instanceof UsageError) {
      console.error(`Error: ${error.message}`);
      console.error(USAGE);
      process.exit(2);
    }
    console.error(`Error: ${error.message}`);
    process.exit(1);
  });
