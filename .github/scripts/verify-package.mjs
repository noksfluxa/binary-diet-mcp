import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'Run this check with npm run test:package');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 60_000, windowsHide: true, ...options });
  assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout));
  return result.stdout;
}

const npm = (...args) => run(process.execPath, [npmCli, '--offline', ...args]);
const temp = await mkdtemp(join(tmpdir(), 'binary diet package '));
try {
  const prefix = join(temp, 'installed prefix');
  await mkdir(prefix);
  const [pack] = JSON.parse(npm('pack', '--ignore-scripts', '--json', '--pack-destination', temp));
  assert.ok(pack.files.some(file => file.path === 'NOTICE'), 'Package must include NOTICE');
  npm('install', '--global', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', prefix, join(temp, pack.filename));
  const cli = (command, input) => process.platform === 'win32'
    ? run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', `binary-diet.cmd ${command}`], { cwd: prefix, input })
    : run(join(prefix, 'bin', 'binary-diet'), [command], { cwd: prefix, input });
  assert.equal(cli('--version').trim(), pack.version);
  const artifact = join(temp, 'build file.txt');
  await writeFile(artifact, 'sample');
  for (const protocol of ['2025-11-25', '2026-07-28']) {
    const modern = protocol === '2026-07-28';
    const meta = { 'io.modelcontextprotocol/protocolVersion': protocol, 'io.modelcontextprotocol/clientCapabilities': {} };
    const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
    const hello = modern ? request(1, 'server/discover', { _meta: meta }) :
      request(1, 'initialize', { protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'package-test', version: '1.0.0' } });
    const messages = [hello];
    if (!modern) messages.push({ jsonrpc: '2.0', method: 'notifications/initialized' });
    messages.push(request(2, 'tools/list', modern ? { _meta: meta } : {}));
    messages.push(request(3, 'tools/call', { ...(modern && { _meta: meta }), name: 'weigh_artifact', arguments: { path: artifact } }));
    const replies = cli('serve', `${messages.map(item => JSON.stringify(item)).join('\n')}\n`);
    const byId = new Map(replies.trim().split('\n').map(line => JSON.parse(line)).map(item => [item.id, item.result]));
    assert.ok(byId.get(2)?.tools.some(tool => tool.name === 'weigh_artifact'));
    assert.equal(byId.get(3)?.structuredContent.bytes, 6);
  }
  console.log(`Installed ${pack.filename} offline and exercised both MCP protocol handshakes.`);
} finally { await rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
