import type { OptimisticConversationItem } from '../optimistic';
import { isCommittedMessage } from '../utils/memory-manager';

/**
 * The one order of a conversation's rows, with the `fresh` ones put in (faultmaven#3689):
 *
 *  1. rows with a `position`, ascending;
 *  2. committed rows without one: the user's own answered turns, not read back yet. What is newer than
 *     they are comes in an answer that holds their copies too. So one whose turn was read, and that no copy
 *     could be told to be (`reconcileOptimisticIds`), is not new: it stands in front of the server's answer
 *     to that turn, or of the next turn, and the last answer stays the server's;
 *  3. what is on its way: the optimistic rows at the end.
 *
 * Any other row the server never took (a failed question and its answer) stays behind the committed row before it.
 * With none before it, it stays in front of the whole conversation: a first question that failed before the messages
 * landed looks like the failed first question of a new case.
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
  const placed = rest.map(([row]) => row).filter((row) => row.position !== undefined);
  const inFrontOf = ({ turn_number: turn = Infinity }: OptimisticConversationItem) => Math.min(Number.MAX_SAFE_INTEGER, ...placed
    .filter((row) => (row.turn_number ?? 0) > turn || (row.turn_number === turn && row.response)).map((row) => row.position! - 0.5));
  const places = new Map(rest.map((group) => [group, group[0].position ?? inFrontOf(group[0])]));
  rest.sort((a, b) => places.get(a)! - places.get(b)!);
  return [...first, ...rest.flat(), ...rows.slice(settled)];
}
