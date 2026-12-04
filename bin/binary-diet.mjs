#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { compare, compareMemory, integer, loadReport, memory, memoryMappings, stripDebug, weigh } from '../lib/diet.mjs';
import { serve, version } from '../lib/mcp.mjs';
import { demo } from '../lib/demo.mjs';
import { checkBudget, metafile, profile } from '../lib/profile.mjs';
import { nativeGraph, publishPlan } from '../lib/release.mjs';
import { linkMap } from '../lib/linkmap.mjs';

const usage = `Binary Diet finds where your build bytes went.

Usage
  binary-diet demo [--json]
  binary-diet weigh <artifact> [--limit N] [--max-bytes N] [--json]
  binary-diet profile <build-folder-or-package> [--depth N] [--limit N] [--duplicates] [--web] [--json]
  binary-diet budget <artifact> <budget.json> [--json]
  binary-diet metafile <esbuild-meta.json> [--output PATH] [--limit N] [--json]
  binary-diet publish-plan <artifact> --rid RID [--deps FILE] [--keep RID,RID] [--json]
  binary-diet graph <build-folder> <relative-entry> [--search DIR,DIR] [--architecture ARCH] [--json]
  binary-diet link-map <native-linker-map> [--limit N] [--json]
  binary-diet diff <before-artifact> <after-artifact> [--limit N] [--json]
  binary-diet compare <before.json> <after.json> [--memory] [--limit N] [--json]
  binary-diet strip <artifact> --out <new-file> [--json]
  binary-diet memory <pid> [--samples N] [--interval-ms N] [--json]
  binary-diet mappings <pid> [--limit N] [--json]  (Linux)
  binary-diet serve

Use -- before paths starting with a dash. Exit 3 means a byte budget was exceeded.`;

const configs = {
  demo: { operands: 0, options: {} },
  weigh: { operands: 1, options: { limit: 'string', 'max-bytes': 'string' } },
  profile: { operands: 1, options: { limit: 'string', depth: 'string', duplicates: 'boolean', web: 'boolean', 'min-duplicate-bytes': 'string' } },
  budget: { operands: 2, options: {} },
  metafile: { operands: 1, options: { output: 'string', limit: 'string' } },
  'publish-plan': { operands: 1, options: { rid: 'string', deps: 'string', keep: 'string', limit: 'string' } },
  graph: { operands: 2, options: { search: 'string', architecture: 'string', limit: 'string' } },
  'link-map': { operands: 1, options: { limit: 'string' } },
  diff: { operands: 2, options: { limit: 'string' } },
  compare: { operands: 2, options: { limit: 'string', memory: 'boolean' } },
  strip: { operands: 1, options: { out: 'string' } },
  memory: { operands: 1, options: { samples: 'string', 'interval-ms': 'string' } },
  mappings: { operands: 1, options: { limit: 'string' } },
  serve: { operands: 0, options: {} },
};

function size(bytes) {
  return `${bytes.toLocaleString('en-US')} B`;
}

function showComparison(report) {
  const percent = report.percentChange === null ? '' : ` (${report.percentChange > 0 ? '+' : ''}${report.percentChange.toFixed(2)}%)`;
  console.log(`${size(report.beforeBytes)} → ${size(report.afterBytes)}${percent}`);
  if (report.output) console.log('Output', JSON.stringify(report.output));
  if (report.changes?.length) {
    for (const row of report.changes) console.log(`  ${row.deltaBytes > 0 ? '+' : ''}${size(row.deltaBytes)}  ${JSON.stringify(row.name)}`);
  }
  if (report.rowsComplete === false) console.log('Contributor comparison is partial or unavailable. The total is measured independently.');
}

function showMeasurement(report) {
  console.log(`${size(report.bytes)}  ${report.format}  ${JSON.stringify(report.path)}`);
  if (report.rowCount > report.rows.length) console.log(`Showing ${report.rows.length} of ${report.rowCount} contributors.`);
  for (const row of report.rows) {
    const extra = row.unpackedBytes !== undefined ? ` (${size(row.unpackedBytes)} unpacked)` : '';
    console.log(`  ${size(row.bytes)}  ${JSON.stringify(row.name)}${extra}`);
  }
  for (const row of report.largestZeroFill) console.log(`  ${size(row.zeroFillBytes)}  ${JSON.stringify(row.name)} (zero-fill at load time)`);
  if (report.dependencies?.length) {
    console.log(`Directly linked libraries (${report.dependencies.length} of ${report.dependencyCount})`);
    for (const name of report.dependencies) console.log(`  ${JSON.stringify(name)}`);
  }
  for (const note of [...report.notes, ...report.suggestions]) console.log(note);
}

function showReleasePlan(report) {
  console.log(`${report.target}  ${size(report.bytes)} → ${size(report.projectedBytes)} projected`);
  console.log(`${size(report.candidateBytes)} in ${report.candidateFileCount} manifest-backed candidates (${size(report.candidateNonSymbolBytes)} excluding symbols)`);
  if (report.unknownRuntimeBytes) console.log(`${size(report.unknownRuntimeBytes)} kept pending provenance review`);
  for (const row of report.candidates) console.log(`  ${size(row.bytes)}  ${row.owner}  ${JSON.stringify(row.name)}`);
  for (const note of report.notes) console.log(note);
}

function showProfile(report) {
  console.log(`${size(report.bytes)} across ${report.fileCount} files in ${JSON.stringify(report.path)}`);
  for (const group of report.categories) console.log(`  ${size(group.bytes)}  ${group.name} (${group.files} files)`);
  if (report.archiveOverheadBytes !== undefined) console.log(`${size(report.archiveOverheadBytes)} ZIP overhead and metadata`);
  console.log('Largest directories');
  for (const group of report.directories) console.log(`  ${size(group.bytes)}  ${JSON.stringify(group.name)}`);
  console.log('Largest files');
  for (const row of report.rows) console.log(`  ${size(row.bytes)}  ${JSON.stringify(row.name)}`);
  if (report.duplicates) {
    console.log(`${size(report.duplicates.duplicateBytes)} across extra copies (${report.duplicates.groupCount} duplicate groups${report.duplicates.complete ? '' : ', partial scan'})`);
    for (const group of report.duplicates.groups) console.log(`  ${size(group.duplicateBytes)}  ${group.paths.map(path => JSON.stringify(path)).join(', ')}`);
  }
  if (report.web) {
    console.log(`Web delivery estimate  ${size(report.web.bytes)} raw, ${size(report.web.gzipBytes)} gzip, ${size(report.web.brotliBytes)} Brotli`);
    if (!report.web.complete) console.log(`Measured ${report.web.measuredFiles} of ${report.web.eligibleFiles} eligible web files.`);
  }
  if (!report.complete) console.log('Inventory skipped symbolic links or special files.');
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!command || ['--help', '-h', 'help'].includes(command)) return console.log(usage);
  if (command === '--version') return console.log(version);
  if (!Object.hasOwn(configs, command)) throw new Error(`Unknown command ${command}. Run binary-diet --help.`);
  const config = configs[command];
  const options = Object.fromEntries(Object.entries(config.options).map(([key, type]) => [key, { type }]));
  options.help = { type: 'boolean', short: 'h' };
  if (command !== 'serve') options.json = { type: 'boolean' };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  if (values.help) return console.log(usage);
  if (positionals.length !== config.operands) throw new Error(`${command} expects ${config.operands} positional argument(s). Run binary-diet --help.`);
  const [first, second] = positionals;
  const numeric = (value, name, min, max) => value === undefined ? undefined
    : integer(/^\d+$/.test(value) ? Number(value) : NaN, name, min, max);
  const limit = numeric(values.limit, 'limit', 1, 1000);
  const print = (result, render) => values.json ? console.log(JSON.stringify(result, null, 2)) : render(result);
  switch (command) {
    case 'serve': return serve();
    case 'demo': return print(await demo(), result => {
      console.log(`Largest section  ${result.largestSection.name} (${size(result.largestSection.bytes)})`);
      showComparison(result);
      console.log(`Smoke test passed  WebAssembly answer() returned ${result.answer}`);
    });
    case 'weigh': {
      const budget = numeric(values['max-bytes'], 'max-bytes', 0, Number.MAX_SAFE_INTEGER);
      const result = await weigh(first, limit);
      print(result, showMeasurement);
      if (budget !== undefined && result.bytes > budget) {
        console.error(`Byte budget exceeded by ${size(result.bytes - budget)}.`);
        process.exitCode = 3;
      }
      return;
    }
    case 'profile': {
      if (values['min-duplicate-bytes'] !== undefined && !values.duplicates) throw new Error('--min-duplicate-bytes requires --duplicates');
      const depth = numeric(values.depth, 'depth', 1, 8);
      const minDuplicateBytes = numeric(values['min-duplicate-bytes'], 'min-duplicate-bytes', 1, 1024 ** 3);
      return print(await profile(first, { limit, depth, minDuplicateBytes, duplicates: values.duplicates, web: values.web }), showProfile);
    }
    case 'budget': {
      const result = await checkBudget(first, second);
      print(result, report => {
        for (const row of report.checks) {
          const label = row.passed ? 'PASS' : row.covered ? 'FAIL' : 'INCOMPLETE';
          console.log(`${label}  ${row.name}  ${size(row.bytes)} / ${size(row.maxBytes)}`);
        }
      });
      if (!result.passed) process.exitCode = 3;
      return;
    }
    case 'metafile': return print(await metafile(first, { output: values.output, limit }), result => {
      console.log(`${size(result.bytes)} across ${result.outputCount} outputs; ${size(result.attributedBytes)} attributed to inputs`);
      console.log('Largest input packages');
      for (const row of result.packages) console.log(`  ${size(row.bytes)}  ${JSON.stringify(row.name)}`);
      console.log('Largest input modules');
      for (const row of result.inputs) console.log(`  ${size(row.bytes)}  ${JSON.stringify(row.name)}`);
    });
    case 'publish-plan': return print(await publishPlan(first, { ...values, limit }), showReleasePlan);
    case 'graph': return print(await nativeGraph(first, second, { ...values, limit }), result => {
      console.log(`${result.entry}  ${result.format}/${result.architecture}  ${result.packagedFileCount} files  ${size(result.dependencyBytes)} in packaged dependencies`);
      for (const row of result.largest) console.log(`  ${size(row.bytes)}  ${JSON.stringify(row.name)}`);
      console.log(`${result.edgeCount} import edges  ${JSON.stringify(result.edgeCounts)}`);
      for (const note of result.notes) console.log(note);
    });
    case 'link-map': return print(await linkMap(first, { limit }), result => {
      console.log(`${size(result.attributedBytes)} attributed across ${result.ownerCount} inputs in a ${result.format} map`);
      for (const row of result.owners) console.log(`  ${size(row.bytes)}  ${JSON.stringify(row.name)}`);
      console.log(`${size(result.unattributedBytes)} unassigned  ${size(result.overlapBytes)} overlapping  ${result.skippedRanges} skipped ranges`);
      for (const note of result.notes) console.log(note);
    });
    case 'diff': {
      const reports = await Promise.all([weigh(first, 1000), weigh(second, 1000)]);
      return print(compare(...reports, limit), showComparison);
    }
    case 'compare': {
      const reports = await Promise.all([loadReport(first), loadReport(second)]);
      return print(values.memory ? compareMemory(...reports) : compare(...reports, limit), showComparison);
    }
    case 'strip': {
      if (!values.out?.trim()) throw new Error('strip requires --out <new-file>');
      return print(await stripDebug(first, values.out), showComparison);
    }
    case 'memory': {
      const pid = numeric(first, 'pid', 1, 2 ** 31 - 1);
      const samples = numeric(values.samples, 'samples', 1, 30);
      const interval = numeric(values['interval-ms'], 'interval-ms', 100, 5000);
      return print(await memory(pid, samples, interval), result => {
        console.log(`PID ${result.pid}  ${result.platform}  ${result.samples.length} sample(s)`);
        console.log(`Sampled peak RSS  ${size(result.sampledPeakBytes)}`);
        if (result.osPeakBytes !== null) console.log(`OS lifetime peak  ${size(result.osPeakBytes)}`);
      });
    }
    case 'mappings': return print(await memoryMappings(numeric(first, 'pid', 1, 2 ** 31 - 1), limit), result => {
      console.log(`PID ${result.pid}  RSS ${size(result.totalRssBytes)}  PSS ${size(result.totalPssBytes)}`);
      for (const row of result.rows) console.log(`  ${size(row.bytes)} RSS  ${size(row.pssBytes)} PSS  ${JSON.stringify(row.name)}`);
    });
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`binary-diet: ${error.message}`);
  process.exitCode = 1;
}
