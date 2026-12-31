/**
 * What the user wrote or attached for an archived case that no turn carried: what
 * the composer holds and what the failed turns did. Text can be copied.
 */
import React from 'react';
import type { TurnRequest } from '../../../lib/api';
import type { OptimisticConversationItem, PendingOperation } from '../../../lib/optimistic';
import type { UnsentTurn } from '../../../lib/state/unsent-attachments';

export interface UnsentItem {
  /** What it is, in words: a file by its name, a page by its address. */
  what: string;
  text?: string;
}

export const unsentPage = (url: string, text: string): UnsentItem => ({ what: `Page ${url}`, text });
export const unsentPaste = (text: string): UnsentItem => ({ what: 'Pasted text', text });
export const unsentFile = (name: string): UnsentItem => ({ what: `File ${name}` });
export const unsentMessage = (text: string): UnsentItem => ({ what: 'Message', text });

/** What the failed turns carried. A question still shown in its bubble is not repeated. */
export function unsentOf(operations: PendingOperation[], rows: OptimisticConversationItem[]): UnsentItem[] {
  return operations.flatMap(({ optimisticData }) => {
    const { query, unsent, request } = optimisticData as { query?: string; unsent?: UnsentTurn; request?: TurnRequest };
    const items: UnsentItem[] = [];
    if (query && unsent?.hasQuery !== false && !rows.some((row) => row.question === query)) items.push(unsentMessage(query));
    if (request?.pastedContent) {
      items.push(request.sourceUrl ? unsentPage(request.sourceUrl, request.pastedContent) : unsentPaste(request.pastedContent));
    }
    items.push(...(request?.files ?? []).map((file) => unsentFile(file.name)));
    // No answer came back for this turn, so the server may have taken it.
    return unsent?.ambiguous ? items.map((item) => ({ ...item, what: `${item.what} (it may have been sent)` })) : items;
  });
}

export const UnsentList: React.FC<{ items: UnsentItem[] }> = ({ items }) =>
  items.length === 0 ? null : (
    <section aria-label="Not sent" className="flex-shrink-0 max-h-60 overflow-y-auto px-4 pb-3 bg-fm-surface text-xs text-fm-text-tertiary space-y-2">
      <p>Not sent{items.some((item) => item.text) ? '. You can copy the text:' : ':'}</p>
      {items.map((item, index) => item.text ? (
        <label key={index} className="block break-all">
          {item.what}
          <textarea readOnly value={item.text} rows={3} className="mt-1 w-full bg-fm-surface-alt border border-fm-border rounded px-2 py-1 text-fm-text-primary" />
        </label>
      ) : <p key={index} className="break-all">{item.what}</p>)}
    </section>
  );
