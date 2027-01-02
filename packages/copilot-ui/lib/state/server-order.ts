import type { OptimisticConversationItem } from '../optimistic';
import { isCommittedMessage } from '../utils/memory-manager';

/**
 * The one order of a conversation's rows, with the `fresh` ones put in (faultmaven#3689):
 *
 *  1. rows with a `position`, ascending;
 *  2. committed rows without one: the user's own answered turns, not read back yet. What is newer than
 *     they are comes in an answer that holds their copies too;
 *  3. what is on its way: the optimistic rows at the end.
 *
 * Any other row the server never took (a failed question and its answer) stays behind the committed row before it.
 */
export function inServerOrder(
  rows: readonly OptimisticConversationItem[],
  fresh: readonly OptimisticConversationItem[] = []
): OptimisticConversationItem[] {
  let settled = rows.length;
  while (settled > 0 && rows[settled - 1].optimistic) settled--;

  // Each committed row with the rows that stay behind it; the first group has none of its own.
  const groups: OptimisticConversationItem[][] = [[]];
  for (const row of [...rows.slice(0, settled), ...fresh]) {
    if (isCommittedMessage(row)) groups.push([row]);
    else groups[groups.length - 1].push(row);
  }
  const [first, ...rest] = groups;
  const place = ([row]: OptimisticConversationItem[]) => row.position ?? Number.MAX_SAFE_INTEGER;
  rest.sort((a, b) => place(a) - place(b));
  return [...first, ...rest.flat(), ...rows.slice(settled)];
}
