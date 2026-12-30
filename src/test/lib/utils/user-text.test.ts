import { describe, it, expect } from 'vitest';
import { splitUserText, type UserTextBlock } from '@faultmaven/copilot-ui/lib/utils/user-text';

const F = '```';

/** One prose block, with inline code marked «like this». */
const inline = (text: string): string => {
  const blocks = splitUserText(text);
  expect(blocks).toHaveLength(1);
  const [block] = blocks;
  if (block.kind !== 'prose') throw new Error('expected prose');
  return block.parts.map((p) => (p.code ? `«${p.text}»` : p.text)).join('');
};

const code = (text: string, info = ''): UserTextBlock => ({ kind: 'code', info, text });
const prose = (text: string): UserTextBlock => ({ kind: 'prose', parts: [{ text, code: false }] });

describe('splitUserText — text that is not code is untouched', () => {
  it.each([
    ['a root shell prompt', '# cat /etc/hosts\n127.0.0.1 localhost'],
    ['dunder names and globs', 'error in __init__ at *ptr, C:\\*tmp'],
    ['nested YAML', 'spec:\n  containers:\n    - name: api\n\timage: x'],
    ['repeated blank lines', 'a\n\n\n\nb'],
    ['what the reply cleaner rewrites', '[ERROR] at foo(arr[1]) <PERSON> &amp;'],
    ['markdown other than code', '## h\n- a\n**b**\n---\n| a | b |'],
    ['leading and trailing whitespace', '  a  \n'],
    ['a lone backtick', 'a ` b'],
    ['an empty message', ''],
  ])('%s', (_label, text) => {
    expect(inline(text)).toBe(text);
  });
});

describe('splitUserText — fences', () => {
  it('splits prose from a fenced block', () => {
    expect(splitUserText(`before\n${F}\n$ ls\n  a\n${F}\nafter`)).toEqual([
      prose('before'),
      code('$ ls\n  a'),
      prose('after'),
    ]);
  });

  it('keeps whatever follows the opening marks', () => {
    expect(splitUserText(`${F}bash\nls\n${F}`)).toEqual([code('ls', 'bash')]);
    // Chat habit: the paste starts on the fence line. It must not disappear.
    expect(splitUserText(`${F}ERROR: conn refused\nat foo\n${F}`)).toEqual([
      code('at foo', 'ERROR: conn refused'),
    ]);
  });

  it('runs an unclosed fence to the end', () => {
    expect(splitUserText(`a\n${F}\nb\nc`)).toEqual([prose('a'), code('b\nc')]);
  });

  it('closes only on the same character, at least as long', () => {
    expect(splitUserText(`~~~\n${F}\n~~~`)).toEqual([code(F)]);
    expect(splitUserText(`${F}${'`'}\n${F}\n${F}${'``'}`)).toEqual([code(F)]);
  });

  it('allows three spaces of indent and no more', () => {
    expect(splitUserText(`   ${F}\na\n   ${F}`)).toEqual([code('a')]);
    expect(inline(`    ${F}\na`)).toBe(`    ${F}\na`);
  });

  it('reads CRLF text as LF text', () => {
    expect(splitUserText(`a\r\n${F}\r\nb\r\nc\r\n${F}\r\nd`)).toEqual([prose('a'), code('b\nc'), prose('d')]);
  });

  it('does not read inline code in a fence', () => {
    expect(splitUserText(`${F}\nx=\`date\`\n${F}`)).toEqual([code('x=`date`')]);
  });

  it('reads three backticks around one line as inline code', () => {
    expect(inline(`${F}kubectl get po${F}`)).toBe('«kubectl get po»');
  });
});

describe('splitUserText — inline code', () => {
  it.each([
    ["the reported message", 'under its own `$` line.', 'under its own «$» line.'],
    ['several on a line', 'SELECT `id`, `name`', 'SELECT «id», «name»'],
    ['a command substitution', 'echo "`date`"', 'echo "«date»"'],
    ['a longer run holding a backtick', '``a ` b``', '«a ` b»'],
    ['a stray mark before a pair', 'a ` b `c`', 'a ` b «c»'],
    ['adjacent spans', '`a` `b`', '«a» «b»'],
  ])('reads %s', (_label, text, expected) => {
    expect(inline(text)).toBe(expected);
  });

  it.each([
    ['across a newline', 'stray ` here\nlog line\nanother ` there'],
    ['touching marks on two lines', '`a\nb`'],
    ['GNU quoting', "cannot move `a' to `b'"],
    ['runs of different lengths', '`a``'],
  ])('leaves %s alone', (_label, text) => {
    expect(inline(text)).toBe(text);
  });
});

it('stays linear on hostile input at the message limit', () => {
  const inputs = [
    '`'.repeat(200_000),
    '` '.repeat(100_000),
    `${F}\n`.repeat(50_000),
    Array.from({ length: 600 }, (_, i) => '`'.repeat(i + 1)).join(' '),
  ];
  const started = performance.now();
  inputs.forEach(splitUserText);
  expect(performance.now() - started).toBeLessThan(2_000);
});
