/**
 * The panel's state as it is stored: ONE value, which names its account.
 *
 * Two browser processes do not see each other's localStorage writes in order, so the
 * record of the owner (`owned-storage.ts`) cannot vouch for what stands beside it: a late
 * save of one account can land after another's claim. So a reader takes only a value that
 * names its own account. The record decides only who may write, and when to remove.
 */
import type { HostStore, StoredValue } from '../../shared/host';
import type { OptimisticConversationItem } from '../optimistic';
import { ownedStorage } from '../owned-storage';

export const STORED_STATE_KEY = 'faultmaven_panel_state';
/** What older builds stored it under, naming nobody. Never read, only removed. */
export const FORMER_STATE_KEYS = ['conversations', 'conversationCacheVersion', 'conversationTitles', 'titleSources', 'pinnedCases', 'idMappings'];
/** The open case, which a reload opens again: `{ owner, caseId }`. */
export const CURRENT_CASE_KEY = 'faultmaven_current_case';

export interface PanelState {
  conversations: Record<string, OptimisticConversationItem[]>;
  conversationTitles: Record<string, string>;
  titleSources: Record<string, 'user' | 'backend' | 'system'>;
  pinnedCases: string[];
  idMappings: { optimisticToReal: Record<string, string>; realToOptimistic: Record<string, string> };
}

/**
 * Schema version of the stored `conversations`.
 *
 * The delta fetch (`fetchConversationDelta`) reads from the last row held, so a
 * row that an older build left out before it is never asked for again. Builds
 * before v2 filtered `role: "system"` rows out at the mapper: the fix for #209
 * would reach new notices only, and miss the case that already has a stuck
 * runbook conversion, which is the one the user is waiting on.
 *
 * v3 (#213) discards caches written before the delta merge reconciled
 * locally-minted ids. Two reasons, and the first is not merely cosmetic:
 *
 *  - A cache that ALREADY holds a duplicated turn cannot repair itself. The
 *    reconciliation skips an incoming row whose id is already present, so the
 *    backend rows can never claim the `opt_` ones.
 *  - Rows written by an older build carry a `highestTurn + 1` PREDICTION as
 *    their turn number. The matcher trusts turn numbers, so a wrong prediction
 *    could match a different backend turn in the same slot and adopt its content
 *    — replacing what the user actually said. Discarding is the only way to be
 *    sure every turn number in the cache came from the backend.
 *
 * v4 (#251) discards caches written before rows carried `investigation_turn`.
 * The delta fetch only re-reads the TAIL, so a row already in the cache never
 * gains a field a later build started reading — and this one is a LABEL. A
 * mixed cache renders one conversation numbered two ways: the old rows print
 * the message clock, the new ones print the investigation turn, and on any case
 * with an aside those disagree. Two numbering schemes in one transcript is
 * worse than one that is consistently wrong, which is the complaint #251 is
 * about. Nothing here is broken by the old rows — they fall back to the clock
 * quite happily — so this bump buys consistency rather than correctness, and
 * that is the whole of its justification.
 *
 * A version mismatch discards the stored conversations as they are read
 * (`ownState`), so each case reopens at offset 0 and re-reads the whole
 * list — notices included, in backend order, with backend message_ids. No message
 * is lost: committed ones all live on the backend (transient ones are never
 * persisted), and titles, pins and id-mappings are untouched. What `/messages`
 * does not carry is: the suggestions of the user's own answers, each of them, and
 * the chips of the user's own files. So bump it only for what reading the conversation again cannot repair. Re-merging into a
 * cache written by an older build was the alternative and is worse: a recovered
 * mid-list row would append at the END, out of order.
 *
 * v5 discards caches written before history rows carried `sources` (API
 * contract 11.2.0, #300): the KB context a turn's prompt carried, on the row
 * where it arrived. Same reason as v4 — a cached row is never re-read, so
 * without the bump a conversation loaded before this build never shows its
 * runbooks, while the same case on a fresh device does.
 *
 * `position` (faultmaven#3689) needed no bump: with no row that has one, the whole
 * conversation is read and gives each its own, and lost messages come back with it.
 *
 * Bump this whenever a change alters WHICH backend rows reach the store, what
 * the store may assume about the rows it already holds, or which fields a row
 * read from the backend carries: the delta fetch goes back for none of them.
 */
export const CONVERSATION_CACHE_VERSION = 5;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `stored` if it is `userId`'s and has the shape; without its conversations if another schema's. */
function ownState(stored: StoredValue, userId: string): PanelState | null {
  if (!isRecord(stored) || stored.owner !== userId) return null;
  const { conversations, conversationCacheVersion, conversationTitles, titleSources, pinnedCases, idMappings } = stored;
  if (![conversations, conversationTitles, titleSources, idMappings].every(isRecord) || !Array.isArray(pinnedCases)) return null;
  const { optimisticToReal, realToOptimistic } = idMappings as PanelState['idMappings'];
  if (!isRecord(optimisticToReal) || !isRecord(realToOptimistic)) return null;
  return {
    conversations: conversationCacheVersion === CONVERSATION_CACHE_VERSION ? conversations : {},
    conversationTitles, titleSources, pinnedCases, idMappings: { optimisticToReal, realToOptimistic },
  } as PanelState;
}

const named = (userId: string, state: PanelState) =>
  ({ owner: userId, conversationCacheVersion: CONVERSATION_CACHE_VERSION, ...state });

/** What is stored for `userId`; `null` when there is nothing, another account's, or no such shape. */
export async function readStoredState(userId: string, store: Pick<HostStore, 'get'>): Promise<PanelState | null> {
  return ownState((await store.get([STORED_STATE_KEY]))[STORED_STATE_KEY], userId);
}

/** The cases deleted here (`forget-case.ts`), by every id this page had for them. They never come back, for any account: an answer that lands later is not saved. */
export const deletedCases = new Set<string>();

/** `held`, by case id, without `ids`: the same object when it has none of them. */
export const leaveOut = <T>(held: Record<string, T>, ids: ReadonlySet<string>): Record<string, T> =>
  Object.keys(held).some((id) => ids.has(id)) ? Object.fromEntries(Object.entries(held).filter(([id]) => !ids.has(id))) : held;

/** `state` without the cases in `ids`, which gains the optimistic ids that `state` maps to them. */
export function withoutCases(state: PanelState, ids: Set<string>): PanelState {
  const { optimisticToReal, realToOptimistic } = state.idMappings;
  for (const [optimistic, real] of Object.entries(optimisticToReal)) if (ids.has(real)) ids.add(optimistic);
  return {
    conversations: leaveOut(state.conversations, ids),
    conversationTitles: leaveOut(state.conversationTitles, ids),
    titleSources: leaveOut(state.titleSources, ids),
    pinnedCases: state.pinnedCases.filter((id) => !ids.has(id)),
    idMappings: { optimisticToReal: leaveOut(optimisticToReal, ids), realToOptimistic: leaveOut(realToOptimistic, ids) },
  };
}

/** Replace the whole of it, without the cases deleted here: the panel's ordinary save. */
export function saveStoredState(userId: string, state: PanelState): Promise<void> {
  return ownedStorage.set({ [STORED_STATE_KEY]: named(userId, withoutCases(state, deletedCases)) }, userId);
}

/** What a change is given where nothing is stored for the account: given back, nothing is written. */
export const NOTHING_STORED: PanelState = { conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: [], idMappings: { optimisticToReal: {}, realToOptimistic: {} } };
/** Change what is stored for `userId`, the one way to do so in part: read, changed and written in one turn of the lock. */
export function changeStoredState(userId: string, change: (held: PanelState) => PanelState): Promise<void> {
  return ownedStorage.change(STORED_STATE_KEY, (stored) => {
    const next = change(ownState(stored, userId) ?? NOTHING_STORED);
    return next === NOTHING_STORED ? stored : named(userId, next);
  }, userId);
}

/** The case `userId` had open. A bare id, as older builds stored it, names nobody and is ignored. */
export async function readCurrentCase(userId: string, store: Pick<HostStore, 'get'>): Promise<string | null> {
  const stored = (await store.get([CURRENT_CASE_KEY]))[CURRENT_CASE_KEY];
  return isRecord(stored) && stored.owner === userId && typeof stored.caseId === 'string' ? stored.caseId : null;
}
