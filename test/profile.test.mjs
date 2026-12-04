import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkBudget, metafile, profile } from '../lib/profile.mjs';

const cli = fileURLToPath(new URL('../bin/binary-diet.mjs', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'binary diet profile '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('profiles files, verifies exact duplicates, and measures compressed web delivery', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'Legal'));
  const first = Buffer.alloc(5000, 'x');
  await writeFile(join(root, 'app.js'), first);
  await writeFile(join(root, 'vendor.js'), first);
  await writeFile(join(root, 'symbols.pdb'), Buffer.alloc(5000, 'y'));
  await writeFile(join(root, 'Legal', 'source.zip'), 'license materials');
  const result = await profile(root, { duplicates: true, web: true, limit: 1 });
  assert.equal(result.fileCount, 4);
  assert.deepEqual(result.categories.map(row => row.name), ['code', 'symbols', 'legal']);
  assert.equal(result.categories.find(row => row.name === 'symbols').bytes, 5000);
  assert.equal(result.duplicates.hashedFiles, 3);
  assert.equal(result.duplicates.duplicateBytes, 5000);
  assert.deepEqual(result.duplicates.groups[0].paths, ['app.js', 'vendor.js']);
  assert.equal(result.web.bytes, 10_000);
  assert.equal(result.web.measuredFiles, 2);
  assert.ok(result.web.brotliBytes < result.web.bytes && result.web.gzipBytes < result.web.bytes);
});

test('budgets use complete totals and exit nonzero when a category exceeds its cap', async t => {
  const root = await fixture(t);
  const dist = join(root, 'dist');
  await mkdir(dist);
  const policy = join(root, 'budget.json');
  await writeFile(join(dist, 'app.js'), 'const value = 42;');
  await writeFile(join(dist, 'app.js.map'), '{}');
  await writeFile(policy, JSON.stringify({ version: 1, maxTotalBytes: 30, maxCategoryBytes: { symbols: 0 }, maxBrotliBytes: 100 }));
  const report = await checkBudget(dist, policy);
  assert.deepEqual(report.checks.map(check => [check.name, check.passed]), [['total', true], ['brotli', true], ['symbols', false]]);
  const run = spawnSync(process.execPath, [cli, 'budget', dist, policy, '--json'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 3, run.stderr);
  assert.equal(JSON.parse(run.stdout).passed, false);
  await writeFile(policy, JSON.stringify({ version: 1, maxCategoryBytes: { symblos: 0 } }));
  await assert.rejects(checkBudget(dist, policy), /Unknown budget category/);
});

test('ranks emitted esbuild contributions by workspace and npm package', async t => {
  const root = await fixture(t);
  const file = join(root, 'meta.json');
  const dep = 'node_modules/.pnpm/lodash@4/node_modules/lodash/index.js';
  await writeFile(file, JSON.stringify({ outputs: {
    'dist/main.js': { bytes: 100, inputs: { [dep]: { bytesInOutput: 50 }, 'src/main.ts': { bytesInOutput: 30 } } },
    'dist/lazy.js': { bytes: 96, inputs: { [dep]: { bytesInOutput: 20 }, 'node_modules/@scope/lib/mod.js': { bytesInOutput: 60 } } },
    'dist/main.js.map': { bytes: 20, inputs: {} },
  } }));
  const report = await metafile(file);
  assert.equal(report.unattributedBytes, 56);
  assert.deepEqual(report.packages.map(({ name, bytes }) => [name, bytes]), [['lodash', 70], ['@scope/lib', 60], ['(workspace)', 30]]);
  assert.equal((await metafile(file, { output: 'dist/lazy.js' })).bytes, 96);
  await assert.rejects(metafile(file, { output: 'missing.js' }), /missing/);
});
