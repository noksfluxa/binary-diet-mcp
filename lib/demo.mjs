import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripDebug, weigh } from './diet.mjs';

export async function demo() {
  const root = await mkdtemp(join(tmpdir(), 'binary-diet-demo-'));
  try {
    const input = join(root, 'answer.wasm');
    const output = join(root, 'answer.release.wasm');
    const wasm = Buffer.from('0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b', 'hex');
    const debug = Buffer.concat([Buffer.from([0, 0x8c, 0x80, 0x10, 11]), Buffer.from('.debug_info'), Buffer.alloc(256 * 1024)]);
    await writeFile(input, Buffer.concat([wasm, debug]));
    const before = await weigh(input);
    const measured = await stripDebug(input, output);
    const { instance } = await WebAssembly.instantiate(await readFile(output));
    const answer = instance.exports.answer();
    if (answer !== 42) throw new Error('Demo smoke test failed');
    const { output: _output, ...delta } = measured;
    return { largestSection: before.rows[0], ...delta, answer };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
