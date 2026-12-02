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
 * without an edit.
 *
 * A reason counts as a key only where it maps to TEXT:
 * - an object key (after `{`, `,` or at a line start, never after `?`) whose
 *   value is a string or template literal, or an object holding one;
 * - a `case` label whose branch holds one before the next label;
 * - a `[reason, …]` entry (a `Map`'s) whose value is one.
 * A reason keying a boolean, or a ternary branch, is not a table.
 *
 * Scope: `.ts`/`.tsx` under `packages/copilot-ui` and `src`, skipping test
 * files and directories, `node_modules`, dot-directories and the generated
 * `api.generated.ts` (the JSON files are never read). It does not cover a table
 * built by `map.set(reason, …)` calls or computed keys (`[REASON]: …`), an
 * if-chain or ternary returning text, or a file outside those two trees.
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

/** A string or template literal, or an object holding one, at the start of a value. */
const TEXT = '\\s*([\'"`]|\\{[^}]*[\'"`])';

/** The published reasons `src` maps to text: see the rules above. */
function reasonKeys(src: string): string[] {
  return REASONS.filter((reason) => {
    const quoted = `['"\`]?${reason}['"\`]?`;
    return new RegExp(`(^|[{,])\\s*${quoted}\\s*:${TEXT}`, 'm').test(src)
      || new RegExp(`\\bcase\\s+${quoted}\\s*:((?!\\bcase\\b|\\bdefault\\b)[^}])*?['"\`]`).test(src)
      || new RegExp(`\\[\\s*['"\`]${reason}['"\`]\\s*,${TEXT}`).test(src);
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

  it.each([
    ['a reason read as a value', `if (c.reason === '${REASONS[0]}') x = { reason: '${REASONS[1]}' }; m.get(reason);`],
    ['a ternary', `const t = r === x ? '${REASONS[0]}' : '${REASONS[1]}';\nconst u = a\n  ? '${REASONS[0]}'\n  : 'Other';`],
    ['a reason-keyed boolean object', `const SHOWN = { ${REASONS[0]}: true, '${REASONS[1]}': false };`],
    ['a switch branching to no text', `switch (r) {\n  case '${REASONS[0]}': return true;\n  case '${REASONS[1]}': return false;\n}`],
  ])('passes %s (negative control)', (_shape, fixture) => {
    expect(reasonKeys(fixture)).toEqual([]);
  });

  it('finds no such table in the tree', () => {
    const tables = files
      .map((f) => [relative(ROOT, f), reasonKeys(readFileSync(f, 'utf8'))] as const)
      .filter(([, keys]) => keys.length >= 2)
      .map(([f, keys]) => `${f}: keyed on ${keys.join(', ')}`);
    expect(tables, 'closure labels are the server\'s outcome.closure fields (#2615)').toEqual([]);
  });
});
