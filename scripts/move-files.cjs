#!/usr/bin/env node
/**
 * Refactoring helper: move TypeScript files and rewrite every relative import that points at them.
 *
 *   node scripts/move-files.cjs src/lib/prisma.ts=src/core/database/prisma.ts [more old=new ...]
 *
 * Imports are written with the ".js" extension (NodeNext ESM). Files are moved with `git mv` so history follows.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = process.cwd();
const moves = new Map(
  process.argv.slice(2).map((arg) => {
    const [from, to] = arg.split('=');
    return [path.resolve(root, from), path.resolve(root, to)];
  }),
);
if (!moves.size) {
  console.error('usage: move-files.cjs old=new ...');
  process.exit(1);
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts|cts)$/.test(e.name)) out.push(p);
  }
  return out;
}

const files = ['src', 'tests'].filter((d) => fs.existsSync(path.join(root, d))).flatMap((d) => walk(path.join(root, d)));
const newLocation = (file) => moves.get(file) ?? file;
const toTs = (spec, fromDir) => {
  const abs = path.resolve(fromDir, spec);
  return abs.endsWith('.js') ? abs.slice(0, -3) + '.ts' : abs;
};
const rel = (fromFile, toFile) => {
  let r = path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');
  if (!r.startsWith('.')) r = `./${r}`;
  return r.replace(/\.ts$/, '.js');
};

const IMPORT = /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|vi\.mock\(\s*)(['"])(\.{1,2}\/[^'"]+)\2/g;
let changed = 0;
for (const file of files) {
  const src = fs.readFileSync(file, 'utf8');
  const dir = path.dirname(file);
  const out = src.replace(IMPORT, (m, lead, q, spec) => {
    const target = toTs(spec, dir);
    const movedTarget = moves.get(target);
    const movedSelf = moves.has(file);
    if (!movedTarget && !movedSelf) return m;
    if (!fs.existsSync(target) && !movedTarget) return m;
    return `${lead}${q}${rel(newLocation(file), movedTarget ?? target)}${q}`;
  });
  if (out !== src) {
    fs.writeFileSync(file, out);
    changed++;
  }
}
for (const [from, to] of moves) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  execFileSync('git', ['mv', from, to]);
}
console.log(`moved ${moves.size} file(s), rewrote imports in ${changed} file(s)`);
