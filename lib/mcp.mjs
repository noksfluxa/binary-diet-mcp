import { readFileSync } from 'node:fs';
import { compare, compareMemory, loadReport, memory, memoryMappings, stripDebug, weigh } from './diet.mjs';
import { checkBudget, metafile, profile } from './profile.mjs';
import { nativeGraph, publishPlan } from './release.mjs';
import { linkMap } from './linkmap.mjs';

const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export { version };
const serverInfo = { name, version };
const capabilities = { tools: {} };
const modernVersion = '2026-07-28';
const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const supportedVersions = [modernVersion, ...legacyVersions];
const protocolKey = 'io.modelcontextprotocol/protocolVersion';
const capabilitiesKey = 'io.modelcontextprotocol/clientCapabilities';
const maxFrameBytes = 1024 * 1024;
const pathArg = { type: 'string', minLength: 1 };
const intArg = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const tool = (name, description, properties, required, run, readOnlyHint = true) => ({
  descriptor: { name, description, inputSchema: { type: 'object', additionalProperties: false, properties, required },
    annotations: { readOnlyHint, destructiveHint: false, idempotentHint: readOnlyHint && name !== 'sample_memory', openWorldHint: false } },
  run,
});
const comparable = async (operation, before, after, limit) => operation(...await Promise.all([loadReport(before), loadReport(after)]), limit);
const tools = [
  tool('weigh_artifact', 'Measure local build bytes and attribute them to executable sections, ZIP entries, or files. Use absolute paths. Save structuredContent as JSON to compare later.',
    { path: pathArg, limit: intArg(1, 1000) }, ['path'], a => weigh(a.path, a.limit)),
  tool('profile_release', 'Attribute build-folder or ZIP package bytes to directories and categories such as symbols, binaries, and legal assets. For folders, optionally find exact duplicates or measure web compression.',
    { path: pathArg, limit: intArg(1, 1000), depth: intArg(1, 8), duplicates: { type: 'boolean' }, web: { type: 'boolean' }, minDuplicateBytes: intArg(1, 1024 ** 3) },
    ['path'], (a, signal) => profile(a.path, a, signal)),
  tool('check_size_budget', 'Evaluate a version 1 JSON budget against a release, including total, category, duplicate, or compressed web bytes.',
    { path: pathArg, budget: pathArg }, ['path', 'budget'], (a, signal) => checkBudget(a.path, a.budget, signal)),
  tool('attribute_esbuild', 'Rank original modules and npm packages by emitted bytes from an existing esbuild metafile. Optionally focus on one exact output key.',
    { path: pathArg, output: pathArg, limit: intArg(1, 1000) }, ['path'], a => metafile(a.path, a)),
  tool('plan_target_publish', 'Use a .NET dependency manifest and release inventory to rank package owners and estimate manifest-backed runtime assets outside an explicit target RID.',
    { path: pathArg, rid: pathArg, deps: pathArg, keep: pathArg, limit: intArg(1, 1000) }, ['path'], a => publishPlan(a.path, a)),
  tool('trace_native_imports', 'Trace a local PE, ELF, or Mach-O entry through compatible native imports in an unpacked release. Report packaged closure and unresolved edges.',
    { path: pathArg, entry: pathArg, search: pathArg, architecture: pathArg, limit: intArg(1, 1000) }, ['path', 'entry'], (a, signal) => nativeGraph(a.path, a.entry, a, signal)),
  tool('attribute_link_map', 'Rank object files and symbols by linker layout bytes from LLVM LLD ELF and Apple-style link maps.',
    { path: pathArg, limit: intArg(1, 1000) }, ['path'], a => linkMap(a.path, a)),
  tool('compare_artifacts', 'Compare two live artifact paths (use different output directories), or compare snapshots via compare_reports.',
    { before: pathArg, after: pathArg, limit: intArg(1, 1000) }, ['before', 'after'], async a => {
      const reports = await Promise.all([weigh(a.before, 1000), weigh(a.after, 1000)]);
      return compare(...reports, a.limit);
    }),
  tool('compare_reports', 'Compare two saved JSON size or RSS measurements. Select memory for RSS reports.',
    { before: pathArg, after: pathArg, memory: { type: 'boolean' }, limit: intArg(1, 1000) },
    ['before', 'after'], a => comparable(a.memory ? compareMemory : compare, a.before, a.after, a.limit)),
  tool('sample_memory', 'Sample resident memory for an already running local PID. Measure the same workload on both builds. Child processes and GPU memory are excluded.',
    { pid: intArg(1, 2 ** 31 - 1), samples: intArg(1, 30), intervalMs: intArg(100, 5000) },
    ['pid'], (a, signal) => memory(a.pid, a.samples, a.intervalMs, signal)),
  tool('memory_mappings', 'On Linux, rank a running process’s library, executable, heap, and anonymous mappings by RSS and show their proportional set sizes.',
    { pid: intArg(1, 2 ** 31 - 1), limit: intArg(1, 1000) }, ['pid'], (a, signal) => memoryMappings(a.pid, a.limit, signal)),
  tool('strip_debug_copy', 'Remove debug data from a local Wasm or unsigned native artifact, write an explicitly named new file, and report the savings. Test the output before shipping.',
    { input: pathArg, output: pathArg }, ['input', 'output'], (a, signal) => stripDebug(a.input, a.output, signal), false),
];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function* frames(input) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const pending = Buffer.allocUnsafe(maxFrameBytes);
  let size = 0;
  let oversized = false;
  const read = () => {
    if (oversized) return { error: 'Message exceeds 1 MiB', code: -32600 };
    try { return { line: decoder.decode(pending.subarray(0, size)) }; }
    catch { return { error: 'Invalid UTF-8', code: -32700 }; }
  };
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      if (!oversized) {
        if (size + end - start > maxFrameBytes) oversized = true;
        else { bytes.copy(pending, size, start, end); size += end - start; }
      }
      if (newline < 0) break;
      yield read();
      size = 0;
      oversized = false;
      start = end + 1;
    }
  }
  if (size || oversized) yield read();
}

function validateArguments(schema, args) {
  if (!isObject(args)) throw new Error('Tool arguments must be an object');
  for (const key of schema.required) if (!Object.hasOwn(args, key)) throw new Error(`Missing argument ${key}`);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error(`Unknown argument ${key}`);
    const rule = schema.properties[key];
    if (rule.type === 'string' && (typeof value !== 'string' || !value.trim() || value.includes('\0'))) {
      throw new Error(`${key} must be a non-empty path`);
    }
    if (rule.type === 'integer' && (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum)) {
      throw new Error(`${key} must be an integer from ${rule.minimum} to ${rule.maximum}`);
    }
    if (rule.type === 'boolean' && typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
  }
}

export async function serve(input = process.stdin, output = process.stdout) {
  const active = new Map();
  const tasks = new Set();
  let initialized = false;
  const send = (id, body) => output.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
  const fail = (id, code, message, data) => send(id, { error: { code, message, data } });

  async function handle(line) {
    if (!line.trim()) return;
    let request;
    try { request = JSON.parse(line); } catch { return fail(null, -32700, 'Parse error'); }
    const id = request?.id;
    const validId = typeof id === 'string' || Number.isInteger(id);
    if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        (id !== undefined && !validId)) return fail(validId ? id : null, -32600, 'Invalid Request');
    const { method, params } = request;
    if (id === undefined) {
      if (method === 'notifications/cancelled') active.get(params?.requestId)?.abort();
      return;
    }
    if (params !== undefined && !isObject(params)) return fail(id, -32602, 'Invalid params');
    if (method === 'initialize') {
      if (initialized || typeof params?.protocolVersion !== 'string') return fail(id, -32602, 'Invalid initialize request');
      const protocolVersion = legacyVersions.includes(params.protocolVersion) ? params.protocolVersion : legacyVersions[0];
      initialized = true;
      return send(id, { result: { protocolVersion, serverInfo, capabilities } });
    }
    const requested = params?._meta?.[protocolKey];
    const modern = requested === modernVersion;
    if (requested !== undefined && !modern) return fail(id, -32022, 'Unsupported protocol version', { supported: supportedVersions, requested });
    if (modern && !isObject(params._meta[capabilitiesKey])) return fail(id, -32602, 'Missing client capabilities in _meta');
    if (!modern && !initialized && method !== 'ping') return fail(id, -32602, 'Supply modern request metadata or initialize a legacy session');
    const reply = result => send(id, { result: modern
      ? { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo }, ...result } : result });
    if (method === 'ping') return reply({});
    if (method === 'server/discover' && modern) return reply({ supportedVersions, capabilities, ttlMs: 0, cacheScope: 'private' });
    if (method === 'tools/list') return reply({ tools: tools.map(item => item.descriptor), ...(modern && { ttlMs: 0, cacheScope: 'private' }) });
    if (method !== 'tools/call') return fail(id, -32601, 'Method not found');
    const item = tools.find(({ descriptor }) => descriptor.name === params?.name);
    if (!item) return fail(id, -32602, 'Unknown tool');
    if (active.has(id) || active.size >= 8) return fail(id, -32600, 'Duplicate request ID or too many active tool calls');
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const args = params.arguments === undefined ? {} : params.arguments;
      validateArguments(item.descriptor.inputSchema, args);
      const result = await item.run(args, controller.signal);
      if (!controller.signal.aborted) reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
    } catch (error) {
      if (!controller.signal.aborted) reply({ content: [{ type: 'text', text: error.message }], isError: true });
    } finally {
      active.delete(id);
    }
  }

  for await (const frame of frames(input)) {
    if (frame.error) { fail(null, frame.code, frame.error); continue; }
    const task = handle(frame.line).catch(error => { process.stderr.write(`${error.message}\n`); });
    tasks.add(task);
    void task.then(() => tasks.delete(task));
  }
  await Promise.all(tasks);
}
