/**
 * src/ledger must load in workerd: no module outside src/ledger (the rest of this package pulls in pg.Pool, pino,
 * the AWS SDK and fs) and no Node built-in. This scans every import and export-from line of its source files.
 */
import { readdirSync, readFileSync } from 'fs';
import { builtinModules } from 'module';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const LEDGER_DIR = join(__dirname, '..');
const sourceFiles = readdirSync(LEDGER_DIR).filter((f) => f.endsWith('.ts'));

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

function violation(spec: string): string | null {
  const bare = spec.replace(/^node:/, '');
  if (spec.startsWith('node:') || builtinModules.includes(bare)) return 'Node built-in';
  if (!spec.startsWith('./')) return 'outside src/ledger';
  if (spec.includes('/../') || spec.endsWith('/..')) return 'outside src/ledger';
  return null;
}

describe('src/ledger boundary', () => {
  it('has the files it is meant to have', () => {
    expect(sourceFiles.sort()).toEqual(
      ['fetch-with-retry.ts', 'index.ts', 'rate-limit.ts', 'types.ts', 'work-items.ts'].sort()
    );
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

  it.each(sourceFiles)('%s imports only from src/ledger, and no Node built-in', (file) => {
    const source = readFileSync(join(LEDGER_DIR, file), 'utf-8');
    const bad = specifiers(source)
      .map((spec) => ({ spec, why: violation(spec) }))
      .filter((v) => v.why !== null);
    expect(bad).toEqual([]);
  });
});
