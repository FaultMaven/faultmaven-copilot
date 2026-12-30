/**
 * Splits a message the USER wrote into prose and code, changing nothing else.
 *
 * Not markdown, on purpose. Users paste logs, YAML and shell sessions, and
 * markdown rewrites those: `# cat /etc/hosts` becomes a heading, `__init__`
 * bold "init", `C:\*tmp` loses its backslash, and indentation collapses. Only
 * the two marks that say "this is code" are read; every other character is kept
 * as typed. The reply's `cleanResponseText` must not run on this text either:
 * it reads `[ERROR]` as a redaction token and drops the index from `arr[1]`.
 *
 * - A FENCE is a line of three or more backticks or tildes, indented at most
 *   three spaces, closed by a line of the same character at least as long. An
 *   unclosed one runs to the end, as in CommonMark. Whatever follows the opening
 *   marks is kept as `info`: it may be a language, or text that must be shown.
 * - INLINE CODE is a run of N backticks closed by the next run of exactly N on
 *   the SAME line, so two stray backticks cannot swallow the log lines between
 *   them. A single-backtick pair with a space just inside either mark is not
 *   code: that is what GNU quoting (`` `a' and `b' ``) and stray marks look like.
 */

export interface UserTextPart {
  text: string;
  code: boolean;
}

export type UserTextBlock =
  | { kind: 'prose'; parts: UserTextPart[] }
  | { kind: 'code'; info: string; text: string };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function openingFence(line: string): { mark: string; info: string } | null {
  const match = FENCE_OPEN.exec(line);
  if (!match) return null;
  const [, mark, info] = match;
  // ```like this``` on one line is inline code, not a fence.
  if (mark[0] === '`' && info.includes('`')) return null;
  return { mark, info: info.trim() };
}

function closes(line: string, mark: string): boolean {
  const match = FENCE_CLOSE.exec(line);
  return match !== null && match[1][0] === mark[0] && match[1].length >= mark.length;
}

/** Appends to the last part when it is of the same kind, so prose stays one run. */
function push(parts: UserTextPart[], text: string, code: boolean): void {
  if (!text) return;
  const last = parts[parts.length - 1];
  if (last && !last.code && !code) last.text += text;
  else parts.push({ text, code });
}

function splitLine(line: string, parts: UserTextPart[]): void {
  const runs = [...line.matchAll(/`+/g)].map((m) => ({ start: m.index, length: m[0].length }));
  // The next run of the same length, found right to left so a line of nothing
  // but backticks stays linear.
  const next = new Array<number | undefined>(runs.length);
  const nearest = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    next[i] = nearest.get(runs[i].length);
    nearest.set(runs[i].length, i);
  }

  let from = 0;
  let i = 0;
  while (i < runs.length) {
    const { start, length } = runs[i];
    const close = next[i];
    if (close !== undefined) {
      const text = line.slice(start + length, runs[close].start);
      if (length > 1 || text.trim() === text) {
        push(parts, line.slice(from, start), false);
        push(parts, text, true);
        from = runs[close].start + length;
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  push(parts, line.slice(from), false);
}

function proseParts(lines: string[]): UserTextPart[] {
  const parts: UserTextPart[] = [];
  lines.forEach((line, i) => {
    if (i > 0) push(parts, '\n', false);
    splitLine(line, parts);
  });
  return parts;
}

export function splitUserText(text: string): UserTextBlock[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: UserTextBlock[] = [];
  let prose: string[] = [];

  const flushProse = () => {
    if (prose.length > 0) blocks.push({ kind: 'prose', parts: proseParts(prose) });
    prose = [];
  };

  let i = 0;
  while (i < lines.length) {
    const fence = openingFence(lines[i]);
    if (!fence) {
      prose.push(lines[i]);
      i++;
      continue;
    }
    flushProse();
    const start = i + 1;
    let end = start;
    while (end < lines.length && !closes(lines[end], fence.mark)) end++;
    blocks.push({ kind: 'code', info: fence.info, text: lines.slice(start, end).join('\n') });
    i = end + 1;
  }
  flushProse();
  return blocks;
}
