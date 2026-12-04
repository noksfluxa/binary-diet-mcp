import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compare, compareMemory, memory, memoryMappings, stripDebug, weigh } from '../lib/diet.mjs';

const cli = fileURLToPath(new URL('../bin/binary-diet.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10_000 });

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'binary diet test '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('packs, strips, and executes the Wasm demo', () => {
  const result = run('demo', '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.answer, 42);
  assert.equal(report.deltaBytes, -262_160);
  assert.equal(report.afterBytes, 39);
});

test('strips only debug custom sections and never overwrites an output', async t => {
  const root = await workspace(t);
  const input = join(root, 'input.wasm');
  const output = join(root, 'output.wasm');
  const header = Buffer.from('0061736d01000000', 'hex');
  const other = Buffer.concat([Buffer.from([0, 6, 4]), Buffer.from('name'), Buffer.from([0])]);
  const debug = Buffer.concat([Buffer.from([0, 13, 11]), Buffer.from('.debug_info'), Buffer.from([7])]);
  const original = Buffer.concat([header, other, debug]);
  await writeFile(input, original);
  assert.equal((await stripDebug(input, output)).deltaBytes, -15);
  assert.deepEqual(await readFile(input), original);
  assert.deepEqual(await readFile(output), Buffer.concat([header, other]));
  await assert.rejects(stripDebug(input, output), /already exists/);
  await assert.rejects(stripDebug(input, input), /already exists/);
});

test('measures logical bytes, enforces a budget, and avoids false row changes after truncation', async t => {
  const root = await workspace(t);
  const dist = join(root, 'dist with space');
  await mkdir(dist);
  await writeFile(join(dist, 'a.js'), 'aaaa');
  await writeFile(join(dist, 'b.css'), 'aaa');
  const before = await weigh(dist, 1);
  await writeFile(join(dist, 'a.js'), 'a');
  const after = await weigh(dist, 1);
  assert.equal(compare(before, after).rowsComplete, false);
  assert.deepEqual(compare(before, after).changes, []);
  const rejected = run('weigh', dist, '--max-bytes', '3', '--json');
  assert.equal(rejected.status, 3, rejected.stderr);
  assert.equal(JSON.parse(rejected.stdout).bytes, 4);
  const earlier = join(root, 'before.json');
  const later = join(root, 'after.json');
  await writeFile(earlier, `\ufeff${JSON.stringify(before)}`, 'utf16le');
  await writeFile(later, JSON.stringify(after));
  const diff = run('compare', earlier, later, '--json');
  assert.equal(diff.status, 0, diff.stderr);
  assert.equal(JSON.parse(diff.stdout).deltaBytes, -3);
});

test('reads the current platform executable', async () => {
  const expected = { win32: 'pe', linux: 'elf', darwin: 'mach-o' }[process.platform];
  const report = await weigh(process.execPath);
  if (expected) assert.equal(report.format, expected);
  assert.ok(report.bytes > 0);
  if (report.format !== 'file') assert.ok(report.rows.some(row => row.bytes > 0));
  if (report.format === 'pe') assert.ok(report.dependencies.some(name => /kernel32\.dll/i.test(name)));
});

test('measures ZIP entries without extracting payloads', async t => {
  const root = await workspace(t);
  const path = join(root, 'sample.apk');
  const name = Buffer.from('assets/hello.txt');
  const data = Buffer.from('hello');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(0x3610a686, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(0x3610a686, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(1, 8);
  footer.writeUInt16LE(1, 10);
  footer.writeUInt32LE(central.length + name.length, 12);
  footer.writeUInt32LE(local.length + name.length + data.length, 16);
  const archive = Buffer.concat([local, name, data, central, name, footer]);
  await writeFile(path, archive);
  const report = await weigh(path);
  assert.equal(report.format, 'zip');
  assert.equal(report.bytes, archive.length);
  assert.deepEqual(report.rows, [{ name: 'assets/hello.txt', bytes: 5, unpackedBytes: 5 }]);
  await writeFile(path, archive.subarray(0, archive.length - 1));
  await assert.rejects(weigh(path), /footer is missing/);
});

test('reports measured RSS for a running PID', { skip: !['win32', 'darwin', 'linux'].includes(process.platform) }, async () => {
  const first = await memory(process.pid, 2, 150);
  assert.equal(first.samples.length, 2);
  assert.ok(first.sampledPeakBytes > 0);
  const delta = compareMemory(first, first);
  assert.equal(delta.deltaBytes, 0);
  assert.throws(() => compareMemory(first, { ...first, intervalMs: 400 }), /same OS/);
});

test('attributes Linux memory mappings', { skip: process.platform !== 'linux' }, async () => {
  const report = await memoryMappings(process.pid);
  assert.ok(report.totalRssBytes >= report.totalPssBytes && report.totalPssBytes > 0);
  assert.ok(report.rows.some(row => row.bytes > 0));
});

test('strips and executes a native ELF copy', { skip: process.platform !== 'linux' }, async t => {
  const root = await workspace(t);
  const source = join(root, 'demo.c');
  const input = join(root, 'demo');
  const output = join(root, 'demo-stripped');
  await writeFile(source, '#include <stdio.h>\nint main(void) { puts("42"); return 0; }\n');
  const compiled = spawnSync('cc', ['-g', source, '-o', input], { encoding: 'utf8' });
  if (compiled.error?.code === 'ENOENT') { t.skip('C compiler is unavailable'); return; }
  assert.equal(compiled.status, 0, compiled.stderr);
  const original = (await weigh(input)).bytes;
  const result = await stripDebug(input, output);
  assert.ok(result.deltaBytes < 0);
  assert.equal((await weigh(input)).bytes, original);
  assert.equal(spawnSync(output, { encoding: 'utf8' }).stdout.trim(), '42');
});
