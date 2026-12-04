import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { weigh } from '../lib/diet.mjs';

const target = process.execPath;
const exec = (command, args, options) => spawnSync(command, args, { encoding: 'utf8', timeout: 15_000, windowsHide: true, ...options });

test('matches the Windows .NET PEReader section table on a real executable', { skip: process.platform !== 'win32' }, async t => {
  const cmd = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Reflection.Metadata; ` +
    `$f=[IO.File]::OpenRead($env:BINARY_DIET_PE_REFERENCE); try { $reader=[Reflection.PortableExecutable.PEReader]::new($f); ` +
    `ConvertTo-Json -Compress -InputObject @($reader.PEHeaders.SectionHeaders | ForEach-Object ` +
    `{ [ordered]@{ name=$_.Name; bytes=$_.SizeOfRawData; virtualBytes=$_.VirtualSize } }) ` +
    `} finally { $f.Dispose() }`;
  const result = exec('pwsh', ['-NoProfile', '-NonInteractive', '-Command', cmd], { env: { ...process.env, BINARY_DIET_PE_REFERENCE: target } });
  if (result.error?.code === 'ENOENT') { t.skip('PowerShell 7 reference reader unavailable'); return; }
  assert.equal(result.status, 0, result.stderr);
  const expected = JSON.parse(result.stdout);
  const actual = await weigh(target, 1000);
  assert.deepEqual([...actual.rows].sort(byName), expected.sort(byName));
});

const byName = (a, b) => a.name.localeCompare(b.name, 'en');

test('matches the Linux readelf section table on a real executable', { skip: process.platform !== 'linux' }, async t => {
  const result = exec('readelf', ['--wide', '--sections', target], { env: { ...process.env, LC_ALL: 'C' } });
  if (result.error?.code === 'ENOENT') { t.skip('GNU readelf unavailable'); return; }
  assert.equal(result.status, 0, result.stderr);
  const expected = [];
  for (const row of result.stdout.matchAll(/^\s*\[\s*([0-9]+)\]\s+(\S+)\s+(\S+)\s+[\da-f]+\s+[\da-f]+\s+([\da-f]+)/gmi)) {
    if (row[1] === '0') continue;
    const size = Number.parseInt(row[4], 16);
    expected.push({ name: row[2], bytes: row[3] === 'NOBITS' ? 0 : size, ...(row[3] === 'NOBITS' && { zeroFillBytes: size }) });
  }
  const actual = await weigh(target, 1000);
  assert.ok(expected.length > 5);
  assert.deepEqual([...actual.rows].sort(byName), expected.sort(byName));
});

test('matches the macOS otool section table on a real executable', { skip: process.platform !== 'darwin' }, async t => {
  const result = exec('/usr/bin/otool', ['-arch', 'all', '-l', target]);
  if (result.error?.code === 'ENOENT') { t.skip('Apple otool unavailable'); return; }
  assert.equal(result.status, 0, result.stderr);
  const expected = new Map();
  const actual = new Map();
  function add(rows, name, bytes, zeroFillBytes) {
    const prior = rows.get(name) ?? { name, bytes: 0, zeroFillBytes: 0 };
    prior.bytes += bytes;
    prior.zeroFillBytes += zeroFillBytes;
    rows.set(name, prior);
  }
  for (const section of result.stdout.split(/^\s*Section\s*$/m).slice(1)) {
    const match = /^\s*sectname\s+(\S+)\s+segname\s+(\S+)\s+addr\s+0x[\da-f]+\s+size\s+(0x[\da-f]+)/im.exec(section);
    const flags = /^\s*flags\s+(0x[\da-f]+)/im.exec(section);
    if (!match || !flags) continue;
    const size = Number(match[3]);
    const zero = [1, 0xc, 0x12].includes(Number(flags[1]) & 0xff);
    add(expected, `${match[2]},${match[1]}`, zero ? 0 : size, zero ? size : 0);
  }
  for (const row of (await weigh(target, 1000)).rows) add(actual, row.name.split(' / ').at(-1), row.bytes, row.zeroFillBytes ?? 0);
  assert.ok(expected.size > 5);
  assert.deepEqual([...actual.values()].sort(byName), [...expected.values()].sort(byName));
});
