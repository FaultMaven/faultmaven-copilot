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
 * TEXT is a value that starts with a string or template literal (so a
 * concatenation, an escaped quote or a trailing `as const` count), or an object
 * literal with one before its first `}` (a nested object included). A reason
 * counts as a key only where it maps to text:
 * - an object key after `{` or `,`, or opening a line. A key opening a line
 *   whose previous non-blank line ends in `?` is read as a ternary branch;
 * - a `case` label whose branch holds a string before the next label;
 * - a `Map` entry or pair, `[reason, value]` wherever it stands (comments,
 *   newlines and call arguments around it included), whose value is text and
 *   not itself a published reason.
 * So these are not tables: a reason keying a boolean; a ternary branch, with
 * `?` leading its line or ending the line before; a reason array used as a set
 * (`[a, b].includes(r)`, `new Set([a, b])`, `f(x, [a, b].includes(r))`), whose
 * second element is a reason.
 *
 * Scope: `.ts`/`.tsx` under `packages/copilot-ui` and `src`, skipping test
 * files and directories, `node_modules`, dot-directories and the generated
 * `api.generated.ts` (the JSON files are never read). It does not cover:
 * - a table built by `map.set(reason, …)` calls, or with computed keys
 *   (`[REASON]: …`);
 * - a value that does not start with a literal (an identifier, a call), or an
 *   object whose only text follows a nested `}`;
 * - a comment between a key and its value;
 * - an if-chain or ternary returning text;
 * - a line-start key placed right after a line ending in `?`;
 * - a file outside those two trees.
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

/** TEXT at the start of a value: a string or template literal, or an object with one before its first `}`. */
const TEXT = '\\s*([\'"`]|\\{[^}]*[\'"`])';

/** A Map entry's value: TEXT, and not itself a published reason (a reason set's second element). */
const ENTRY_VALUE = `(?!\\s*['"\`](${REASONS.join('|')})['"\`])${TEXT}`;

/** The published reasons `src` maps to text: see the rules above. */
function reasonKeys(src: string): string[] {
  return REASONS.filter((reason) => {
    const quoted = `['"\`]?${reason}['"\`]?`;
    return new RegExp(`([{,]|(?<!\\?\\s*)^)\\s*${quoted}\\s*:${TEXT}`, 'm').test(src)
      || new RegExp(`\\bcase\\s+${quoted}\\s*:((?!\\bcase\\b|\\bdefault\\b)[^}])*?['"\`]`).test(src)
      || new RegExp(`\\[\\s*['"\`]${reason}['"\`]\\s*,${ENTRY_VALUE}`).test(src);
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
    ['a Map laid out one entry per line', `new Map([\n  ['${REASONS[0]}', 'One'],\n  ['${REASONS[1]}', { label: \`Two\` }],\n]);`],
    ['a Map with a comment between entries', `new Map([\n  // first\n  ['${REASONS[0]}', 'One'],\n  // second\n  ['${REASONS[1]}', 'Two'],\n]);`],
    ['a Map with a trailing comment on each entry', `new Map([\n  ['${REASONS[0]}', 'One'], // first\n  ['${REASONS[1]}', 'Two'], // second\n]);`],
    ['a Map with an inline comment before each entry', `new Map([/* a */ ['${REASONS[0]}', 'One'], /* b */ ['${REASONS[1]}', 'Two']]);`],
    ['a Map whose entries end `as const`', `new Map([\n  ['${REASONS[0]}', 'One'] as const,\n  ['${REASONS[1]}', 'Two'] as const,\n]);`],
    ['a Map with nested-object values', `new Map([\n  ['${REASONS[0]}', { label: 'One', s: { x: 'y' } }],\n  ['${REASONS[1]}', { label: 'Two', s: { x: 'y' } }],\n]);`],
    ['a Map with concatenated values', `new Map([['${REASONS[0]}', 'On' + 'e'], ['${REASONS[1]}', 'Tw' + 'o']]);`],
    ['a Map with an escaped quote in its values', `new Map([['${REASONS[0]}', 'It\\'s one'], ['${REASONS[1]}', "Say \\"two\\""]]);`],
    ['pairs passed as call arguments', `register(['${REASONS[0]}', 'One']);\nregister(['${REASONS[1]}', 'Two']);`],
    ['a switch', `switch (r) {\n  case '${REASONS[0]}': return 'One';\n  case '${REASONS[1]}': return 'Two';\n}`],
    ['a split table', `const A = { ${REASONS[0]}: 'One' };\nconst B = { ${REASONS[1]}: { label: 'Two' } };`],
  ])('catches %s (positive control)', (_shape, fixture) => {
    expect(reasonKeys(fixture)).toEqual(REASONS.slice(0, 2));
  });

  it.each([
    ['a reason read as a value', `if (c.reason === '${REASONS[0]}') x = { reason: '${REASONS[1]}' }; m.get(reason);`],
    ['a ternary', `const t = r === x ? '${REASONS[0]}' : '${REASONS[1]}';\nconst u = a\n  ? '${REASONS[0]}'\n  : 'Other';`],
    ['a ternary with `?` at line end', `const t = r === x ?\n  '${REASONS[0]}' :\n\n  '${REASONS[1]}';\nconst u = r === y ?\n  '${REASONS[1]}' :\n  'Other';`],
    ['reason arrays used as sets', `if (['${REASONS[0]}', '${REASONS[1]}'].includes(r)) x = 1;\nconst S = new Set([\n  '${REASONS[0]}',\n  '${REASONS[1]}',\n]);\nconst P = [['${REASONS[0]}', '${REASONS[1]}']];`],
    ['a reason-array set passed as a later argument', `f(x, ['${REASONS[0]}', '${REASONS[1]}'].includes(r));\ng(y, ['${REASONS[1]}', '${REASONS[0]}']);`],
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
