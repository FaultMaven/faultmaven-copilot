/**
 * `@faultmaven/copilot-ui/user-text` is the door the Dashboard's Transcript tab
 * renders a user's message through. A dropped name breaks a build nothing in
 * THIS repo compiles, and an import added behind it lands in the Dashboard's
 * eager graph (ADR-016 D3), so both are pinned.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as door from '@faultmaven/copilot-ui/user-text';
import { UserText } from '@faultmaven/copilot-ui/shared/ui/components/UserText';

const PKG = join(process.cwd(), 'packages/copilot-ui');
const source = (path: string) => readFileSync(join(PKG, path), 'utf8');
const imports = (path: string) =>
  [...source(path).matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);

describe('the user-text door', () => {
  it('exports UserText by identity, and nothing else', () => {
    expect(Object.keys(door)).toEqual(['UserText']);
    expect(door.UserText).toBe(UserText);
  });

  it('reaches React and the splitter only', () => {
    expect(imports('user-text.ts')).toEqual(['./shared/ui/components/UserText']);
    expect(imports('shared/ui/components/UserText.tsx')).toEqual(['react', '../../../lib/utils/user-text']);
    expect(imports('lib/utils/user-text.ts')).toEqual([]);
  });

  it('is shipped to a git-dependency consumer', () => {
    expect(JSON.parse(source('package.json')).files).toContain('user-text.ts');
  });
});
