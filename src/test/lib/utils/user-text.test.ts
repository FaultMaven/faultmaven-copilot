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

  it('opens at the end of a line of text', () => {
    expect(splitUserText(`Here is the log: ${F}\nERR a\nERR b\n${F}\nWhat does it mean?`)).toEqual([
      prose('Here is the log: '),
      code('ERR a\nERR b'),
      prose('What does it mean?'),
    ]);
  });

  it('closes at the end of the last line of the paste, or before the text that follows it', () => {
    expect(splitUserText(`${F}ERROR: refused\nat foo${F}\nWhy?`)).toEqual([
      code('ERROR: refused\nat foo'),
      prose('Why?'),
    ]);
    expect(splitUserText(`${F}\na\nb${F} and why?`)).toEqual([code('a\nb'), prose(' and why?')]);
  });

  it('reads a word after the opening marks as the language', () => {
    expect(splitUserText(`${F}bash\nls\n${F}`)).toEqual([code('ls', 'bash')]);
    expect(splitUserText(`${F} c++ \nx\n${F}`)).toEqual([code('x', 'c++')]);
  });

  it('keeps any other text after the opening marks as the first line, spacing included', () => {
    expect(splitUserText(`${F}NAME      READY\nweb-1     1/1\n${F}`)).toEqual([
      code('NAME      READY\nweb-1     1/1'),
    ]);
  });

  it('leaves a fence that never closes as typed', () => {
    const text = `a\n${F}\nb\n\nc`;
    expect(inline(text)).toBe(text);
  });

  it('leaves a tilde line as typed', () => {
    const text = 'Release notes\n~~~~~~~~\nfixed X\n~~~~~~~~\nIs this related?';
    expect(inline(text)).toBe(text);
  });

  it('leaves marks that are being talked about as typed', () => {
    const text = `use ${F} to open\nand ${F} to close`;
    expect(inline(text)).toBe(text);
  });

  it('closes only on marks at least as long', () => {
    expect(splitUserText(`${F}${'`'}\n${F}\n${F}${'``'}`)).toEqual([code(F)]);
  });

  it('does not close on the opening line of another fence, or on marks paired in one line', () => {
    expect(splitUserText(`${F}\n${F}js\n${F}x${F}\n${F}`)).toEqual([code(`${F}js\n${F}x${F}`)]);
  });

  it('reads a fence nested in a list', () => {
    expect(splitUserText(`1. run\n    ${F}\n    ls\n    ${F}\n2. done`)).toEqual([
      prose('1. run'),
      code('    ls'),
      prose('2. done'),
    ]);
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
    ['quotes inside the code', "`x=''` `a['k']` `don't`", "«x=''» «a['k']» «don't»"],
    ['code inside brackets and after a dot', '(`a`), db.`t`', '(«a»), db.«t»'],
  ])('reads %s', (_label, text, expected) => {
    expect(inline(text)).toBe(expected);
  });

  it.each([
    ['across a newline', 'stray ` here\nlog line\nanother ` there'],
    ['touching marks on two lines', '`a\nb`'],
    ['GNU quoting', "cannot move `a' to `b'"],
    ['GNU quoting joined by punctuation', "undefined reference to `foo' (`bar') or `.text'/`.data'"],
    ['PowerShell escapes', 'Write-Host "a`r`nb`tc"'],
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
    `${F}js\n`.repeat(30_000),
    Array.from({ length: 600 }, (_, i) => `${'`'.repeat(603 - i)}js`).join('\n'),
    Array.from({ length: 600 }, (_, i) => '`'.repeat(i + 1)).join(' '),
  ];
  const started = performance.now();
  inputs.forEach(splitUserText);
  expect(performance.now() - started).toBeLessThan(2_000);
});
