import { basename } from 'node:path';

const MAX_ROWS = 100_000;
const MAX_NAME_BYTES = 16 * 1024 * 1024;
const wasmNames = ['custom', 'type', 'import', 'function', 'table', 'memory', 'global',
  'export', 'start', 'element', 'code', 'data', 'data-count', 'tag'];

export function requireFormat(condition, message) {
  if (!condition) throw new Error(message);
}

function number64(value) {
  requireFormat(value <= BigInt(Number.MAX_SAFE_INTEGER), 'Unsupported 64-bit size or offset');
  return Number(value);
}

export class Reader {
  constructor(handle, size, start = 0) {
    this.handle = handle;
    this.size = size;
    this.start = start;
  }

  contains(offset, length) {
    return Number.isSafeInteger(offset) && Number.isSafeInteger(length) &&
      offset >= 0 && length >= 0 && offset <= this.size - length;
  }

  async read(offset, length) {
    requireFormat(this.contains(offset, length), 'Section or header extends beyond end of file');
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await this.handle.read(bytes, 0, length, this.start + offset);
    requireFormat(bytesRead === length, 'File changed during inspection');
    return bytes;
  }

  slice(offset, length) {
    requireFormat(this.contains(offset, length), 'Architecture slice extends beyond end of file');
    return new Reader(this.handle, length, this.start + offset);
  }
}

function cString(buffer, offset) {
  if (offset >= buffer.length) return '';
  const end = buffer.indexOf(0, offset);
  return buffer.toString('utf8', offset, Math.min(end < 0 ? buffer.length : end, offset + 4096));
}

function diskRow(reader, name, offset, bytes, extra = {}) {
  requireFormat(bytes === 0 || reader.contains(offset, bytes), `Range for ${name} extends beyond end of file`);
  return { name, bytes, ...extra };
}

async function elf(reader, prefix) {
  const wide = prefix[4] === 2;
  const le = prefix[5] === 1;
  requireFormat([1, 2].includes(prefix[4]) && [1, 2].includes(prefix[5]), 'Invalid ELF encoding');
  const u16 = (b, o) => le ? b.readUInt16LE(o) : b.readUInt16BE(o);
  const u32 = (b, o) => le ? b.readUInt32LE(o) : b.readUInt32BE(o);
  const word = (b, o) => wide ? number64(le ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o)) : u32(b, o);
  const header = await reader.read(0, wide ? 64 : 52);
  const machine = u16(header, 18);
  const architecture = ({ 3: 'x86', 8: 'mips', 20: 'ppc', 21: 'ppc64', 22: 's390', 40: 'arm', 62: 'x64', 183: 'arm64', 243: 'riscv' })[machine] ?? `elf-${machine}`;
  const offset = word(header, wide ? 40 : 32);
  const entrySize = u16(header, wide ? 58 : 46);
  let count = u16(header, wide ? 60 : 48);
  let namesIndex = u16(header, wide ? 62 : 50);
  if (offset === 0) return { rows: [], architecture, dependencyCoverage: 'unavailable', notes: ['ELF has no section table.'] };
  requireFormat(entrySize >= (wide ? 64 : 40), 'Invalid ELF section entry size');
  if (!count || namesIndex === 0xffff) {
    const first = await reader.read(offset, wide ? 64 : 40);
    if (!count) count = word(first, wide ? 32 : 20);
    if (namesIndex === 0xffff) namesIndex = u32(first, wide ? 40 : 24);
  }
  requireFormat(count <= MAX_ROWS && count * entrySize <= MAX_NAME_BYTES && namesIndex < count,
    'Invalid or oversized ELF section table');
  const table = await reader.read(offset, count * entrySize);
  const section = (i) => {
    const entry = table.subarray(i * entrySize);
    return { nameOffset: u32(entry, 0), type: u32(entry, 4),
      offset: word(entry, wide ? 24 : 16), size: word(entry, wide ? 32 : 20), link: u32(entry, wide ? 40 : 24) };
  };
  const namesSection = section(namesIndex);
  requireFormat(!namesIndex || namesSection.size <= MAX_NAME_BYTES, 'ELF section names are too large');
  const names = namesIndex ? await reader.read(namesSection.offset, namesSection.size) : Buffer.alloc(0);
  const rows = [];
  const direct = new Set();
  const notes = [];
  for (let i = 1; i < count; i++) {
    const item = section(i);
    const name = cString(names, item.nameOffset) || `section #${i}`;
    rows.push(diskRow(reader, name, item.offset, item.type === 8 ? 0 : item.size,
      item.type === 8 ? { zeroFillBytes: item.size } : {}));
    if (item.type !== 6) continue;  // SHT_DYNAMIC
    try {
      requireFormat(item.link > 0 && item.link < count && item.size <= MAX_NAME_BYTES, 'Invalid dynamic section');
      const strings = section(item.link);
      requireFormat(strings.size <= MAX_NAME_BYTES, 'Dynamic strings are too large');
      const dyn = await reader.read(item.offset, item.size);
      const names = await reader.read(strings.offset, strings.size);
      const entrySize = wide ? 16 : 8;
      for (let at = 0; at + entrySize <= dyn.length; at += entrySize) {
        // Only DT_NULL and DT_NEEDED are of interest. Flags and processor-specific tags can be signed.
        const tag = wide ? (le ? dyn.readBigInt64LE(at) : dyn.readBigInt64BE(at)) : BigInt(u32(dyn, at));
        if (tag === 0n) break;
        if (tag !== 1n) continue;
        const name = cString(names, word(dyn, at + entrySize / 2));
        requireFormat(name, 'Invalid dependency name');
        direct.add(name);
      }
    } catch { notes.push('Some ELF dependency records could not be read.'); }
  }
  return { rows, architecture, dependencies: [...direct].sort(), dependencyCoverage: notes.length ? 'partial' : 'section-table', notes };
}

async function pe(reader) {
  const dos = await reader.read(0, 64);
  const offset = dos.readUInt32LE(60);
  const header = await reader.read(offset, 24);
  requireFormat(header.readUInt32LE() === 0x4550, 'Missing PE signature');
  const count = header.readUInt16LE(6);
  const machine = header.readUInt16LE(4);
  const architecture = ({ 0x14c: 'x86', 0x8664: 'x64', 0x1c4: 'arm', 0xaa64: 'arm64', 0xa641: 'arm64ec', 0xa64e: 'arm64x' })[machine] ?? `pe-${machine}`;
  const optionalSize = header.readUInt16LE(20);
  const optional = await reader.read(offset + 24, optionalSize);
  const magic = optional.length >= 2 ? optional.readUInt16LE() : 0;
  requireFormat(magic === 0x10b || magic === 0x20b, 'Unsupported PE optional header');
  const directories = magic === 0x20b ? 112 : 96;
  requireFormat(optionalSize >= directories, 'Truncated PE optional header');
  const directoryCount = optional.readUInt32LE(directories - 4);
  requireFormat(directoryCount <= Math.floor((optionalSize - directories) / 8), 'Truncated PE data directories');
  const signed = directoryCount > 4 && (optional.readUInt32LE(directories + 32) !== 0 || optional.readUInt32LE(directories + 36) !== 0);
  const table = await reader.read(offset + 24 + optionalSize, count * 40);
  const rows = [];
  const ranges = [];
  for (let i = 0; i < count; i++) {
    const entry = table.subarray(i * 40, i * 40 + 40);
    rows.push(diskRow(reader, cString(entry.subarray(0, 8), 0) || `section #${i + 1}`,
      entry.readUInt32LE(20), entry.readUInt32LE(16), { virtualBytes: entry.readUInt32LE(8) }));
    ranges.push({ rva: entry.readUInt32LE(12), offset: entry.readUInt32LE(20), length: entry.readUInt32LE(16) });
  }
  const notes = [];
  const imports = new Set();
  const delayed = new Set();
  const platformKind = directoryCount > 14 && optional.readUInt32LE(directories + 112) !== 0 ? 'clr' : 'native';
  const mapped = rva => {
    const range = ranges.find(entry => rva >= entry.rva && rva - entry.rva < entry.length);
    if (range) return { offset: range.offset + rva - range.rva, length: range.length - (rva - range.rva) };
    const headers = optional.readUInt32LE(60);
    if (rva < headers && rva < reader.size) return { offset: rva, length: Math.min(headers, reader.size) - rva };
    throw new Error('Unmapped import RVA');
  };
  for (const [index, width, nameAt] of [[1, 20, 12], [13, 32, 4]]) {
    if (directoryCount <= index) continue;
    const rva = optional.readUInt32LE(directories + 8 * index);
    const declared = optional.readUInt32LE(directories + 8 * index + 4);
    if (!rva || !declared) continue;
    try {
      const range = mapped(rva);
      const data = await reader.read(range.offset, Math.min(range.length, declared, width * 4097));
      let terminated = false;
      for (let at = 0; at + width <= data.length; at += width) {
        let nameRva = data.readUInt32LE(at + nameAt);
        if (!nameRva) { terminated = true; break; }
        if (index === 13 && !(data.readUInt32LE(at) & 1)) {
          const base = magic === 0x20b ? number64(optional.readBigUInt64LE(24)) : optional.readUInt32LE(28);
          requireFormat(nameRva >= base, 'Unmapped delay-load DLL name');
          nameRva -= base;
        }
        const nameRange = mapped(nameRva);
        const name = cString(await reader.read(nameRange.offset, Math.min(4096, nameRange.length)), 0);
        requireFormat(name, 'Invalid import DLL name');
        imports.add(name);
        if (index === 13) delayed.add(name);
      }
      if (!terminated) notes.push('Some PE import descriptors could not be read within the table limit.');
    } catch { notes.push('Some PE import descriptors could not be read.'); }
  }
  return { rows, signed, architecture, platformKind, dependencies: [...imports].sort(), delayedDependencies: [...delayed].sort(),
    dependencyCoverage: notes.length ? 'partial' : 'import-tables', notes };
}

const machKinds = new Map([[0xfeedface, [false, false]], [0xcefaedfe, [false, true]],
  [0xfeedfacf, [true, false]], [0xcffaedfe, [true, true]]]);
const fatKinds = new Map([[0xcafebabe, [false, false]], [0xbebafeca, [false, true]],
  [0xcafebabf, [true, false]], [0xbfbafeca, [true, true]]]);

function machCpu(cpu) {
  return ({ 7: 'x86', 12: 'arm', 18: 'ppc', 0x1000007: 'x86_64',
    0x100000c: 'arm64', 0x200000c: 'arm64_32', 0x1000012: 'ppc64' })[cpu] ?? `cpu-${cpu}`;
}

async function mach(reader, kind) {
  const [wide, le] = kind;
  const u32 = (b, o) => le ? b.readUInt32LE(o) : b.readUInt32BE(o);
  const headerSize = wide ? 32 : 28;
  const header = await reader.read(0, headerSize);
  const count = u32(header, 16);
  const commandSize = u32(header, 20);
  requireFormat(count <= MAX_ROWS && commandSize <= MAX_NAME_BYTES, 'Oversized Mach-O command table');
  const commands = await reader.read(headerSize, commandSize);
  const rows = [];
  const dependencies = new Set();
  let cursor = 0;
  let signed = false;
  for (let i = 0; i < count; i++) {
    requireFormat(cursor + 8 <= commands.length, 'Truncated Mach-O command');
    const type = u32(commands, cursor);
    const size = u32(commands, cursor + 4);
    requireFormat(size >= 8 && cursor + size <= commands.length, 'Invalid Mach-O command size');
    const command = commands.subarray(cursor, cursor + size);
    cursor += size;
    if (type === 0x1d) signed = true;
    if ([0xc, 0x80000018, 0x8000001f, 0x20, 0x80000023].includes(type) && size >= 24) {
      const name = cString(command, u32(command, 8));
      if (name) dependencies.add(name);
    }
    if (type !== (wide ? 0x19 : 1)) continue;
    const segmentSize = wide ? 72 : 56;
    const entrySize = wide ? 80 : 68;
    requireFormat(size >= segmentSize, 'Truncated Mach-O segment');
    const sections = u32(command, wide ? 64 : 48);
    requireFormat(segmentSize + entrySize * sections <= size && rows.length + sections <= MAX_ROWS,
      'Invalid or oversized Mach-O section table');
    for (let j = 0; j < sections; j++) {
      const start = segmentSize + j * entrySize;
      const section = command.subarray(start, start + entrySize);
      const name = `${cString(section.subarray(16, 32), 0)},${cString(section.subarray(0, 16), 0)}`;
      const length = wide ? number64(le ? section.readBigUInt64LE(40) : section.readBigUInt64BE(40)) : u32(section, 36);
      const type = u32(section, wide ? 64 : 56) & 0xff;
      const zeroFill = [1, 0xc, 0x12].includes(type);
      rows.push(diskRow(reader, name, u32(section, wide ? 48 : 40), zeroFill ? 0 : length,
        zeroFill ? { zeroFillBytes: length } : {}));
    }
  }
  return { rows, signed, architecture: machCpu(u32(header, 4)), dependencies: [...dependencies].sort(), dependencyCoverage: 'load-commands' };
}

async function fatMach(reader, kind) {
  const [wide, le] = kind;
  const u32 = (b, o) => le ? b.readUInt32LE(o) : b.readUInt32BE(o);
  const word = (b, o) => wide ? number64(le ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o)) : u32(b, o);
  const count = u32(await reader.read(0, 8), 4);
  requireFormat(count > 0 && count <= 64, 'Invalid Mach-O architecture count');
  const entrySize = wide ? 32 : 20;
  const table = await reader.read(8, entrySize * count);
  const rows = [];
  const dependencies = new Set();
  const slices = [];
  let signed = false;
  for (let i = 0; i < count; i++) {
    const entry = table.subarray(i * entrySize, (i + 1) * entrySize);
    const slice = reader.slice(word(entry, 8), word(entry, wide ? 16 : 12));
    const kind = machKinds.get((await slice.read(0, 4)).readUInt32BE());
    requireFormat(kind, 'Invalid Mach-O architecture slice');
    const result = await mach(slice, kind);
    slices.push({ architecture: result.architecture, dependencies: result.dependencies });
    requireFormat(rows.length + result.rows.length <= MAX_ROWS, 'Oversized Mach-O section table');
    rows.push(...result.rows.map(row => ({ ...row, name: `${result.architecture} / ${row.name}` })));
    for (const name of result.dependencies) dependencies.add(name);
    signed ||= result.signed;
  }
  return { rows, signed, architectures: count, dependencies: [...dependencies].sort(), dependencySlices: slices, dependencyCoverage: 'load-commands' };
}

function leb32(buffer, offset) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const byte = buffer[offset + i];
    requireFormat(byte !== undefined && (i < 4 || byte <= 15), 'Invalid Wasm LEB128 length');
    value += (byte & 0x7f) * (2 ** (i * 7));
    if (!(byte & 0x80)) return [value, i + 1];
  }
  throw new Error('Invalid Wasm LEB128 length');
}

export async function wasmSections(reader) {
  const header = await reader.read(0, 8);
  requireFormat(header.readUInt32BE() === 0x0061736d && header.readUInt32LE(4) === 1, 'Only core Wasm version 1 is supported');
  const rows = [];
  let offset = 8;
  while (offset < reader.size) {
    requireFormat(rows.length < MAX_ROWS, 'Too many Wasm sections');
    const entry = await reader.read(offset, Math.min(6, reader.size - offset));
    const id = entry[0];
    const [length, width] = leb32(entry, 1);
    const data = offset + 1 + width;
    requireFormat(reader.contains(data, length), 'Truncated Wasm section');
    let name = wasmNames[id] ?? `section #${id}`;
    if (id === 0) {
      const [nameLength, nameWidth] = leb32(await reader.read(data, Math.min(5, length)), 0);
      requireFormat(nameLength + nameWidth <= length, 'Truncated Wasm custom section name');
      name = (await reader.read(data + nameWidth, Math.min(nameLength, 4096))).toString('utf8') || 'custom';
    }
    rows.push({ name, bytes: data + length - offset, offset, id });
    offset = data + length;
  }
  return rows;
}

async function zip(reader) {
  const start = Math.max(0, reader.size - 65_557);
  const tail = await reader.read(start, reader.size - start);
  let endAt = tail.length - 22;
  for (; endAt >= 0; endAt--) {
    if (tail.readUInt32LE(endAt) === 0x06054b50 && endAt + 22 + tail.readUInt16LE(endAt + 20) === tail.length) break;
  }
  requireFormat(endAt >= 0, 'ZIP central directory footer is missing');
  const end = tail.subarray(endAt);
  requireFormat(end.readUInt16LE(4) === 0 && end.readUInt16LE(6) === 0 &&
    end.readUInt16LE(8) === end.readUInt16LE(10), 'Multi-disk ZIP files are unsupported');
  let count = end.readUInt16LE(10);
  let tableSize = end.readUInt32LE(12);
  let tableOffset = end.readUInt32LE(16);
  if (count === 0xffff || tableSize === 0xffffffff || tableOffset === 0xffffffff) {
    const locator = await reader.read(start + endAt - 20, 20);
    requireFormat(locator.readUInt32LE() === 0x07064b50 && locator.readUInt32LE(4) === 0 &&
      locator.readUInt32LE(16) === 1, 'Invalid ZIP64 locator');
    const footer = await reader.read(number64(locator.readBigUInt64LE(8)), 56);
    requireFormat(footer.readUInt32LE() === 0x06064b50 && footer.readUInt32LE(16) === 0 &&
      footer.readUInt32LE(20) === 0 && footer.readBigUInt64LE(24) === footer.readBigUInt64LE(32),
    'Invalid ZIP64 directory footer');
    count = number64(footer.readBigUInt64LE(32));
    tableSize = number64(footer.readBigUInt64LE(40));
    tableOffset = number64(footer.readBigUInt64LE(48));
  }
  requireFormat(count <= MAX_ROWS && tableSize <= 64 * 1024 * 1024 && tableOffset + tableSize <= start + endAt,
    'Invalid or oversized ZIP central directory');
  const table = await reader.read(tableOffset, tableSize);
  const rows = [];
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    requireFormat(cursor + 46 <= table.length && table.readUInt32LE(cursor) === 0x02014b50,
      'Invalid ZIP central directory entry');
    const nameLength = table.readUInt16LE(cursor + 28);
    const extraLength = table.readUInt16LE(cursor + 30);
    const commentLength = table.readUInt16LE(cursor + 32);
    const nameAt = cursor + 46;
    const extraAt = nameAt + nameLength;
    const extraEnd = extraAt + extraLength;
    let bytes = table.readUInt32LE(cursor + 20);
    let unpackedBytes = table.readUInt32LE(cursor + 24);
    requireFormat(table.readUInt16LE(cursor + 34) === 0, 'Multi-disk ZIP files are unsupported');
    cursor = extraEnd + commentLength;
    requireFormat(cursor <= table.length, 'Truncated ZIP directory entry');
    if (bytes === 0xffffffff || unpackedBytes === 0xffffffff) {
      let field = extraAt;
      while (field + 4 <= extraEnd && table.readUInt16LE(field) !== 1) field += 4 + table.readUInt16LE(field + 2);
      requireFormat(field + 4 <= extraEnd, 'Missing ZIP64 sizes');
      const size = table.readUInt16LE(field + 2);
      let value = field + 4;
      requireFormat(value + size <= extraEnd && size >= 8 * (Number(bytes === 0xffffffff) + Number(unpackedBytes === 0xffffffff)),
        'Truncated ZIP64 sizes');
      if (unpackedBytes === 0xffffffff) {
        unpackedBytes = number64(table.readBigUInt64LE(value));
        value += 8;
      }
      if (bytes === 0xffffffff) bytes = number64(table.readBigUInt64LE(value));
    }
    const name = table.toString('utf8', nameAt, Math.min(extraAt, nameAt + 4096));
    if (!(name.endsWith('/') && bytes === 0 && unpackedBytes === 0)) rows.push({ name, bytes, unpackedBytes });
  }
  return { rows, notes: ['Entry sizes come from the central directory. Headers, signing blocks, and alignment are part of the total.'] };
}

export async function inspectFormat(reader, filename) {
  const prefix = await reader.read(0, Math.min(8, reader.size));
  if (prefix.length >= 4) {
    const magic = prefix.readUInt32BE();
    if (magic === 0x7f454c46) return { format: 'elf', ...await elf(reader, prefix) };
    if (magic === 0x0061736d) {
      const rows = await wasmSections(reader);
      return { format: 'wasm', rows: rows.map(({ name, bytes }) => ({ name, bytes })) };
    }
    if (prefix.readUInt16BE() === 0x4d5a) return { format: 'pe', ...await pe(reader) };
    if (machKinds.has(magic)) return { format: 'mach-o', ...await mach(reader, machKinds.get(magic)) };
    if (fatKinds.has(magic) && !(magic === 0xcafebabe && prefix.readUInt16BE(6) > 64)) {
      return { format: 'mach-o', ...await fatMach(reader, fatKinds.get(magic)) };
    }
    if ([0x504b0304, 0x504b0506].includes(magic)) return { format: 'zip', ...await zip(reader) };
  }
  const name = basename(filename);
  return { format: 'file', rows: [{ name, bytes: reader.size }], notes: ['Total size only for this file type.'] };
}
