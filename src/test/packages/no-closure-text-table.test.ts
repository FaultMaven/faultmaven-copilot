/**
 * Pin 1 of #2615: no copilot source maps a closure reason to display text.
 *
 * Every closure label is the server's `outcome.closure` field, and `reason` is
 * read only to branch or as the key to its published meaning. #2100 is the
 * incident: a reason-keyed label table came back after #2615's earlier stages
 * moved the copy to the server. So the tree is read for one: a record, `Map`,
 * `switch` or table split across statements whose KEYS are two or more of the
 * published `ClosureReason` values. The values come from the vendored
 * vocabulary, never a list typed here, so a reason the contract adds is covered
 * without an edit. The generated files are the contract's own and are skipped.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import vocabularies from '@faultmaven/copilot-ui/types/contract-vocabularies.json';

const ROOT = process.cwd();
const REASONS = vocabularies.ClosureReason.map(({ value }) => value);
const SKIPPED = new Set(['node_modules', 'test', 'api.generated.ts']);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED.has(name) || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

/** The published reasons `src` uses as a KEY: `reason:`, `case 'reason':`, `['reason', …]`. */
function reasonKeys(src: string): string[] {
  return REASONS.filter((reason) => {
    const quoted = `['"\`]?${reason}['"\`]?`;
    return new RegExp(`(^|[\\s{,(])${quoted}\\s*:(?!:)`, 'm').test(src)
      || new RegExp(`\\[\\s*['"\`]${reason}['"\`]\\s*,`).test(src);
  });
}

describe('no copilot source maps a closure reason to text (pin 1)', () => {
  const files = [...walk(join(ROOT, 'packages/copilot-ui')), ...walk(join(ROOT, 'src'))];

  // Guards the guard: an empty walk or vocabulary would pass while checking nothing.
  it('reads the source, and keys on the vendored vocabulary', () => {
    expect(REASONS.length).toBeGreaterThanOrEqual(2);
    expect(files.map((f) => relative(ROOT, f))).toContain('packages/copilot-ui/lib/api/services/case-service.ts');
    expect(files.length).toBeGreaterThan(100);
  });

  it.each([
    ['a record', `const T = { ${REASONS[0]}: 'One', '${REASONS[1]}': 'Two' };`],
    ['a Map', `new Map([['${REASONS[0]}', 'One'], ["${REASONS[1]}", 'Two']]);`],
    ['a switch', `switch (r) {\n  case '${REASONS[0]}': return 'One';\n  case '${REASONS[1]}': return 'Two';\n}`],
    ['a split table', `const A = { ${REASONS[0]}: 'One' };\nconst B = { ${REASONS[1]}: { label: 'Two' } };`],
  ])('catches %s (positive control)', (_shape, fixture) => {
    expect(reasonKeys(fixture)).toEqual(REASONS.slice(0, 2));
  });

  it('passes a reason read as a value, to branch or as a lookup key', () => {
    expect(reasonKeys(`if (c.reason === '${REASONS[0]}') x = { reason: '${REASONS[1]}' }; m.get(reason);`)).toEqual([]);
  });

  it('finds no such table in the tree', () => {
    const tables = files
      .map((f) => [relative(ROOT, f), reasonKeys(readFileSync(f, 'utf8'))] as const)
      .filter(([, keys]) => keys.length >= 2)
      .map(([f, keys]) => `${f}: keyed on ${keys.join(', ')}`);
    expect(tables, 'closure labels are the server\'s outcome.closure fields (#2615)').toEqual([]);
  });
});
