import { execFile } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { copyFile, chmod, lstat, mkdtemp, open, readdir, rm, stat, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { inspectFormat, Reader, wasmSections } from './formats.mjs';

const exec = promisify(execFile);
const MAX_ITEMS = 100_000;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const signedNotes = 'Strip before signing, then test and sign the final build.';

export function integer(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

async function folderRows(root) {
  const pending = [root];
  const rows = [];
  let skippedLinks = 0;
  let skippedSpecial = 0;
  let visited = 0;
  let bytes = 0;
  while (pending.length) {
    const dir = pending.pop();
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++visited > MAX_ITEMS) throw new Error(`Directory contains more than ${MAX_ITEMS} entries`);
      const file = join(dir, entry.name);
      const info = await lstat(file);
      if (info.isDirectory()) pending.push(file);
      else if (info.isSymbolicLink()) skippedLinks++;
      else if (info.isFile()) {
        rows.push({ name: relative(root, file).split(sep).join('/'), bytes: info.size });
        bytes += info.size;
      } else skippedSpecial++;
    }
  }
  if (!Number.isSafeInteger(bytes)) throw new Error('Directory byte count exceeds safe integer range');
  const notes = ['Sizes are logical file bytes. Each hard-linked path is counted separately.'];
  if (skippedLinks || skippedSpecial) notes.push(`Skipped ${skippedLinks} symbolic links and ${skippedSpecial} special entries.`);
  return { format: 'directory', rows, bytes, notes, skippedLinks, skippedSpecial };
}

function advice(format, rows) {
  const suggestions = [];
  if (rows.some(({ name, bytes }) => bytes && /(?:^|[ /,])\.(?:z?debug|stab)|__DWARF|\.pdb$/i.test(name))) {
    suggestions.push('Debug data is present. Keep a separate symbol artifact for diagnostics and measure a release build or a debug-stripped copy.');
  }
  if (rows.some(({ name, bytes }) => bytes && /\.map$/i.test(name))) {
    suggestions.push('Source maps ship in this artifact. Check whether they can be distributed separately or omitted from the release bundle.');
  }
  if (format === 'zip' || format === 'directory') {
    suggestions.push('Start with the largest shipped paths. Check duplicate assets, unused runtime libraries, and target architectures against the release requirements.');
  } else if (['elf', 'pe', 'mach-o', 'wasm'].includes(format)) {
    suggestions.push('For code or read-only data, use a release linker map or source map to attribute bytes to symbols and dependencies. Rebuild one change at a time.');
  }
  return suggestions;
}

const bySize = (a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : Number(a.name > b.name));

export async function inventory(path) {
  const file = resolve(path);
  const info = await stat(file);
  let measured;
  if (info.isDirectory()) measured = await folderRows(file);
  else if (info.isFile()) {
    const handle = await open(file, 'r');
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || !Number.isSafeInteger(opened.size)) throw new Error('Unsupported artifact type or size');
      measured = { ...await inspectFormat(new Reader(handle, opened.size), file), bytes: opened.size };
    } finally {
      await handle.close();
    }
  } else throw new Error('Expected a regular file or directory');
  return { path: file, ...measured };
}

export async function weigh(path, limit = 20) {
  integer(limit, 'limit', 1, 1000);
  const { rows, notes = [], dependencies, delayedDependencies, dependencySlices, ...details } = await inventory(path);
  const combined = new Map();
  for (const row of rows) {
    const prior = combined.get(row.name);
    if (!prior) combined.set(row.name, row);
    else {
      for (const field of ['bytes', 'zeroFillBytes', 'virtualBytes', 'unpackedBytes']) {
        if (field in row) prior[field] = (prior[field] ?? 0) + row[field];
      }
    }
  }
  const ranked = [...combined.values()].sort(bySize);
  // Keep zero-fill rows discoverable even when the file-size ranking is truncated.
  const largestZeroFill = ranked.filter(row => row.zeroFillBytes).sort((a, b) => b.zeroFillBytes - a.zeroFillBytes).slice(0, 5);
  if (details.format === 'elf' || details.format === 'mach-o' || details.format === 'pe') {
    notes.push('Section bytes can exclude headers, padding, and other file data. Virtual sizes describe the file layout, not measured RSS.');
  }
  if (details.signed) notes.push(signedNotes);
  return { schemaVersion: 1, ...details, rowCount: ranked.length,
    rows: ranked.slice(0, limit), largestZeroFill, ...(dependencies && { dependencyCount: dependencies.length, dependencies: dependencies.slice(0, limit) }),
    ...(delayedDependencies?.length && { delayedDependencies: delayedDependencies.slice(0, limit) }),
    ...(dependencySlices && { sliceArchitectures: dependencySlices.map(slice => slice.architecture) }),
    notes, suggestions: advice(details.format, ranked) };
}

export function compare(before, after, limit = 10) {
  integer(limit, 'limit', 1, 1000);
  for (const report of [before, after]) {
    if (report?.schemaVersion !== 1 || !Number.isSafeInteger(report.bytes) || report.bytes < 0 ||
      typeof report.format !== 'string' || typeof report.path !== 'string' || !Array.isArray(report.rows) ||
      report.rows.length > 1000 || !Number.isSafeInteger(report.rowCount) || report.rowCount < report.rows.length ||
      report.rows.some(row => !row || typeof row.name !== 'string' || !Number.isSafeInteger(row.bytes) || row.bytes < 0) ||
      new Set(report.rows.map(row => row.name)).size !== report.rows.length) {
      throw new Error('Expected a version 1 Binary Diet measurement');
    }
  }
  const sameFormat = before.format === after.format && before.format !== 'file';
  const old = new Map(before.rows.map(row => [row.name, row.bytes]));
  const next = new Map(after.rows.map(row => [row.name, row.bytes]));
  const changes = [];
  if (sameFormat) {
    for (const name of new Set([...old.keys(), ...next.keys()])) {
      if (!old.has(name) && before.rowCount > old.size) continue;
      if (!next.has(name) && after.rowCount > next.size) continue;
      const beforeBytes = old.get(name) ?? 0;
      const afterBytes = next.get(name) ?? 0;
      if (beforeBytes !== afterBytes) changes.push({ name, beforeBytes, afterBytes, deltaBytes: afterBytes - beforeBytes });
    }
  }
  changes.sort((a, b) => Math.abs(b.deltaBytes) - Math.abs(a.deltaBytes));
  const deltaBytes = after.bytes - before.bytes;
  return { beforeBytes: before.bytes, afterBytes: after.bytes, deltaBytes,
    percentChange: before.bytes === 0 ? null : 100 * deltaBytes / before.bytes,
    rowsComplete: sameFormat && before.rowCount === old.size && after.rowCount === next.size && changes.length <= limit,
    changes: changes.slice(0, limit) };
}

export async function loadReport(path) {
  const absolute = resolve(path);
  if (!(await stat(absolute)).isFile()) throw new Error('Expected a measurement JSON file');
  const file = await open(absolute, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_REPORT_BYTES) throw new Error('Expected a measurement JSON file of at most 16 MiB');
    const data = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== data.length || (await file.stat()).size !== info.size) throw new Error('Report changed while reading');
    const json = data[0] === 0xff && data[1] === 0xfe ? data.toString('utf16le') : data.toString('utf8');
    return JSON.parse(json.replace(/^\uFEFF/, ''));
  } finally {
    await file.close();
  }
}

async function linuxStartTime(pid) {
  const record = await readFile(`/proc/${pid}/stat`, 'utf8');
  return record.slice(record.lastIndexOf(')') + 2).split(' ')[19];
}

async function resident(pid) {
  if (process.platform === 'linux') {
    const identity = await linuxStartTime(pid);
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    if (identity !== await linuxStartTime(pid)) throw new Error('Process changed while reading /proc');
    const readKiB = key => {
      const match = status.match(new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm'));
      return match ? Number(match[1]) * 1024 : null;
    };
    return { identity, rssBytes: readKiB('VmRSS'), osPeakBytes: readKiB('VmHWM') };
  }
  if (process.platform === 'darwin') {
    const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'rss=', '-o', 'lstart='],
      { timeout: 2500, env: { ...process.env, LC_ALL: 'C' } });
    const match = /^\s*(\d+)\s+(\S[^\r\n]*)/.exec(stdout);
    if (!match) throw new Error('RSS is unavailable');
    return { identity: match[2], rssBytes: Number(match[1]) * 1024, osPeakBytes: null };
  }
  if (process.platform === 'win32') {
    const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `$ErrorActionPreference='Stop'; $p=Get-Process -Id ${pid}; ` +
      'if ($null -eq $p.StartTime) { throw "Process start time is unavailable" }; ' +
      '"{0} {1} {2}" -f $p.StartTime.ToUniversalTime().Ticks,$p.WorkingSet64,$p.PeakWorkingSet64';
    // A cold PowerShell startup on a busy runner can take longer than the RSS query itself.
    const { stdout } = await exec(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20_000, windowsHide: true });
    const [identity, rss, peak] = stdout.trim().split(/\s+/);
    return { identity, rssBytes: Number(rss), osPeakBytes: Number(peak) };
  }
  throw new Error(`Memory sampling is unavailable on ${process.platform}`);
}

export async function memoryMappings(pid, limit = 20, signal) {
  integer(pid, 'pid', 1, 2 ** 31 - 1);
  integer(limit, 'limit', 1, 1000);
  if (process.platform !== 'linux') throw new Error('Mapping attribution requires Linux /proc/<pid>/smaps. Use memory to sample RSS on this host.');
  const identity = await linuxStartTime(pid);
  const stream = createReadStream(`/proc/${pid}/smaps`, { encoding: 'utf8', signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const mappings = new Map();
  let current;
  let totalRssBytes = 0;
  let totalPssBytes = 0;
  let readLines = 0;
  try {
    for await (const line of lines) {
      if (++readLines > 2_000_000) throw new Error('Mapping report exceeded the scan limit');
      const header = /^[0-9a-f]+-[0-9a-f]+ +\S+ +[0-9a-f]+ +[0-9a-f]+:[0-9a-f]+ +\d+ *(.*)$/i.exec(line);
      if (header) {
        const name = header[1] || '[anonymous]';
        current = mappings.get(name) ?? { name, bytes: 0, pssBytes: 0, mappings: 0 };
        current.mappings++;
        mappings.set(name, current);
        continue;
      }
      if (!current) continue;
      const metric = /^(Rss|Pss):\s+(\d+) kB$/.exec(line);
      if (!metric) continue;
      const bytes = Number(metric[2]) * 1024;
      if (metric[1] === 'Rss') {
        current.bytes += bytes;
        totalRssBytes += bytes;
      } else {
        current.pssBytes += bytes;
        totalPssBytes += bytes;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (!mappings.size || !identity || identity !== await linuxStartTime(pid)) throw new Error(`No stable memory mappings available for PID ${pid}`);
  return { pid, platform: process.platform, totalRssBytes, totalPssBytes, rowCount: mappings.size,
    rows: [...mappings.values()].sort(bySize).slice(0, limit) };
}

export async function memory(pid, samples = 1, intervalMs = 250, signal) {
  integer(pid, 'pid', 1, 2 ** 31 - 1);
  integer(samples, 'samples', 1, 30);
  integer(intervalMs, 'intervalMs', 100, 5000);
  if ((samples - 1) * intervalMs > 30_000) throw new Error('Sampling window must be at most 30 seconds');
  const readings = [];
  let identity;
  const start = performance.now();
  for (let i = 0; i < samples; i++) {
    const wait = start + i * intervalMs - performance.now();
    if (wait > 0) await delay(wait, undefined, { signal });
    signal?.throwIfAborted();
    let result;
    try {
      result = await resident(pid);
    } catch (cause) {
      if (process.platform === 'win32' && cause.killed) {
        throw new Error(`PowerShell timed out while reading memory for PID ${pid}.`, { cause });
      }
      throw new Error(`Could not read memory for PID ${pid}. Check that it is running and accessible on ${process.platform}.`, { cause });
    }
    if (!result.identity || !Number.isSafeInteger(result.rssBytes) || result.rssBytes < 0) throw new Error(`RSS is unavailable for PID ${pid}`);
    if (identity && result.identity !== identity) throw new Error(`PID ${pid} was reused while sampling`);
    identity = result.identity;
    readings.push({ elapsedMs: Math.round(performance.now() - start), rssBytes: result.rssBytes,
      osPeakBytes: Number.isSafeInteger(result.osPeakBytes) ? result.osPeakBytes : null });
  }
  return { schemaVersion: 1, metric: 'process-rss', pid, platform: process.platform, intervalMs, samples: readings,
    sampledPeakBytes: Math.max(...readings.map(sample => sample.rssBytes)),
    osPeakBytes: readings.at(-1).osPeakBytes };
}

export function compareMemory(before, after) {
  for (const result of [before, after]) {
    if (result?.schemaVersion !== 1 || result.metric !== 'process-rss' ||
      !Array.isArray(result.samples) || !result.samples.length || !Number.isSafeInteger(result.sampledPeakBytes) ||
      result.sampledPeakBytes < 0 || !Number.isSafeInteger(result.intervalMs)) throw new Error('Expected a version 1 RSS measurement');
  }
  if (before.platform !== after.platform || before.samples.length !== after.samples.length || before.intervalMs !== after.intervalMs) {
    throw new Error('Sample both processes on the same OS with the same sample count and interval');
  }
  const beforeBytes = before.sampledPeakBytes;
  const afterBytes = after.sampledPeakBytes;
  return { metric: 'sampled-peak-rss', platform: before.platform, beforeBytes, afterBytes,
    deltaBytes: afterBytes - beforeBytes, percentChange: beforeBytes === 0 ? null : 100 * (afterBytes - beforeBytes) / beforeBytes };
}

async function copyRange(reader, writer, start, length, signal) {
  while (length > 0) {
    signal?.throwIfAborted();
    const bytes = await reader.read(start, Math.min(1024 * 1024, length));
    let written = 0;
    while (written < bytes.length) {
      const result = await writer.write(bytes, written, bytes.length - written);
      if (!result.bytesWritten) throw new Error('Could not write Wasm output');
      written += result.bytesWritten;
    }
    start += bytes.length;
    length -= bytes.length;
  }
}

async function stripWasm(path, output, signal) {
  const source = await open(path, 'r');
  try {
    const reader = new Reader(source, (await source.stat()).size);
    const sections = await wasmSections(reader);
    const target = await open(output, 'wx');
    try {
      await copyRange(reader, target, 0, 8, signal);
      for (const section of sections) {
        if (section.id === 0 && /^\.(?:z?debug)_.+/.test(section.name)) continue;
        await copyRange(reader, target, section.offset, section.bytes, signal);
      }
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

async function stripNative(path, report, signal) {
  const options = { timeout: 60_000, windowsHide: true, signal };
  const llvm = process.platform === 'win32' ? 'llvm-strip.exe' : 'llvm-strip';
  const nativeMach = report.format === 'mach-o' && process.platform === 'darwin';
  const candidates = nativeMach ? [['/usr/bin/strip', '-S']] : [[llvm, '--strip-debug']];
  if (report.format === 'elf' && process.platform === 'linux') candidates.push(['strip', '--strip-debug']);
  for (const [command, flag] of candidates) {
    try {
      await exec(command, [flag, path], options);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`${command} failed: ${String(error.stderr || error.message).trim().slice(0, 1200)}`);
    }
  }
  throw new Error(`No compatible strip utility found. Install one of: ${candidates.map(([command]) => command).join(', ')}`);
}

export async function stripDebug(input, output, signal) {
  const path = resolve(input);
  const destination = resolve(output);
  const before = await weigh(path, 1000);
  signal?.throwIfAborted();
  if (!['wasm', 'elf', 'pe', 'mach-o'].includes(before.format)) throw new Error('Expected a Wasm, ELF, PE, or Mach-O file');
  if (before.signed) throw new Error(`This artifact contains a code signature. ${signedNotes}`);
  try {
    await lstat(destination);
    throw new Error('Output already exists. Choose a new path.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temp = await mkdtemp(join(dirname(destination), '.binary-diet-'));
  // A fixed staging name keeps user-controlled filenames out of native tool options.
  const work = join(temp, 'artifact');
  try {
    const mode = (await stat(path)).mode & 0o777;
    if (before.format === 'wasm') await stripWasm(path, work, signal);
    else {
      await copyFile(path, work, constants.COPYFILE_EXCL);
      await chmod(work, mode | 0o200);
      await stripNative(work, before, signal);
    }
    const after = await weigh(work, 1000);
    if (after.format !== before.format || after.bytes > before.bytes) throw new Error('Stripped output grew or changed format');
    await chmod(work, mode);
    signal?.throwIfAborted();
    await copyFile(work, destination, constants.COPYFILE_EXCL);
    return { output: destination, ...compare(before, after) };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
