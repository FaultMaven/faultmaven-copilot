/**
 * Splits a message the USER wrote into prose and code, changing nothing else.
 *
 * Not markdown, on purpose. Users paste logs, YAML and shell sessions, and
 * markdown rewrites those: `# cat /etc/hosts` becomes a heading, `__init__`
 * bold "init", `C:\*tmp` loses its backslash, and indentation collapses. The
 * reply's `cleanResponseText` must not run on this text either: it reads
 * `[ERROR]` as a redaction token and drops the index from `arr[1]`.
 *
 * ONE RULE: backticks are read as code marks only when they form a complete
 * pair. Anything else, an unclosed fence included, is text the user typed and
 * stays as typed, so a stray mark can never turn the rest of a message into
 * code. Tildes are never marks: in a paste they are an underline or a separator.
 *
 * - A FENCE is a run of three or more backticks not paired on its own line, and
 *   the next such run at least as long. Chat users open it at the end of a
 *   sentence, start the paste right after it, and close it on the paste's last
 *   line, so either mark may share its line with text; `opens` and `closes` say
 *   when. Text after the opening marks is the language if it is one word, else
 *   the first line of the code.
 * - INLINE CODE is a run of N backticks and the next run of exactly N on the
 *   SAME line. For a single backtick, which logs and shells also use for other
 *   things, `isInlineCode` rejects GNU quoting and escape characters.
 */

export type UserTextPart =
  | { code: false; text: string }
  /** `mark` is the backticks on each side, so a renderer can keep them. */
  | { code: true; text: string; mark: string };

export type UserTextBlock =
  | { kind: 'prose'; parts: UserTextPart[] }
  | { kind: 'code'; info: string; text: string };

interface Run {
  start: number;
  length: number;
  /** The index of the next run of the same length on the line. */
  next: number | undefined;
}

interface FenceMark {
  length: number;
  before: string;
  after: string;
}

const LANGUAGE = /^[A-Za-z][\w+#.-]*$/;
const isBlank = (text: string) => text.trim() === '';

function backtickRuns(line: string): Run[] {
  const runs: Run[] = [...line.matchAll(/`+/g)].map((m) => ({
    start: m.index,
    length: m[0].length,
    next: undefined,
  }));
  // Right to left, so a line of nothing but backticks stays linear.
  const nearest = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    runs[i].next = nearest.get(runs[i].length);
    nearest.set(runs[i].length, i);
  }
  return runs;
}

function isInlineCode(line: string, open: Run, close: Run): boolean {
  if (open.length > 1) return true;
  const text = line.slice(open.start + 1, close.start);
  // `a' and `b': a space inside either mark.
  if (text.trim() !== text) return false;
  // a`r`nb: marks inside a word are escapes, or the start of the next quoted name.
  if (/\w/.test(line[open.start - 1] ?? '') || /\w/.test(line[close.start + 1] ?? '')) return false;
  // `foo'/`.text': the apostrophe closes the first quote. `a['k']` and `don't` do not.
  const apostrophes = text.split("'").length - 1;
  return !(apostrophes % 2 === 1 && /^[^']*'(?!\w)/.test(text));
}

/** The runs of three or more on a line that are not paired within it. */
function fenceMarks(line: string): FenceMark[] {
  if (!line.includes('```')) return [];
  const runs = backtickRuns(line);
  const marks: FenceMark[] = [];
  for (let i = 0; i < runs.length; i++) {
    const { start, length, next } = runs[i];
    if (next !== undefined && isInlineCode(line, runs[i], runs[next])) {
      i = next;
    } else if (length >= 3) {
      marks.push({ length, before: line.slice(0, start), after: line.slice(start + length) });
    }
  }
  return marks;
}

/** "log: ```", "log: ```ERROR x" and "``` bash" open; "use ``` to quote" does not. */
const opens = ({ before, after }: FenceMark) => isBlank(before) || isBlank(after) || !/^\s/.test(after);

/** "```", "at foo```" and "at foo``` why?" close; "```js" and "use ``` to quote" do not. */
const closes = ({ before, after }: FenceMark) =>
  isBlank(after) || (/^\s/.test(after) && (isBlank(before) || !/\s$/.test(before)));

function pushText(parts: UserTextPart[], text: string): void {
  if (!text) return;
  const last = parts[parts.length - 1];
  if (last && !last.code) last.text += text;
  else parts.push({ code: false, text });
}

function proseParts(lines: string[]): UserTextPart[] {
  const parts: UserTextPart[] = [];
  lines.forEach((line, n) => {
    if (n > 0) pushText(parts, '\n');
    const runs = backtickRuns(line);
    let from = 0;
    for (let i = 0; i < runs.length; i++) {
      const { start, length, next } = runs[i];
      if (next === undefined || !isInlineCode(line, runs[i], runs[next])) continue;
      pushText(parts, line.slice(from, start));
      parts.push({
        code: true,
        text: line.slice(start + length, runs[next].start),
        mark: line.slice(start, start + length),
      });
      from = runs[next].start + length;
      i = next;
    }
    pushText(parts, line.slice(from));
  });
  return parts;
}

export function splitUserText(text: string): UserTextBlock[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const marks = lines.map(fenceMarks);
  const blocks: UserTextBlock[] = [];
  let prose: string[] = [];
  // Marks this long have no closing marks left below, so nothing longer has.
  let unclosed = Infinity;

  const flushProse = () => {
    if (prose.length > 0) blocks.push({ kind: 'prose', parts: proseParts(prose) });
    prose = [];
  };

  let i = 0;
  while (i < lines.length) {
    const open = marks[i].find(opens);
    let end = i + 1;
    let close: FenceMark | undefined;
    if (open && open.length < unclosed) {
      for (; end < lines.length; end++) {
        close = marks[end].find((mark) => mark.length >= open.length && closes(mark));
        if (close) break;
      }
      if (!close) unclosed = open.length;
    }
    if (!open || !close) {
      prose.push(lines[i]);
      i++;
      continue;
    }

    if (!isBlank(open.before)) prose.push(open.before);
    flushProse();
    const info = open.after.trim();
    const isLanguage = LANGUAGE.test(info);
    const code = lines.slice(i + 1, end);
    if (info && !isLanguage) code.unshift(open.after);
    if (!isBlank(close.before)) code.push(close.before);
    blocks.push({ kind: 'code', info: isLanguage ? info : '', text: code.join('\n') });

    // What follows the closing marks is read again as a line of its own.
    i = end;
    if (isBlank(close.after)) {
      i++;
    } else {
      lines[i] = close.after;
      marks[i] = fenceMarks(close.after);
    }
  }
  flushProse();
  return blocks;
}
