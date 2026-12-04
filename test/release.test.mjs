import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { nativeGraph, publishPlan } from '../lib/release.mjs';
import { linkMap } from '../lib/linkmap.mjs';

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'binary-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function put(root, name, contents) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  return path;
}

test('projects only manifest-backed incompatible assets and protects legal paths and generic fallbacks', async t => {
  const root = await workspace(t);
  const entries = {
    'runtimes/win-x64/native/main.dll': { size: 10, rid: 'win-x64' },
    'runtimes/win-arm64/native/main.dll': { size: 20, rid: 'win-arm64' },
    'runtimes/win-arm64/native/main.pdb': { size: 7, rid: 'win-arm64' },
    'runtimes/win-arm64/native/LICENSE.txt': { size: 13, rid: 'win-arm64' },
    'runtimes/win/native/helper.dll': { size: 4, rid: 'win' },
    'runtimes/linux-x64/native/linux.so': { size: 30, rid: 'linux-x64' },
    'runtimes/linux-x64/native/unknown.so': { size: 17 },
    'Portable.dll': { size: 33 },
  };
  const runtimeTargets = {};
  for (const [name, entry] of Object.entries(entries)) {
    await put(root, name, Buffer.alloc(entry.size));
    if (entry.rid) runtimeTargets[name] = { rid: entry.rid, assetType: 'native' };
  }
  const target = 'net10.0';
  await put(root, 'App.deps.json', JSON.stringify({ runtimeTarget: { name: target }, targets: {
    [target]: { 'Native/1.2.3': { runtimeTargets }, 'Portable/1.0.0': { runtime: { 'lib/net10.0/Portable.dll': {} } } },
  } }));
  const plan = await publishPlan(root, { rid: 'win-x64', limit: 100 });
  assert.equal(plan.candidateBytes, 57);
  assert.equal(plan.candidateNonSymbolBytes, 50);
  assert.equal(plan.protectedBytes, 13);
  assert.equal(plan.unknownRuntimeBytes, 17);
  assert.deepEqual(plan.candidates.map(row => row.rid), ['linux-x64', 'win-arm64', 'win-arm64']);
  assert.equal(plan.owners.find(item => item.name === 'Portable/1.0.0').bytes, 33);
  assert.equal((await publishPlan(root, { rid: 'win-x64', keep: 'linux-x64' })).candidateBytes, 27);
});

function peFixture(imports, machine = 0x8664) {
  const bytes = Buffer.alloc(1024);
  bytes.write('MZ');
  const pe = 64;
  const optional = pe + 24;
  const section = optional + 240;
  bytes.writeUInt32LE(pe, 60);
  bytes.writeUInt32LE(0x4550, pe);
  bytes.writeUInt16LE(machine, pe + 4);
  bytes.writeUInt16LE(1, pe + 6);
  bytes.writeUInt16LE(240, pe + 20);
  bytes.writeUInt16LE(0x20b, optional);
  bytes.writeUInt32LE(16, optional + 108);
  bytes.writeUInt32LE(0x1000, optional + 120);
  bytes.writeUInt32LE((imports.length + 1) * 20, optional + 124);
  bytes.write('.idata', section);
  bytes.writeUInt32LE(512, section + 8);
  bytes.writeUInt32LE(0x1000, section + 12);
  bytes.writeUInt32LE(512, section + 16);
  bytes.writeUInt32LE(512, section + 20);
  let at = 768;
  imports.forEach((name, i) => {
    bytes.writeUInt32LE(0x1000 + at - 512, 512 + i * 20 + 12);
    at += 1 + bytes.write(name, at);
  });
  return bytes;
}

test('traces PE imports, case-insensitive names, architecture conflicts, and cycles', async t => {
  const root = await workspace(t);
  await put(root, 'native/app.exe', peFixture(['LIB.DLL', 'wrong.dll', 'api-ms-win-test.dll']));
  await put(root, 'native/lib.dll', peFixture(['app.exe', 'toolkit.dll']));
  await put(root, 'native/wrong.dll', peFixture([], 0xaa64));
  await put(root, 'shared/toolkit.dll', peFixture([]));
  const result = await nativeGraph(root, 'native/app.exe', { search: 'shared' });
  assert.equal(result.architecture, 'x64');
  assert.equal(result.packagedFileCount, 3);
  assert.equal(result.dependencyBytes, 2048);
  assert.deepEqual(result.edgeCounts, { packaged: 3, 'incompatible-image': 1, 'os-api-set': 1 });
  assert.equal(result.unresolved[0].name, 'wrong.dll');
  await assert.rejects(nativeGraph(root, '../outside.exe'), /relative/);
  await assert.rejects(nativeGraph(root, 'native/app.exe', { architecture: 'arm64' }), /not present/);
});

test('attributes LLD input sections and excludes overlapping Apple symbol aliases', async t => {
  const root = await workspace(t);
  const elf = await put(root, 'elf.map', [
    'VMA LMA Size Align Out     In      Symbol',
    '1000 1000 30 4 .text',
    '1000 1000 10 4         main.o:(.text)',
    '1000 1000 10 1                 main',
    '1010 1010 20 4         lib.a(other.o):(.text)',
  ].join('\n'));
  const first = await linkMap(elf);
  assert.equal(first.attributedBytes, 48);
  assert.deepEqual(first.owners, [{ name: 'lib.a(other.o)', bytes: 32 }, { name: 'main.o', bytes: 16 }]);
  const macho = await put(root, 'apple.map', [
    '# Path: app', '# Object files:', '[  1] first.o', '[  2] second.o', '# Sections:',
    '0x1000 0x30 __TEXT __text', '# Symbols:', '0x1000 0x20 [  1] _first', '0x1000 0x20 [  1] _alias',
    '0x1010 0x20 [  2] _second', '# Dead Stripped Symbols:', '<<dead>> 0x1000 [  1] _skipped',
  ].join('\n'));
  const second = await linkMap(macho);
  assert.equal(second.overlapBytes, 16);
  assert.equal(second.attributedBytes, 32);
  assert.equal(second.unattributedBytes, 0);
  assert.equal(second.symbols.length, 3);
});
