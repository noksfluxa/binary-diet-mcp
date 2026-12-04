import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/binary-diet.mjs', import.meta.url));
const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const modern = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

function exchange(messages) {
  const input = messages.map(message => typeof message === 'string' ? message : JSON.stringify(message)).join('\n') + '\n';
  const result = spawnSync(process.execPath, [cli, 'serve'], { input, encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return new Map(result.stdout.trim().split('\n').map(line => JSON.parse(line)).map(message => [message.id, message]));
}

test('rejects an oversized frame and resumes with the next request', () => {
  const result = exchange(['x'.repeat(1024 * 1024 + 5), rpc(1, 'ping')]);
  assert.equal(result.get(null).error.code, -32600);
  assert.deepEqual(result.get(1).result, {});
});

test('negotiates the legacy handshake and returns structured measurements', () => {
  const result = exchange([
    rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    rpc(undefined, 'notifications/initialized'), rpc(2, 'tools/list'),
    rpc(3, 'tools/call', { name: 'weigh_artifact', arguments: { path: cli, limit: 2 } }),
    rpc(4, 'tools/call', { name: 'sample_memory', arguments: { pid: 'invalid' } }),
  ]);
  assert.equal(result.size, 4);
  assert.equal(result.get(1).result.protocolVersion, '2025-06-18');
  assert.ok(result.get(2).result.tools.some(item => item.name === 'strip_debug_copy' && item.annotations.readOnlyHint === false));
  assert.ok(result.get(3).result.structuredContent.bytes > 0);
  assert.equal(result.get(4).result.isError, true);
});

test('supports stateless discovery and rejects bad requests without ending stdio', () => {
  const result = exchange(['{bad',
    rpc('discover', 'server/discover', { _meta: modern }),
    rpc('list', 'tools/list', { _meta: modern }),
    rpc('call', 'tools/call', { _meta: modern, name: 'weigh_artifact', arguments: { path: cli } }),
    rpc('unknown-version', 'tools/list', { _meta: { ...modern, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } }),
    rpc('unknown-method', 'bogus/run', { _meta: modern }),
  ]);
  assert.equal(result.get(null).error.code, -32700);
  assert.ok(result.get('discover').result.supportedVersions.includes('2026-07-28'));
  assert.equal(result.get('list').result.resultType, 'complete');
  assert.equal(result.get('list').result.tools.length, 12);
  assert.equal(result.get('call').result.structuredContent.format, 'file');
  assert.equal(result.get('unknown-version').error.code, -32022);
  assert.equal(result.get('unknown-method').error.code, -32601);
});
