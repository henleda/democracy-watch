/**
 * src/ledger must load in workerd: no module outside src/ledger (the rest of this package pulls in pg.Pool, pino,
 * the AWS SDK and fs) and no Node built-in. This scans every import and export-from line of its source files, in
 * every subfolder too (except __tests__, which runs under Node).
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { builtinModules } from 'module';
import { tmpdir } from 'os';
import { join, posix } from 'path';
import { describe, expect, it } from 'vitest';

const LEDGER_DIR = join(__dirname, '..');

/** Every .ts file under `root`, as a posix path relative to it, descending into every folder but __tests__. */
function listSources(root: string, rel = ''): string[] {
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((entry) => {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : listSources(root, path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  });
}

const sourceFiles = listSources(LEDGER_DIR);

/** Every module specifier in the file: static import/export-from, side-effect import, import(), require(). */
function specifiers(source: string): string[] {
  const patterns = [
    // Spans lines for multi-line import lists, but stops at a paren, '=', ';' or a quote so it can't run from
    // `export function f(` into a string further down.
    /^\s*(?:import|export)\b[^'"`;()=]*?\bfrom\s*['"]([^'"]+)['"]/gm,
    /^\s*import\s*['"]([^'"]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  return patterns.flatMap((re) => [...source.matchAll(re)].map((m) => m[1]));
}

/** Why `spec`, imported by a file in `fromDir` (relative to src/ledger), breaks the boundary; null if it doesn't. */
function violation(spec: string, fromDir = '.'): string | null {
  const bare = spec.replace(/^node:/, '');
  if (spec.startsWith('node:') || builtinModules.includes(bare)) return 'Node built-in';
  if (!spec.startsWith('./') && !spec.startsWith('../')) return 'outside src/ledger';
  const resolved = posix.normalize(posix.join(fromDir, spec));
  if (resolved === '..' || resolved.startsWith('../')) return 'outside src/ledger';
  return null;
}

describe('src/ledger boundary', () => {
  it('has the files it is meant to have', () => {
    expect(sourceFiles.sort()).toEqual(
      ['fetch-with-retry.ts', 'index.ts', 'rate-limit.ts', 'types.ts', 'work-items.ts'].sort()
    );
  });

  it('the file walk descends into subfolders and skips __tests__', () => {
    const root = mkdtempSync(join(tmpdir(), 'ledger-walk-'));
    try {
      for (const file of ['a.ts', 'notes.md', 'sub/b.ts', 'sub/deeper/c.ts', '__tests__/t.test.ts', 'sub/__tests__/u.ts']) {
        mkdirSync(join(root, file, '..'), { recursive: true });
        writeFileSync(join(root, file), '');
      }
      expect(listSources(root).sort()).toEqual(['a.ts', 'sub/b.ts', 'sub/deeper/c.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the scanner catches what it must reject', () => {
    const sample = [
      "import { query } from '../utils/database';",
      "import { readFileSync } from 'fs';",
      "import { createHash } from 'node:crypto';",
      "export * from '../index';",
      "import pino from 'pino';",
      "import './.././escape';",
      "const pg = require('pg');",
      "export function f(a: string) {\n  return `taken from '${a}'`;\n}",
      "import { ok } from './types';",
    ].join('\n');
    expect(specifiers(sample).map((s) => [s, violation(s)])).toEqual([
      ['../utils/database', 'outside src/ledger'],
      ['fs', 'Node built-in'],
      ['node:crypto', 'Node built-in'],
      ['../index', 'outside src/ledger'],
      ['pino', 'outside src/ledger'],
      ['./types', null],
      ['./.././escape', 'outside src/ledger'],
      ['pg', 'outside src/ledger'],
    ]);
  });

  it('resolves a subfolder file\'s relative imports against its own folder', () => {
    expect(violation('../types', 'sub')).toBeNull();
    expect(violation('./sibling', 'sub/deeper')).toBeNull();
    expect(violation('../../utils/database', 'sub')).toBe('outside src/ledger');
    expect(violation('../..', 'sub')).toBe('outside src/ledger');
    expect(violation('crypto', 'sub')).toBe('Node built-in');
  });

  it.each(sourceFiles)('%s imports only from src/ledger, and no Node built-in', (file) => {
    const source = readFileSync(join(LEDGER_DIR, file), 'utf-8');
    const bad = specifiers(source)
      .map((spec) => ({ spec, why: violation(spec, posix.dirname(file)) }))
      .filter((v) => v.why !== null);
    expect(bad).toEqual([]);
  });
});
