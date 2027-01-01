/**
 * `@faultmaven/copilot-ui/archive` is the door the Dashboard reaches the
 * sentences of an archived case and the rule "due" through (faultmaven#3576):
 * re-exports of `lib/cases/archive` alone, which imports nothing, and shipped.
 * As `deleting-entry.test.ts`, checked on the transpiled module. The sentences
 * are the owner's; dates are the viewer's own, so built in local time.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import * as door from '@faultmaven/copilot-ui/archive';
import * as lib from '@faultmaven/copilot-ui/lib/cases/archive';

const PKG = join(process.cwd(), 'packages/copilot-ui');
const statements = (path: string) => {
  const { outputText } = ts.transpileModule(readFileSync(join(PKG, path), 'utf8'), {
    compilerOptions: { verbatimModuleSyntax: true, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
  });
  return [...ts.createSourceFile('m.js', outputText, ts.ScriptTarget.ESNext, true).statements];
};
const from = (s: ts.Statement) =>
  (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) && s.moduleSpecifier
    ? (s.moduleSpecifier as ts.StringLiteral).text : null;

describe('the archive door', () => {
  it("carries exactly lib/cases/archive's names, by identity", () => {
    expect(Object.keys(door).sort()).toEqual([
      'CASE_ARCHIVED_TEXT', 'CASE_ARCHIVE_IN_PROGRESS_TEXT', 'OPEN_RECORD_LABEL',
      'archivingNotice', 'caseArchivedNotice', 'isArchivingDue',
    ]);
    expect({ ...door }).toEqual({ ...lib });
  });

  it('is one re-export of a module that imports nothing, and is shipped', () => {
    expect(statements('archive.ts').map(from)).toEqual(['./lib/cases/archive']);
    expect(statements('lib/cases/archive.ts').length).toBeGreaterThan(0);
    expect(statements('lib/cases/archive.ts').map(from).filter(Boolean)).toEqual([]);
    expect(JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')).files).toContain('archive.ts');
  });
});

describe('what it says', () => {
  const now = new Date(2026, 11, 31, 12).getTime();
  const AFTER = 'After that you can read it, but you cannot ask more questions about it.';

  it('names the day the viewer lives in, late at night too', () => {
    expect(door.caseArchivedNotice(new Date(2026, 11, 31, 23, 59).toISOString()))
      .toBe('This case was archived on December 31, 2026 and is read-only.');
    expect(door.caseArchivedNotice(new Date(2027, 0, 1, 0, 1).toISOString()))
      .toBe('This case was archived on January 1, 2027 and is read-only.');
  });

  it('is due from the very time on, not a moment before', () => {
    expect(door.isArchivingDue(new Date(now + 1).toISOString(), now)).toBe(false);
    expect(door.isArchivingDue(new Date(now).toISOString(), now)).toBe(true);
  });

  it('a date ahead: the day, and for the driver what a question does; due: soon, for both the same', () => {
    const ahead = new Date(2027, 0, 9, 1).toISOString();
    const said = `This case will be archived on January 9, 2027. ${AFTER}`;
    expect(door.archivingNotice(ahead, false, now)).toBe(said);
    expect(door.archivingNotice(ahead, true, now))
      .toBe(`${said} A question asked before then keeps it open for another 90 days.`);
    const due = new Date(now).toISOString();
    expect(door.archivingNotice(due, true, now)).toBe(`This case will be archived soon. ${AFTER}`);
    expect(door.archivingNotice(due, false, now)).toBe(door.archivingNotice(due, true, now));
  });

  it.each([null, undefined])('no date (%s): nothing', (none) => {
    expect(door.archivingNotice(none, true, now)).toBeNull();
  });
});
