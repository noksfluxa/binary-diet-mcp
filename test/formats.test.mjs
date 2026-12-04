import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stripDebug, weigh } from '../lib/diet.mjs';

async function fixture(t, bytes) {
  const dir = await mkdtemp(join(tmpdir(), 'binary-diet-format-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'artifact');
  await writeFile(path, bytes);
  return path;
}

test('separates ELF zero-fill bytes from files and accepts extended section counts', async t => {
  const tableAt = 64;
  const nameAt = 64 + 4 * 64;
  const names = Buffer.from('\0.shstrtab\0.text\0.bss\0');
  const textAt = nameAt + names.length;
  const bytes = Buffer.alloc(textAt + 4);
  Buffer.from('7f454c46020101', 'hex').copy(bytes);
  bytes.writeBigUInt64LE(BigInt(tableAt), 40);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt16LE(0xffff, 62);
  bytes.writeBigUInt64LE(4n, tableAt + 32);
  bytes.writeUInt32LE(1, tableAt + 40);
  for (const [i, name, type, offset, size] of [[1, 1, 3, nameAt, names.length], [2, 11, 1, textAt, 4], [3, 17, 8, bytes.length, 8192]]) {
    const entry = tableAt + 64 * i;
    bytes.writeUInt32LE(name, entry);
    bytes.writeUInt32LE(type, entry + 4);
    bytes.writeBigUInt64LE(BigInt(offset), entry + 24);
    bytes.writeBigUInt64LE(BigInt(size), entry + 32);
  }
  names.copy(bytes, nameAt);
  const report = await weigh(await fixture(t, bytes));
  assert.equal(report.format, 'elf');
  assert.equal(report.rows.find(row => row.name === '.text').bytes, 4);
  assert.deepEqual(report.largestZeroFill, [{ name: '.bss', bytes: 0, zeroFillBytes: 8192 }]);
});

test('labels universal Mach-O sections by architecture and rejects signed copies', async t => {
  function slice(cpu, signed) {
    const commandSize = 72 + 80 + (signed ? 16 : 0);
    const bytes = Buffer.alloc(32 + commandSize + 16);
    bytes.writeUInt32LE(0xfeedfacf);
    bytes.writeUInt32LE(cpu, 4);
    bytes.writeUInt32LE(signed ? 2 : 1, 16);
    bytes.writeUInt32LE(commandSize, 20);
    bytes.writeUInt32LE(0x19, 32);
    bytes.writeUInt32LE(152, 36);
    bytes.writeUInt32LE(1, 96);
    bytes.write('__text', 104);
    bytes.write('__TEXT', 120);
    bytes.writeBigUInt64LE(16n, 144);
    bytes.writeUInt32LE(32 + commandSize, 152);
    if (signed) {
      bytes.writeUInt32LE(0x1d, 184);
      bytes.writeUInt32LE(16, 188);
    }
    return bytes;
  }
  const arm = slice(0x100000c, true);
  const x64 = slice(0x1000007, false);
  const fat = Buffer.alloc(48);
  fat.writeUInt32BE(0xcafebabe);
  fat.writeUInt32BE(2, 4);
  fat.writeUInt32BE(0x100000c, 8);
  fat.writeUInt32BE(fat.length, 16);
  fat.writeUInt32BE(arm.length, 20);
  fat.writeUInt32BE(0x1000007, 28);
  fat.writeUInt32BE(fat.length + arm.length, 36);
  fat.writeUInt32BE(x64.length, 40);
  const path = await fixture(t, Buffer.concat([fat, arm, x64]));
  const report = await weigh(path);
  assert.equal(report.format, 'mach-o');
  assert.equal(report.architectures, 2);
  assert.deepEqual(report.rows, [{ name: 'arm64 / __TEXT,__text', bytes: 16 }, { name: 'x86_64 / __TEXT,__text', bytes: 16 }]);
  await assert.rejects(stripDebug(path, `${path}.out`), /code signature/);
});

test('reads ZIP64 footer and extended compressed and uncompressed sizes', async t => {
  const local = Buffer.from('504b0304', 'hex');
  const name = Buffer.from('sample');
  const extra = Buffer.alloc(20);
  extra.writeUInt16LE(1);
  extra.writeUInt16LE(16, 2);
  extra.writeBigUInt64LE(80n, 4);
  extra.writeBigUInt64LE(20n, 12);
  const row = Buffer.alloc(46);
  row.writeUInt32LE(0x02014b50);
  row.writeUInt32LE(0xffffffff, 20);
  row.writeUInt32LE(0xffffffff, 24);
  row.writeUInt16LE(name.length, 28);
  row.writeUInt16LE(extra.length, 30);
  const directory = Buffer.concat([row, name, extra]);
  const footer = Buffer.alloc(56);
  footer.writeUInt32LE(0x06064b50);
  footer.writeBigUInt64LE(44n, 4);
  footer.writeBigUInt64LE(1n, 24);
  footer.writeBigUInt64LE(1n, 32);
  footer.writeBigUInt64LE(BigInt(directory.length), 40);
  footer.writeBigUInt64LE(BigInt(local.length), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  locator.writeBigUInt64LE(BigInt(directory.length + local.length), 8);
  locator.writeUInt32LE(1, 16);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.fill(0xff, 8, 20);
  const path = await fixture(t, Buffer.concat([local, directory, footer, locator, end]));
  const report = await weigh(path);
  assert.deepEqual(report.rows, [{ name: 'sample', bytes: 20, unpackedBytes: 80 }]);
});
