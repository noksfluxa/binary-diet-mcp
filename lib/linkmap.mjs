import { open, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { integer } from './diet.mjs';

const hex = value => BigInt(/^0x/i.test(value) ? value : `0x${value}`);
const limitBytes = 32 * 1024 ** 2;

async function readLines(path) {
  if (!(await stat(path)).isFile()) throw new Error('Expected a linker map file');
  const handle = await open(path, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > limitBytes) throw new Error('Linker map exceeds 32 MiB');
    const bytes = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const read = await handle.read(bytes, used, bytes.length - used, used);
      if (!read.bytesRead) break;
      used += read.bytesRead;
    }
    if (used !== before.size || (await handle.stat()).mtimeMs !== before.mtimeMs) throw new Error('Map changed while reading');
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)).split(/\r?\n/);
    if (lines.length > 300_000) throw new Error('Map exceeds 300,000 lines');
    return lines;
  } finally { await handle.close(); }
}

function lld(lines) {
  const sections = [];
  const symbols = [];
  let section;
  let object;
  for (const line of lines) {
    const row = /^\s*([0-9a-f]+)\s+[0-9a-f]+\s+([0-9a-f]+)\s+\d+( +)(\S.*)$/i.exec(line);
    if (!row) continue;
    const [, address, size, indent, label] = row;
    const start = hex(address);
    const bytes = hex(size);
    if (indent.length === 1 && /^[\w.][^\s=]*$/.test(label)) {
      section = { name: label, start, end: start + bytes, ranges: [] };
      sections.push(section);
      object = undefined;
    } else if (indent.length === 9) {
      object = /^(.*?)\s*:\(.*\)$/.exec(label)?.[1];
      if (object && section && bytes) section.ranges.push({ start, end: start + bytes, object });
    } else if (indent.length >= 17 && object && section && bytes) {
      symbols.push({ name: label, owner: object, bytes });
    }
  }
  return { sections, symbols };
}

function apple(lines) {
  const objects = new Map();
  const sections = [];
  const symbols = [];
  let mode;
  let unplaced = 0;
  for (const line of lines) {
    if (line === '# Object files:') { mode = 'objects'; continue; }
    if (line === '# Sections:') { mode = 'sections'; continue; }
    if (line === '# Symbols:') {
      sections.sort((a, b) => a.start < b.start ? -1 : Number(a.start > b.start));
      mode = 'symbols';
      continue;
    }
    if (line === '# Dead Stripped Symbols:') break;
    if (mode === 'objects') {
      const match = /^\[\s*(\d+)\]\s+(\S.*)$/.exec(line);
      if (match) objects.set(match[1], match[2]);
    } else if (mode === 'sections') {
      const match = /^(0x[0-9a-f]+)\s+(0x[0-9a-f]+)\s+(\S+)\s+(\S+)/i.exec(line);
      if (match) {
        const start = hex(match[1]);
        sections.push({ name: `${match[3]},${match[4]}`, start, end: start + hex(match[2]), ranges: [] });
      }
    } else if (mode === 'symbols') {
      const match = /^(0x[0-9a-f]+)\s+(0x[0-9a-f]+)\s+\[\s*(\d+)\]\s+(\S.*)$/i.exec(line);
      if (!match) continue;
      const bytes = hex(match[2]);
      if (!bytes) continue;
      const start = hex(match[1]);
      const owner = objects.get(match[3]);
      let low = 0;
      let high = sections.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (sections[mid].start <= start) low = mid + 1;
        else high = mid;
      }
      const section = sections[low - 1];
      if (!owner || !section || start + bytes > section.end) { unplaced++; continue; }
      section.ranges.push({ start, end: start + bytes, object: owner });
      symbols.push({ name: match[4], owner, bytes });
    }
  }
  return { sections, symbols, unplaced };
}

const sortSize = (a, b) => a.bytes > b.bytes ? -1 : a.bytes < b.bytes ? 1 : a.name.localeCompare(b.name, 'en');

export async function linkMap(path, { limit = 20 } = {}) {
  integer(limit, 'limit', 1, 1000);
  const file = resolve(path);
  const lines = await readLines(file);
  const format = lines.some(line => /^\s*VMA\s+LMA\s+Size\s+Align\s+Out\s+In\s+Symbol\s*$/.test(line)) ? 'lld-elf'
    : lines.some(line => line === '# Object files:') && lines.some(line => line === '# Symbols:') ? 'apple' : null;
  if (!format) throw new Error('Expected an LLVM LLD ELF map or an Apple-style link map');
  const { sections, symbols, unplaced = 0 } = format === 'lld-elf' ? lld(lines) : apple(lines);
  if (!sections.length) throw new Error('No supported section records in map');
  const owners = new Map();
  let attributed = 0n;
  let overlaps = 0n;
  let reported = 0n;
  let skipped = unplaced;
  for (const section of sections) {
    reported += section.end - section.start;
    const points = [];
    for (const range of section.ranges) {
      if (range.start < section.start || range.end > section.end) { skipped++; continue; }
      points.push([range.start, range.object, 1], [range.end, range.object, -1]);
    }
    points.sort(([a], [b]) => a < b ? -1 : Number(a > b));
    const active = new Map();
    let last = section.start;
    for (const [address, owner, change] of points) {
      const width = address - last;
      if (active.size === 1) {
        const name = active.keys().next().value;
        owners.set(name, (owners.get(name) ?? 0n) + width);
        attributed += width;
      } else if (active.size > 1) overlaps += width;
      const next = (active.get(owner) ?? 0) + change;
      if (next) active.set(owner, next);
      else active.delete(owner);
      last = address;
    }
  }
  const number = value => {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Map byte total exceeds safe integer range');
    return Number(value);
  };
  const render = rows => rows.sort(sortSize).slice(0, limit).map(row => ({ ...row, bytes: number(row.bytes) }));
  return { schemaVersion: 1, kind: 'link-map', path: file, format, sectionCount: sections.length, ownerCount: owners.size,
    mappedBytes: number(reported), attributedBytes: number(attributed), overlapBytes: number(overlaps),
    unattributedBytes: number(reported - attributed - overlaps), skippedRanges: skipped,
    owners: render([...owners].filter(([, bytes]) => bytes > 0n).map(([name, bytes]) => ({ name, bytes }))),
    sections: render(sections.map(section => ({ name: section.name, bytes: section.end - section.start }))),
    symbols: render(symbols), notes: ['Link-map sizes describe linker layout. Zero-fill, padding, aliases, and load-image layout can differ from bytes on disk.',
      'Overlapping ranges with different owners stay unassigned. Symbols are shown as linker entries and may alias one another.'] };
}
