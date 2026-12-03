// A valid entry that evaluates nothing: 0 for every formula cell of every workbook, in the stated format and worth
// no points. The formula subset is generator/subject/SPEC.md in the kit.
// Local run: mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node starter/main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const lines = readFileSync(join(I, id, 'workbook.txt'), 'utf8').split('\n');
  const formulas = lines.filter((l) => l.includes('\t=')).map((l) => l.slice(0, l.indexOf('\t')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'values.txt'), formulas.map((ref) => `${ref}\t0\n`).join(''));
}
