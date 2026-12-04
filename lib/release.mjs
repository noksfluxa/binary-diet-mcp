import { join, posix } from 'node:path';
import { inventory, integer, loadReport } from './diet.mjs';

const { basename, dirname, normalize } = posix;
const runtimePath = /(?:^|\/)runtimes\/([a-z0-9][a-z0-9.-]*)\/(?:native|lib)\//i;
const legalPath = /(?:^|\/)(?:legal|licenses?|notices?|copying|copyright)(?:[./_-]|$)/i;
const nativeFormats = new Set(['pe', 'elf', 'mach-o']);
const safeRelative = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
  !/[:\\\x00-\x1f]/.test(value) && !value.split('/').some(part => !part || part === '.' || part === '..');
const byBytes = (a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : Number(a.name > b.name));
const jsonObject = value => value && typeof value === 'object' && !Array.isArray(value);

function addGroup(groups, name, bytes, extra = {}) {
  const record = groups.get(name) ?? { name, bytes: 0, files: 0, ...extra };
  record.files++;
  record.bytes += bytes;
  groups.set(name, record);
}

function runtimeFamily(rid) {
  if (/^win(?:\d|[-.]|$)/.test(rid)) return 'win';
  if (/^(?:linux|alpine|debian|ubuntu|fedora|rhel)(?:[-.]|$)/.test(rid)) return 'linux';
  return /^(osx|ios|iossimulator|maccatalyst|android|freebsd|browser|wasi)(?:[-.]|$)/.exec(rid)?.[1];
}

const ridArchitecture = rid => /-(x64|x86|arm64|arm|loongarch64|riscv64|s390x|ppc64le|wasm)$/.exec(rid)?.[1];

function incompatible(candidate, target, keep) {
  if (keep.has(candidate)) return false;
  const family = runtimeFamily(candidate);
  const targetFamily = runtimeFamily(target);
  const arch = ridArchitecture(candidate);
  const targetArch = ridArchitecture(target);
  // Apple targets often share generic fallback assets. Preserve anything whose family is uncertain.
  const apple = new Set(['osx', 'ios', 'iossimulator', 'maccatalyst']);
  const related = family === targetFamily || (apple.has(family) && apple.has(targetFamily));
  if (!family || !targetFamily) return false;
  return !related || Boolean(arch && targetArch && arch !== targetArch);
}

async function dotnetAssets(path) {
  if (!path) return null;
  const data = await loadReport(path);
  const selected = data?.runtimeTarget?.name;
  const target = typeof selected === 'string' && Object.hasOwn(data.targets ?? {}, selected) && data.targets[selected];
  if (!jsonObject(target)) throw new Error('Expected a .NET .deps.json file with its declared runtime target');
  const assets = new Map();
  const flat = new Map();
  for (const [owner, detail] of Object.entries(target)) {
    if (!jsonObject(detail)) continue;
    for (const [kind, collection] of [['runtimeTarget', detail.runtimeTargets], ['managed', detail.runtime], ['native', detail.native], ['resource', detail.resources]]) {
      if (!jsonObject(collection)) continue;
      for (const [path, metadata] of Object.entries(collection)) {
        const normalized = path.replaceAll('\\', '/');
        if (!safeRelative(normalized) || normalized.endsWith('/_._')) continue;
        const rid = kind === 'runtimeTarget' && typeof metadata?.rid === 'string' ? metadata.rid.toLowerCase() : undefined;
        const type = kind === 'runtimeTarget' ? metadata?.assetType : kind;
        const item = { owner, rid, type, path: normalized };
        if (!assets.has(normalized)) assets.set(normalized, []);
        assets.get(normalized).push(item);
        if (rid || kind === 'resource') continue;
        const name = basename(normalized);
        if (!flat.has(name)) flat.set(name, []);
        flat.get(name).push(item);
      }
    }
  }
  return { selected, assets, flat };
}

export async function publishPlan(path, { rid, deps, keep = '', limit = 40 } = {}) {
  integer(limit, 'limit', 1, 1000);
  const report = await inventory(path);
  if (!['directory', 'zip'].includes(report.format)) throw new Error('Publish plan expects a directory or ZIP-based package');
  if (deps === undefined && report.format === 'directory') {
    const manifests = report.rows.filter(row => !row.name.includes('/') && row.name.endsWith('.deps.json'));
    if (manifests.length === 1) deps = join(report.path, manifests[0].name);
  }
  const manifest = await dotnetAssets(deps);
  const target = (rid ?? manifest?.selected.split('/')[1])?.toLowerCase();
  const keepList = keep.split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  const validRid = value => /^[a-z0-9][a-z0-9.-]{0,63}$/.test(value);
  if (!target || !validRid(target) || keepList.some(value => !validRid(value))) throw new Error('Supply a target RID such as win-x64 and optional comma-separated fallback RIDs');
  const kept = new Set([target, ...keepList]);
  const runtimes = new Map();
  const owners = new Map();
  const outOfTarget = [];
  let attributedBytes = 0;
  let unknownRuntimeBytes = 0;
  let candidateBytes = 0;
  let candidateNonSymbolBytes = 0;
  let protectedBytes = 0;
  for (const row of report.rows) {
    const bucket = runtimePath.exec(row.name)?.[1]?.toLowerCase();
    if (bucket) addGroup(runtimes, bucket, row.bytes);
    if (!safeRelative(row.name)) continue;
    const exact = manifest?.assets.get(row.name);
    const declared = exact ?? (dirname(row.name) === '.' ? manifest?.flat.get(row.name) : undefined);
    if (declared?.length === 1) {
      addGroup(owners, declared[0].owner, row.bytes);
      attributedBytes += row.bytes;
    }
    if (!bucket || !incompatible(bucket, target, kept)) continue;
    if (legalPath.test(row.name)) { protectedBytes += row.bytes; continue; }
    const record = exact?.length === 1 ? exact[0] : null;
    // Only account for explicitly owned assets whose manifest RID agrees with the installed path.
    if (record?.rid !== bucket || !['native', 'runtime'].includes(record.type)) { unknownRuntimeBytes += row.bytes; continue; }
    const symbols = /\.(?:pdb|debug|dwarf|dwo)$/i.test(row.name);
    candidateBytes += row.bytes;
    if (!symbols) candidateNonSymbolBytes += row.bytes;
    outOfTarget.push({ ...row, owner: record.owner, rid: bucket, symbols });
  }
  return { schemaVersion: 1, kind: 'publish-plan', path: report.path, format: report.format, target, keptRids: [...kept],
    manifestTarget: manifest?.selected ?? null, attributedBytes, bytes: report.bytes, candidateBytes, candidateNonSymbolBytes,
    projectedBytes: report.bytes - candidateBytes, candidateFileCount: outOfTarget.length, unknownRuntimeBytes, protectedBytes,
    completeInventory: !report.skippedLinks && !report.skippedSpecial,
    runtimeGroups: [...runtimes.values()].sort(byBytes).slice(0, limit), owners: [...owners.values()].sort(byBytes).slice(0, limit),
    candidates: outOfTarget.sort(byBytes).slice(0, limit),
    notes: ['Candidate bytes come from manifest-backed runtime assets incompatible with the selected target. Rebuild or stage a matching target and validate it before release.',
      'The projection leaves other files in place. Archive results use compressed entry bytes and retain existing container overhead.'] };
}

function portablePath(path) { return String(path).replaceAll('\\', '/'); }

function packageName(path, fold) { return fold ? path.toLowerCase() : path; }

const architectureCompatible = (metadata, architecture) => !architecture || metadata.architecture === architecture ||
  metadata.dependencySlices?.some(slice => slice.architecture === architecture) ||
  (metadata.architecture === 'arm64x' && ['arm64', 'arm64ec', 'x64'].includes(architecture));

export async function nativeGraph(path, entry, { search = '', architecture, limit = 30 } = {}, signal) {
  integer(limit, 'limit', 1, 1000);
  const report = await inventory(path);
  if (report.format !== 'directory') throw new Error('Native graph expects an unpacked build directory');
  const root = portablePath(entry);
  const dirs = search.split(',').map(part => portablePath(part.trim())).filter(Boolean);
  if (!safeRelative(root) || dirs.some(dir => dir !== '.' && !safeRelative(dir))) throw new Error('Use paths relative to the build directory');
  const byPath = new Map(report.rows.map(row => [row.name, row]));
  if (!byPath.has(root)) throw new Error('Entry is not a regular file in the build inventory');
  const cache = new Map();
  const inspect = async name => {
    if (!cache.has(name)) {
      if (cache.size >= 2048) throw new Error('Native graph reached the 2,048-file inspection limit');
      signal?.throwIfAborted();
      cache.set(name, await inventory(join(report.path, name)));
    }
    return cache.get(name);
  };
  const first = await inspect(root);
  if (!nativeFormats.has(first.format)) throw new Error('Entry must be a PE, ELF, or Mach-O executable or shared library');
  if (first.dependencySlices && !architecture) throw new Error('Choose an architecture for a universal Mach-O entry');
  const activeArch = architecture ?? first.architecture;
  if (!architectureCompatible(first, activeArch)) throw new Error('Requested architecture is not present in the entry');
  const folded = first.format === 'pe';
  const lookup = new Map();
  for (const row of report.rows) {
    const key = packageName(row.name, folded);
    if (!lookup.has(key)) lookup.set(key, []);
    lookup.get(key).push(row.name);
  }
  const pending = [root];
  const seen = new Set(pending);
  const nodes = [];
  const unresolved = new Map();
  const edgeCounts = {};
  let edgeCount = 0;
  let coveragePartial = Boolean(report.skippedLinks || report.skippedSpecial);
  while (pending.length) {
    const current = pending.pop();
    const metadata = await inspect(current);
    if (['partial', 'unavailable'].includes(metadata.dependencyCoverage)) coveragePartial = true;
    const imports = metadata.dependencySlices?.find(slice => slice.architecture === activeArch)?.dependencies ?? metadata.dependencies ?? [];
    const edgeSamples = [];
    for (const dependency of imports) {
      if (++edgeCount > 25_000) throw new Error('Native graph reached the 25,000-import limit');
      const paths = [];
      const leaf = portablePath(dependency);
      if (leaf.startsWith('@loader_path/')) paths.push(normalize(`${dirname(current)}/${leaf.slice(13)}`));
      else if (leaf.startsWith('@executable_path/')) paths.push(normalize(`${dirname(root)}/${leaf.slice(17)}`));
      else if (leaf.startsWith('@rpath/')) for (const dir of dirs) paths.push(normalize(`${dir}/${leaf.slice(7)}`));
      else if (!leaf.includes('/')) {
        for (const dir of new Set([dirname(current), dirname(root), ...dirs])) paths.push(normalize(`${dir}/${leaf}`));
      }
      let matched;
      let issue;
      for (const key of paths.filter(safeRelative)) {
        const found = lookup.get(packageName(key, folded));
        if (!found) continue;
        if (found.length > 1) { issue = 'ambiguous-name'; break; }
        const target = await inspect(found[0]);
        if (target.format === first.format && architectureCompatible(target, activeArch)) matched = found[0];
        else issue = 'incompatible-image';
        break;
      }
      const kind = metadata.delayedDependencies?.some(name => name === dependency) ? 'delay' : 'declared';
      const resolution = matched ? 'packaged' : issue ?? (folded && /^(?:api|ext)-ms-win-/i.test(dependency) ? 'os-api-set' : 'unresolved');
      const edge = { name: dependency, kind, resolution, ...(matched && { path: matched }) };
      edgeCounts[resolution] = (edgeCounts[resolution] ?? 0) + 1;
      if (edgeSamples.length < limit) edgeSamples.push(edge);
      if (matched && !seen.has(matched)) { seen.add(matched); pending.push(matched); }
      if (resolution !== 'packaged' && resolution !== 'os-api-set') {
        const key = `${resolution}\0${packageName(dependency, folded)}`;
        const summary = unresolved.get(key) ?? { ...edge, importCount: 0, from: [] };
        summary.importCount++;
        if (summary.from.length < limit) summary.from.push(current);
        unresolved.set(key, summary);
      }
    }
    nodes.push({ name: current, bytes: metadata.bytes, format: metadata.format, platformKind: metadata.platformKind,
      importCount: imports.length, imports: edgeSamples });
  }
  const bytes = nodes.reduce((sum, node) => sum + node.bytes, 0);
  return { schemaVersion: 1, kind: 'native-graph', path: report.path, entry: root, format: first.format, architecture: activeArch,
    packagedFileCount: nodes.length, packagedBytes: bytes, dependencyBytes: bytes - first.bytes, edgeCount, edgeCounts, coveragePartial,
    largest: nodes.sort(byBytes).slice(0, limit), unresolvedCount: unresolved.size,
    unresolved: [...unresolved.values()].sort((a, b) => b.importCount - a.importCount || a.name.localeCompare(b.name, 'en')).slice(0, limit),
    notes: ['Resolved paths are compatible packaged candidates in the entry directory or supplied search directories. OS loader and runtime traces are separate evidence.',
      'The graph uses declared native imports, including delay-load entries. It cannot account for CLR interop, plugin discovery, or runtime-computed library paths.'] };
}
