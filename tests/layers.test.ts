import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The layers only depend downwards (routes → controllers → services → repositories). A lower layer importing an
 * upper one creates import cycles that only show up at start-up in some entry points (e.g. the seed script), so
 * this checks the rule statically for every file.
 */
const SRC = join(__dirname, '..', 'src');
const RANK: Record<string, number> = { routes: 5, controllers: 4, services: 3, repositories: 2 };
// Folders that hold shared building blocks: they may not import any of the layers above.
const FOUNDATION = ['dtos', 'models', 'rules', 'utils', 'config', 'errors', 'security', 'database', 'integrations'];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}
const folderOf = (file: string) => relative(SRC, file).split(sep)[0]!;
const importsOf = (file: string) => [...readFileSync(file, 'utf8').matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)].map((m) => join(file, '..', m[1]!));

describe('layering', () => {
  const violations: string[] = [];
  for (const file of files(SRC)) {
    const from = folderOf(file);
    for (const target of importsOf(file)) {
      const to = folderOf(target);
      if (to === from) continue;
      const upward = RANK[from] !== undefined && RANK[to] !== undefined && RANK[to]! > RANK[from]!;
      const foundationReachingUp = FOUNDATION.includes(from) && RANK[to] !== undefined && !(from === 'security' && to === 'repositories') && !(from === 'database');
      if (upward || foundationReachingUp) violations.push(`${relative(SRC, file)} imports ${relative(SRC, target)}`);
    }
  }

  it('no layer imports a layer above it', () => {
    expect(violations).toEqual([]);
  });

  it('only repositories (and start-up / scripts / seeds) use the Prisma client', () => {
    const allowed = ['repositories', 'database', 'scripts'];
    const offenders = files(SRC)
      .filter((f) => !allowed.includes(folderOf(f)) && !f.endsWith(`${sep}server.ts`))
      .filter((f) => importsOf(f).some((t) => t.replace(/\.js$/, '').endsWith(join('database', 'prisma'))))
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});
