import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { integer, inventory, loadReport } from './diet.mjs';

const compressGzip = promisify(gzip);
const compressBrotli = promisify(brotliCompress);
const webPattern = /\.(?:[cm]?js|css|html?|svg|wasm|json)$/i;
const maxHashBytes = 2 * 1024 ** 3;
const maxCompressionBytes = 256 * 1024 ** 2;
const maxCompressionFile = 32 * 1024 ** 2;
const categories = new Map([
  ['legal', /(?:^|\/)(?:legal|licen[cs]es?|notices?|third.party.notices|copying|copyright)(?:[.\/_-]|$)/i],
  ['symbols', /(?:\.pdb|\.dwarf|\.debug|\.dwo|\.dwp|\.map)$|(?:^|\/)[^/]+\.dsym\//i],
  ['binaries', /\.(?:exe|dll|so(?:\.\d+)*|dylib|a|lib|node|wasm|dex|class|o)$/i],
  ['code', /\.(?:[cm]?[jt]s|[jt]sx|css|html?|luac|pyc)$/i],
  ['images', /\.(?:avif|gif|heic|ico|jpe?g|png|svg|tiff?|webp)$/i],
  ['media', /\.(?:aac|aiff?|flac|m4a|m4v|mp[34]|ogg|opus|wav|webm|mov|mp4|mkv)$/i],
  ['fonts', /\.(?:otf|ttf|woff2?)$/i],
  ['archives', /\.(?:zip|jar|apk|ipa|aar|aab|msix|appx|tgz|tar|gz|7z|zst)$/i],
  ['data', /\.(?:csv|json|jsonl|xml|plist|db|sqlite3?|ya?ml|toml|txt)$/i],
]);
const compareRows = (a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : Number(a.name > b.name));

function category(name) {
  for (const [id, pattern] of categories) if (pattern.test(name)) return id;
  return 'other';
}

function rollup(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const name = key(row.name);
    const group = groups.get(name) ?? { name, bytes: 0, files: 0 };
    group.bytes += row.bytes;
    group.files++;
    if (row.unpackedBytes !== undefined) group.unpackedBytes = (group.unpackedBytes ?? 0) + row.unpackedBytes;
    groups.set(name, group);
  }
  return [...groups.values()].sort(compareRows);
}

async function readStable(root, row, read) {
  const file = join(root, row.name);
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.size !== BigInt(row.bytes)) throw new Error('File changed since inventory');
  const handle = await open(file, 'r');
  try {
    const start = await handle.stat({ bigint: true });
    if (start.ino !== before.ino || start.dev !== before.dev || start.size !== before.size || start.mtimeNs !== before.mtimeNs) {
      throw new Error('File changed before reading');
    }
    const result = await read(handle);
    const end = await handle.stat({ bigint: true });
    if (end.size !== start.size || end.mtimeNs !== start.mtimeNs || end.ctimeNs !== start.ctimeNs) throw new Error('File changed during reading');
    return result;
  } finally { await handle.close(); }
}

async function duplicateReport(root, rows, limit, minDuplicateBytes, signal) {
  const sizeCounts = new Map();
  for (const row of rows) sizeCounts.set(row.bytes, 1 + (sizeCounts.get(row.bytes) ?? 0));
  const candidates = rows.filter(row => row.bytes >= minDuplicateBytes && sizeCounts.get(row.bytes) > 1);
  const groups = new Map();
  let hashedBytes = 0;
  let hashedFiles = 0;
  const skipped = [];
  for (const row of candidates) {
    signal?.throwIfAborted();
    if (hashedBytes + row.bytes > maxHashBytes || hashedFiles >= 10_000) break;
    hashedBytes += row.bytes;
    hashedFiles++;
    try {
      const digest = await readStable(root, row, async file => {
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false, signal })) hash.update(chunk);
        return hash.digest('hex');
      });
      const group = groups.get(digest) ?? { fileBytes: row.bytes, paths: [] };
      group.paths.push(row.name);
      groups.set(digest, group);
    } catch (error) {
      if (signal?.aborted) throw error;
      skipped.push(row.name);
    }
  }
  const matches = [...groups.values()].filter(group => group.paths.length > 1)
    .map(group => ({ fileBytes: group.fileBytes, files: group.paths.length, duplicateBytes: group.fileBytes * (group.paths.length - 1),
      paths: group.paths.slice(0, 20) }))
    .sort((a, b) => b.duplicateBytes - a.duplicateBytes);
  return { complete: hashedFiles === candidates.length && skipped.length === 0, minDuplicateBytes,
    candidates: candidates.length, hashedFiles: hashedFiles - skipped.length, unreadable: skipped.slice(0, 20),
    groupCount: matches.length, duplicateBytes: matches.reduce((sum, group) => sum + group.duplicateBytes, 0), groups: matches.slice(0, limit) };
}

async function webReport(root, rows, limit, signal) {
  const inputs = rows.filter(row => webPattern.test(row.name));
  const files = [];
  let attempted = 0;
  const totals = { bytes: 0, gzipBytes: 0, brotliBytes: 0 };
  for (const row of inputs) {
    signal?.throwIfAborted();
    if (row.bytes > maxCompressionFile || attempted + row.bytes > maxCompressionBytes || files.length >= 2000) continue;
    attempted += row.bytes;
    const data = await readStable(root, row, file => file.readFile({ signal }));
    const [gz, br] = await Promise.all([compressGzip(data, { level: 9 }),
      compressBrotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })]);
    const result = { name: row.name, bytes: row.bytes, gzipBytes: gz.length, brotliBytes: br.length };
    for (const key of Object.keys(totals)) totals[key] += result[key];
    files.push(result);
  }
  files.sort((a, b) => b.brotliBytes - a.brotliBytes);
  return { complete: files.length === inputs.length, ...totals, measuredFiles: files.length, eligibleFiles: inputs.length, rows: files.slice(0, limit) };
}

export async function profile(path, { limit = 15, depth = 2, duplicates = false, web = false, minDuplicateBytes = 4096 } = {}, signal) {
  integer(limit, 'limit', 1, 1000);
  integer(depth, 'depth', 1, 8);
  integer(minDuplicateBytes, 'minDuplicateBytes', 1, 1024 ** 3);
  const input = await inventory(path);
  if (!['directory', 'zip'].includes(input.format)) throw new Error('Profile expects a build folder or ZIP-based package');
  if (input.format !== 'directory' && (duplicates || web)) throw new Error('Duplicate and web compression measurements require a build folder');
  const rows = input.rows.sort(compareRows);
  const buckets = rollup(rows, category);
  const directories = rollup(rows, name => name.includes('/') ? name.slice(0, name.lastIndexOf('/')).split('/').slice(0, depth).join('/') : '.');
  const entryBytes = rows.reduce((sum, row) => sum + row.bytes, 0);
  if (!Number.isSafeInteger(entryBytes) || entryBytes > input.bytes) throw new Error('Recorded entry sizes exceed the artifact size');
  const result = { schemaVersion: 1, kind: 'release-profile', path: input.path, format: input.format, bytes: input.bytes,
    complete: !input.skippedLinks && !input.skippedSpecial, fileCount: rows.length, entryBytes,
    ...(input.format === 'zip' && { archiveOverheadBytes: input.bytes - entryBytes }), categories: buckets,
    directoryCount: directories.length, directories: directories.slice(0, limit), rows: rows.slice(0, limit), notes: input.notes };
  if (duplicates) result.duplicates = await duplicateReport(input.path, rows, limit, minDuplicateBytes, signal);
  if (web) result.web = await webReport(input.path, rows, limit, signal);
  return result;
}

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

export async function checkBudget(path, budgetPath, signal) {
  const config = await loadReport(budgetPath);
  const accepted = ['version', 'maxTotalBytes', 'maxCategoryBytes', 'maxDuplicateBytes', 'maxBrotliBytes'];
  if (!isObject(config) || config.version !== 1 || Object.keys(config).some(key => !accepted.includes(key))) {
    throw new Error('Expected a version 1 budget with known budget keys');
  }
  const limits = [];
  for (const [key, label] of [['maxTotalBytes', 'total'], ['maxDuplicateBytes', 'duplicates'], ['maxBrotliBytes', 'brotli']]) {
    if (Object.hasOwn(config, key)) limits.push({ name: label, maxBytes: integer(config[key], key, 0, Number.MAX_SAFE_INTEGER) });
  }
  if (Object.hasOwn(config, 'maxCategoryBytes')) {
    if (!isObject(config.maxCategoryBytes)) throw new Error('maxCategoryBytes must be an object');
    for (const [key, value] of Object.entries(config.maxCategoryBytes)) {
      if (!categories.has(key) && key !== 'other') throw new Error(`Unknown budget category ${key}`);
      limits.push({ name: key, maxBytes: integer(value, key, 0, Number.MAX_SAFE_INTEGER) });
    }
  }
  if (!limits.length) throw new Error('A budget needs at least one limit');
  const needsProfile = limits.some(limit => limit.name !== 'total');
  const report = needsProfile ? await profile(path, { duplicates: Object.hasOwn(config, 'maxDuplicateBytes'),
    web: Object.hasOwn(config, 'maxBrotliBytes') }, signal) : await inventory(path);
  const complete = needsProfile ? report.complete : !report.skippedLinks && !report.skippedSpecial;
  const categoryBytes = new Map(report.categories?.map(group => [group.name, group.bytes]));
  const measured = { total: report.bytes, duplicates: report.duplicates?.duplicateBytes, brotli: report.web?.brotliBytes };
  const checks = limits.map(({ name, maxBytes }) => {
    const bytes = measured[name] ?? categoryBytes.get(name) ?? 0;
    const covered = complete && (name !== 'duplicates' || report.duplicates.complete) && (name !== 'brotli' || report.web.complete);
    return { name, bytes, maxBytes, covered, passed: covered && bytes <= maxBytes };
  });
  return { path: report.path, format: report.format, passed: checks.every(check => check.passed), checks };
}

function packageName(input) {
  const parts = input.replaceAll('\\', '/').split('/');
  const index = parts.lastIndexOf('node_modules');
  const first = index >= 0 ? parts[index + 1] : undefined;
  if (!first) return '(workspace)';
  if (first.startsWith('@') && parts[index + 2]) return `${first}/${parts[index + 2]}`;
  return first;
}

export async function metafile(path, { output, limit = 20 } = {}) {
  integer(limit, 'limit', 1, 1000);
  const data = await loadReport(path);
  if (!isObject(data?.outputs)) throw new Error('Expected an esbuild metafile with an outputs object');
  const eligible = Object.entries(data.outputs);
  const selected = output === undefined ? eligible : eligible.filter(([key]) => key === output);
  if (!selected.length) throw new Error(output === undefined ? 'No outputs in metafile' : 'Output key is missing from metafile');
  const inputs = new Map();
  const outputs = [];
  let bytes = 0;
  let attributedBytes = 0;
  for (const [name, item] of selected) {
    if (!isObject(item) || !isObject(item.inputs)) throw new Error('Invalid esbuild output record');
    const outputBytes = integer(item.bytes, 'output bytes', 0, Number.MAX_SAFE_INTEGER);
    let attributed = 0;
    for (const [input, part] of Object.entries(item.inputs)) {
      const inputBytes = integer(part?.bytesInOutput, 'input bytesInOutput', 0, Number.MAX_SAFE_INTEGER);
      if (inputBytes) { inputs.set(input, inputBytes + (inputs.get(input) ?? 0)); attributed += inputBytes; }
    }
    if (!Number.isSafeInteger(attributed) || attributed > outputBytes) throw new Error('Metafile input sizes exceed the output size');
    bytes += outputBytes;
    attributedBytes += attributed;
    if (!Number.isSafeInteger(bytes)) throw new Error('Metafile totals exceed safe integer range');
    outputs.push({ name, bytes: outputBytes, unattributedBytes: outputBytes - attributed });
  }
  const rows = [...inputs].map(([name, bytes]) => ({ name, bytes })).sort(compareRows);
  const packages = rollup(rows, packageName);
  return { bytes, attributedBytes, unattributedBytes: bytes - attributedBytes, outputCount: outputs.length,
    inputCount: rows.length, packageCount: packages.length,
    outputs: outputs.sort(compareRows).slice(0, limit), inputs: rows.slice(0, limit), packages: packages.slice(0, limit) };
}
