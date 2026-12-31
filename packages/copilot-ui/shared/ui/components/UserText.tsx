import React, { memo, useMemo } from 'react';
import { splitUserText, type UserTextBlock } from '../../../lib/utils/user-text';

interface UserTextProps {
  text: string;
  /** Type size and colour, which are the surface's to choose. */
  className?: string;
}

/** Backticks nobody sees, still in the text: a copied command is the one typed. */
const Mark: React.FC<{ mark: string }> = ({ mark }) => <span className="text-[0px]">{mark}</span>;

/** The blank lines after a line of text; the newline ending that line stays with it. */
const BLANK_LINES = /(\n(?:[^\S\n]*\n)+)/;

/**
 * Prose as typed, each blank line set at the height of the reply's paragraph
 * margin (`mb-2`) and not at a full line. The newlines stay in the text, so a
 * copied message has the blank lines the user typed.
 */
const Prose: React.FC<{ text: string }> = ({ text }) => (
  <>
    {text.split(BLANK_LINES).map((piece, i) =>
      i % 2 === 1 ? (
        <React.Fragment key={i}>
          {'\n'}
          <span className="block leading-[8px]">{piece.slice(1)}</span>
        </React.Fragment>
      ) : (
        piece
      ),
    )}
  </>
);

const Block: React.FC<{ block: UserTextBlock; afterCode: boolean }> = ({ block, afterCode }) => {
  if (block.kind === 'code') {
    return (
      <div className="my-2 first:mt-0 last:mb-0 rounded-md border border-fm-codeblock-border bg-fm-codeblock text-fm-codeblock-text">
        {block.info && (
          <div className="px-3 pt-2 font-fm-mono text-micro text-fm-text-tertiary break-words">{block.info}</div>
        )}
        <pre className="m-0 overflow-x-auto whitespace-pre p-3 text-code">{block.text}</pre>
      </div>
    );
  }
  // A blank line beside a fence is the block's margin already. The browser drops
  // the one before it; the one after it is dropped here.
  if (block.parts.every((part) => !part.code && part.text.trim() === '')) return null;
  return (
    <p className="m-0 whitespace-pre-wrap break-words">
      {block.parts.map((part, i) =>
        part.code ? (
          <code
            key={i}
            className="rounded border border-fm-code-border bg-fm-code-bg px-1 font-fm-mono text-[0.9em] text-fm-code"
          >
            <Mark mark={part.mark} />
            {part.text}
            <Mark mark={part.mark} />
          </code>
        ) : (
          <Prose key={i} text={i === 0 && afterCode ? part.text.replace(/^\n/, '') : part.text} />
        ),
      )}
    </p>
  );
};

/**
 * A message the user wrote: as typed, with complete fenced blocks and inline
 * code set as code. Why it is not markdown is in `lib/utils/user-text.ts`.
 *
 * Memoized because the transcript re-renders every row and a message can be
 * 200,000 characters.
 */
export const UserText: React.FC<UserTextProps> = memo(({ text, className = '' }) => {
  const blocks = useMemo(() => splitUserText(text), [text]);
  return (
    <div className={className}>
      {blocks.map((block, i) => (
        <Block key={i} block={block} afterCode={blocks[i - 1]?.kind === 'code'} />
      ))}
    </div>
  );
});

UserText.displayName = 'UserText';
