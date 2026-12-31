/**
 * The `activeCase` fields the surfaces under `ContentArea` and `ChatWindow`
 * read (the chat, the case header and its details, and the resolution card),
 * plus `closure_reason`, which none reads today and is kept for parity with
 * the record. Both memos compare every one, so a merge that changes a single
 * field (the reconcile's list fallback keeps the `outcome` reference) still
 * re-renders. A surface that starts reading another field adds it here.
 */
import type { UserCase } from '../../types/case';

export const RENDERED_CASE_FIELDS = [
  'case_id', 'state', 'outcome', 'closure_reason', 'closed_at', 'resolved_at',
  'created_at', 'priority', 'description', 'title', 'driver_id', 'archive', 'archives_at',
] as const satisfies readonly (keyof UserCase)[];

export function sameRenderedCase(a: UserCase | null | undefined, b: UserCase | null | undefined): boolean {
  return RENDERED_CASE_FIELDS.every((field) => a?.[field] === b?.[field]);
}
