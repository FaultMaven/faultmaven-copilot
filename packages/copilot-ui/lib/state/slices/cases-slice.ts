import { StateCreator } from 'zustand';
import {
  DEFAULT_CASE_LIST_LIMIT,
  getCase,
  getCaseConversation,
  getUserCases
} from '../../../lib/api';
import type { UserCase } from '../../../types/case';
import {
  idMappingManager,
  OptimisticConversationItem,
  pendingOpsManager
} from '../../../lib/optimistic';
import { isOptimisticId } from '../../../lib/utils/data-integrity';

import { caseCacheManager } from '../../../lib/cache/case-cache';
import { getEpoch } from '../session-epoch';
import { createLogger } from '../../../lib/utils/logger';
import { isCommittedMessage } from '../../../lib/utils/memory-manager';
import { selectCaseTitle } from '../case-title';
import { messageKind } from '../message-kind';
import { reconcileOptimisticIds } from '../reconcile-message-ids';
import { sourcesToShow } from '../turn-sources';
import type { StoreState } from '../store';
import { ownedStorage } from '../../owned-storage';
import { CaseArchivedError, CaseNotFoundError } from '../../errors/types';
import { ErrorClassifier } from '../../errors/classifier';
import { reloadDrivenCaseList } from '../case-list-reload';
import { endNewChat, endNewChatUnlessItClaimed } from '../lazy-case';
import { nextDeletingReread } from '../../cases/deleting';

/**
 * Whether an open-case id (the pointer, or the open row's id) names the case
 * read back. An open id still optimistic names it when the mapping resolves it
 * there: the turn hooks send under the real id while the pointer may still be
 * the `opt_case_*` one (#384).
 */
function namesCase(openId: string | null | undefined, caseId: string, resolvedCaseId: string): boolean {
  if (openId == null) return false;
  if (openId === caseId || openId === resolvedCaseId) return true;
  if (!isOptimisticId(openId)) return false;
  const real = idMappingManager.getRealId(openId);
  return real === caseId || real === resolvedCaseId;
}

/** The id the server knows a case by. */
export const realCaseId = (caseId: string): string =>
  isOptimisticId(caseId) ? idMappingManager.getRealId(caseId) || caseId : caseId;

/** The title of an open case whose row is not read yet. */
export const CASE_TITLE_PENDING = 'Loading...';

/** Whether the open case is archived: its row says so, or a refusal since the row was last read. */
export const openCaseArchived = (state: CasesSlice): boolean =>
  Boolean(state.activeCase?.archive) ||
  (state.activeCaseId !== null && state.archivedCaseIds[realCaseId(state.activeCaseId)] === true);

const log = createLogger('CasesSlice');

// Case-level fields (state, closure_reason, closed_at) are deliberately NOT
// read off `/messages` rows — the backend Message model never carries them.
// The backend case row is the authoritative source (see refreshActiveCase).

/** What a case read-back found (`readCaseBack`). */
export type CaseReadBack =
  | { kind: 'row'; row: UserCase }
  /** 404: deleted, or no longer readable by this account. Closed if it was open. */
  | { kind: 'gone' }
  /** Nothing learnt: the read failed, the session changed, or there is no backend id yet. */
  | { kind: 'unread' };

export interface CasesSlice {
  activeCaseId: string | null;
  activeCase: UserCase | null;
  conversations: Record<string, OptimisticConversationItem[]>;
  conversationTitles: Record<string, string>;
  titleSources: Record<string, 'user' | 'backend' | 'system'>;
  pinnedCases: Set<string>;
  /**
   * Cases the server refused a write on (403) whose row then named another
   * driver. The driver the client holds can be stale; a refusal is the server's
   * own word that this viewer may not write, so the case renders read-only
   * until a fresh row names the viewer as its driver again (handed back).
   */
  writeDeniedCaseIds: Record<string, true>;
  /**
   * The open case was found gone — its read-back met a 404 (#384) — and has
   * been closed. The panel says so and tells its host, then clears this.
   * `caseId` is the case's real id.
   */
  goneCaseNotice: { caseId: string } | null;
  /**
   * Cases whose last single-case read said a delete of them is running
   * (`deleting: true`, contract 14.15.0, #401), keyed by real id. The open case
   * renders read-only while it is here; `readCaseBack` is the only writer.
   */
  deletingCaseIds: Record<string, true>;
  /** Refused with 409 `CASE_ARCHIVED`, by real id, until the row is read and says for itself. In memory only. */
  archivedCaseIds: Record<string, true>;

  // Actions
  clearGoneCaseNotice: () => void;
  markWriteDenied: (caseId: string) => void;
  setActiveCaseId: (caseId: string | null | undefined) => Promise<void>;
  setActiveCase: (caseObj: UserCase | null | ((prev: UserCase | null) => UserCase | null)) => void;
  setConversations: (updater: Record<string, OptimisticConversationItem[]> | ((prev: Record<string, OptimisticConversationItem[]>) => Record<string, OptimisticConversationItem[]>)) => void;
  setConversationTitles: (updater: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)) => void;
  setTitleSources: (updater: Record<string, 'user' | 'backend' | 'system'> | ((prev: Record<string, 'user' | 'backend' | 'system'>) => Record<string, 'user' | 'backend' | 'system'>)) => void;
  setPinnedCases: (pinned: Set<string>) => void;
  togglePinnedCase: (caseId: string) => void;
  /**
   * The user, or the host for them, starts a new chat. Not for a create that
   * failed: that reopens the SAME chat, which keeps its keys (`abandonLazyCase`).
   */
  startNewChat: () => void;
  handleCaseSelect: (caseId: string) => void;
  /**
   * Read the case's messages past the committed local rows and merge them
   * (reconcile, dedup, turn floor). `handleCaseSelect` is its usual caller;
   * `reloadCommittedTurn` and `readCaseBack` (an undo) are the others.
   *
   * Resolves `true` once the merge has landed, `false` when it did not (the
   * fetch failed, the session changed, the case has no backend id yet, its rows went twice).
   * `replacing` names local rows the fetched rows stand in for: they are
   * dropped in the same write as the merge, and only if it lands. A call with
   * `replacing` never skips a fetch already in flight (which may have started
   * before the rows it needs existed): it runs a fresh one after it. Nor does
   * `undone`, the read after an undo: rows the server never took go last.
   */
  fetchConversationDelta: (
    caseId: string,
    options?: { replacing?: readonly string[]; undone?: boolean }
  ) => Promise<boolean>;
  /**
   * A turn committed but its reply could not be served
   * (`IDEMPOTENCY_REPLAY_UNAVAILABLE`): drop its local rows and read the turn
   * back from the case instead. Resolves as `fetchConversationDelta` does; on
   * `false` the local rows stay. Messages only: `applyUnrepliedTurn` reads the
   * case row.
   */
  reloadCommittedTurn: (caseId: string, rowIds: readonly string[]) => Promise<boolean>;
  /**
   * Read the case row back and apply it: `readCaseBack`'s row, or null when
   * there is none (gone, failed, session changed, no backend id yet).
   */
  refreshActiveCase: (caseId: string) => Promise<UserCase | null>;
  /**
   * Reads the case row (for the case asked about, whichever is open now) and
   * merges it into the open case. Says what it found: the row, `gone`, or
   * `unread` (failed, session changed, no backend id yet). `gone` is a 404
   * (`CaseNotFoundError`: deleted elsewhere, or no longer readable by this
   * account); it also closes the case when it is the open one, raising
   * `goneCaseNotice`, and reloads the sidebar past its cache, whichever case
   * is open (#384).
   */
  readCaseBack: (caseId: string) => Promise<CaseReadBack>;
  /** A 409 `CASE_ARCHIVED`: marks the case and, unless `read: false`, reads its row once, after its opening's read. */
  caseRefusedAsArchived: (caseId: string, options?: { read?: boolean }) => Promise<void>;
  /**
   * Stop re-reading cases being deleted (the panel unmounts). Their flags stay
   * until the next read of the case.
   */
  stopDeletingRereads: () => void;
  reconcileActiveCaseState: () => Promise<void>;
}

export const createCasesSlice: StateCreator<StoreState, [], [], CasesSlice> = (set, get) => {
  // Cases with a delta fetch currently in flight — guards against a double-click /
  // rapid A→B→A firing two fetches for the same case with the same offset (which
  // would append the same rows twice and PERSIST the duplicates). By session epoch
  // too: a request the former session left out answers nobody, so the next session's
  // opening of the same case sends its own.
  const inFlightDeltaFetches = new Map<string, Promise<boolean>>();

  // Re-reads of an open case being deleted, by real id: the pending timer, so
  // one case has one chain however many reads see the flag.
  const deletingRereads = new Map<string, ReturnType<typeof setTimeout>>();

  /** Whether the open case (pointer or row) is this one. */
  const isOpen = (caseId: string, resolvedCaseId: string): boolean => {
    const state = get();
    return (
      namesCase(state.activeCaseId, caseId, resolvedCaseId) ||
      namesCase(state.activeCase?.case_id, caseId, resolvedCaseId)
    );
  };

  /**
   * Read an open case being deleted again on the contract's backoff (2 s
   * doubling to 10 s, none starting past 60 s on the wall clock) until it is
   * gone (`readCaseBack` closes it) or `deleting` clears. Stops when the
   * session changes, another case is opened, or the panel unmounts; past the
   * cap the case stays read-only until the next read (opening it again).
   */
  const watchDeleting = (resolvedCaseId: string, epoch: number): void => {
    if (deletingRereads.has(resolvedCaseId)) return;
    const startedAt = Date.now();
    const stop = () => {
      const timer = deletingRereads.get(resolvedCaseId);
      if (timer !== undefined) clearTimeout(timer);
      deletingRereads.delete(resolvedCaseId);
    };
    const schedule = (previousDelay: number | null) => {
      const delay = nextDeletingReread(previousDelay, Date.now() - startedAt);
      if (delay == null) {
        deletingRereads.delete(resolvedCaseId);
        log.info('Case still reads as being deleted; re-reads stopped', { caseId: resolvedCaseId });
        return;
      }
      deletingRereads.set(resolvedCaseId, setTimeout(() => void reread(delay), delay));
    };
    const reread = async (delay: number) => {
      if (
        epoch !== getEpoch() ||
        !isOpen(resolvedCaseId, resolvedCaseId) ||
        !get().deletingCaseIds[resolvedCaseId]
      ) {
        stop();
        return;
      }
      const read = await get().readCaseBack(resolvedCaseId);
      // Stopped meanwhile (unmount, or another chain took over): do not revive it.
      if (!deletingRereads.has(resolvedCaseId)) return;
      if (epoch !== getEpoch() || read.kind === 'gone' || (read.kind === 'row' && !read.row.deleting)) {
        stop();
        return;
      }
      schedule(delay); // still deleting, or the read failed: keep to the backoff
    };
    schedule(null); // holds the case's slot synchronously: no second chain
  };

  /** What the last opened case started: the read of its row, and the writes of its messages and pointer. */
  let opening: { caseId: string; row: Promise<unknown>; writes: Promise<unknown> } | null = null;

  /**
   * The open case was read as archived: its messages are not kept, but for rows the server never
   * took, and it is not the case opened next. It waits for the last opening's writes. A page that an earlier
   * request brings later is not written onto fewer rows than it was asked from; one asked from the start is written.
   */
  const forgetArchived = async (caseId: string, epoch: number): Promise<void> => {
    if (opening?.caseId === caseId) await opening.writes;
    if (epoch !== getEpoch() || (get().activeCase?.case_id === caseId && !get().activeCase?.archive)) return;
    set((state) => {
      const { [caseId]: held, ...conversations } = state.conversations;
      const unsent = (held ?? []).filter((item) => !isCommittedMessage(item));
      return { conversations: unsent.length > 0 ? { ...conversations, [caseId]: unsent } : conversations };
    });
    if (get().activeCaseId === caseId) await ownedStorage.remove(['faultmaven_current_case']);
  };

  return {
    activeCaseId: null,
    activeCase: null,
    conversations: {},
    conversationTitles: {},
    titleSources: {},
    pinnedCases: new Set(),
    writeDeniedCaseIds: {},
    goneCaseNotice: null,
    deletingCaseIds: {},
    archivedCaseIds: {},

    clearGoneCaseNotice: () => set({ goneCaseNotice: null }),

    markWriteDenied: (caseId) =>
      set((state) =>
        state.writeDeniedCaseIds[caseId]
          ? state
          : { writeDeniedCaseIds: { ...state.writeDeniedCaseIds, [caseId]: true as const } },
      ),

    setActiveCaseId: async (caseId) => {
      const targetId = caseId || null;
      log.debug('Setting active case ID:', targetId);
      set({ activeCaseId: targetId });

      // THE single writer of this key. It was not: three call sites in
      // src/shared/ui set it as well, immediately after calling this, so the
      // same pointer was written twice by two code paths — and only this one
      // handles the clear, which those sites relied on without doing. One owner
      // of the value, one place to look when it is wrong.
      if (targetId) {
        await ownedStorage.set({ faultmaven_current_case: targetId });
      } else {
        await ownedStorage.remove(['faultmaven_current_case']);
      }
    },

    setActiveCase: (caseObj) => {
      if (typeof caseObj === 'function') {
        set((state) => ({ activeCase: caseObj(state.activeCase) }));
      } else {
        set({ activeCase: caseObj });
      }
    },

    setConversations: (updater) => {
      if (typeof updater === 'function') {
        set((state) => ({ conversations: updater(state.conversations) }));
      } else {
        set({ conversations: updater });
      }
    },

    setConversationTitles: (updater) => {
      if (typeof updater === 'function') {
        set((state) => ({ conversationTitles: updater(state.conversationTitles) }));
      } else {
        set({ conversationTitles: updater });
      }
    },

    setTitleSources: (updater) => {
      if (typeof updater === 'function') {
        set((state) => ({ titleSources: updater(state.titleSources) }));
      } else {
        set({ titleSources: updater });
      }
    },

    setPinnedCases: (pinned) => set({ pinnedCases: pinned }),

    togglePinnedCase: (caseId) => {
      set((state) => {
        const next = new Set(state.pinnedCases);
        if (next.has(caseId)) {
          next.delete(caseId);
        } else {
          next.add(caseId);
        }
        return { pinnedCases: next };
      });
    },

    startNewChat: () => {
      endNewChat();
      set({ activeTab: 'copilot', activeCaseId: null, activeCase: null, hasUnsavedNewChat: true });
    },

    handleCaseSelect: (caseId) => {
      // The one place a case is opened. The user may use the very case the new
      // chat's create made, and a later new chat must not be given it.
      endNewChatUnlessItClaimed(caseId);
      const pointerStored = get().setActiveCaseId(caseId);
      set({ hasUnsavedNewChat: false, activeTab: 'copilot' });

      const caseMessages = get().conversations[caseId] || [];
      // Re-selecting the open case keeps what its row already said about who
      // created and who drives it, so a case read as someone else's does not
      // flash a composer until the hydration below lands. A different case has
      // no row yet: unknown, writable, with the server's 403 as backstop.
      const prior = get().activeCase;
      const same = prior?.case_id === caseId ? prior : null;
      set({
        activeCase: {
          case_id: caseId,
          title: selectCaseTitle({ store: get().conversationTitles[caseId] }, CASE_TITLE_PENDING),
          // Placeholder until the list-row hydration below lands. Case-level
          // state is NOT derivable from conversation items — the backend
          // /messages rows never carry it.
          state: 'inquiry',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          owner_id: same?.owner_id ?? '',
          driver_id: same?.driver_id,
          archive: same?.archive,
          // Locally minted, so it names no tenant yet: `refreshActiveCase`
          // below replaces the whole row with the server's, which does.
          enterprise_id: '',
          organization_id: null,
          closure_reason: null,
          closed_at: null,
          message_count: caseMessages.length || 0
        }
      });

      // Hydrate the placeholder from the backend case row — this restores
      // state/closure_reason/closed_at on reopening a terminal case (the
      // ChatWindow /ui sync copies only `state`).
      const row = get().refreshActiveCase(caseId);

      // Both at once: a live case opens in one round trip, an archived one
      // refuses the messages. Known to be archived, they wait for `readCaseBack`.
      const messages = openCaseArchived(get()) ? null : get().fetchConversationDelta(caseId);
      opening = { caseId, row, writes: Promise.allSettled([pointerStored, messages]) };
    },

    fetchConversationDelta: (caseId, options = {}) => {
      const drop = new Set(options.replacing ?? []);
      const resolvedCaseId = isOptimisticId(caseId)
        ? idMappingManager.getRealId(caseId) || caseId
        : caseId;

      if (isOptimisticId(resolvedCaseId)) {
        log.debug('Optimistic case not yet reconciled, using local data', { caseId });
        return Promise.resolve(false);
      }

      const slot = `${getEpoch()} ${caseId}`;
      const inFlight = inFlightDeltaFetches.get(slot);
      if (inFlight) {
        if (drop.size > 0 || options.undone) {
          // The fetch in flight may have been sent before the rows this caller
          // needs were committed, so its answer cannot stand in for them.
          log.debug('Delta fetch in flight for case; chaining a fresh one', { caseId });
          const asked = getEpoch();
          return inFlight.then(() => asked === getEpoch() && get().fetchConversationDelta(caseId, options));
        }
        log.debug('Delta fetch already in flight for case; skipping', { caseId });
        return inFlight;
      }

      // Offset is a LOWER-BOUND fetch hint: over-reading is safe, a page past the rows held is not written. It counts
      // only COMMITTED messages (those that exist on the backend): `!optimistic` is
      // wrong because a failed turn's AI item is non-optimistic but has NO backend
      // row, so it would inflate the offset and skip a real message — use
      // isCommittedMessage (drops optimistic / loading / failed / error).
      //
      // When the local copy is the backend PREFIX (the common case), this offset is
      // exact and we fetch only the tail. When the local copy is a most-recent
      // SUFFIX (after `sanitizeAndCapForPersistence` bounds a very long conversation),
      // the count is smaller than the true tail position, so the fetch OVER-reads:
      // the result is still a superset of the new messages and the merge below
      // (turn-floor + id dedup) drops the re-read head instead of re-growing it, so
      // it's correct — but a capped conversation re-downloads its whole tail on each
      // open. Accepted here because that only bites pathologically long single
      // conversations. A server-side delta fetch would need an INCLUSIVE `from_turn`
      // filter (NOT exclusive `after_turn`: a user msg and its agent reply share a
      // turn_number, so excluding the highest local turn drops a late agent reply)
      // AND would still keep this id-dedup merge to absorb the inclusive overlap.
      const committedHeld = () => (get().conversations[caseId] ?? []).filter(isCommittedMessage).length;
      let offset = committedHeld();

      // Fence the delta-fetch continuation: a logout while the fetch is in flight
      // must not merge the ended session's messages back into a purged store.
      const epoch = getEpoch();

      const ask = (repeated: boolean): Promise<boolean> => getCaseConversation(resolvedCaseId, { offset })
        .then((data): boolean | Promise<boolean> => {
          if (epoch !== getEpoch()) {
            log.info('Session changed during delta fetch — discarding conversation delta', { caseId });
            return false;
          }
          // Every retained row populates exactly one content slot, chosen by
          // `messageKind`: `question`, `response`, or `notice`. No row is
          // dropped for its ROLE.
          //
          // The previous allow-list kept only user/assistant and discarded the
          // rest, because an unmapped row would commit with BOTH `question` and
          // `response` undefined — invisible in ChatWindow, yet holding a
          // message_id that permanently blocks a corrected re-fetch through the
          // id-dedup below. Dropping was also silence, and silence was the
          // defect (#209): the runbook-conversion FAILURE notice travels on
          // `role: "system"` and is the only signal that the conversion failed
          // at all, as well as where the way out is named.
          // `notice` replaces the allow-list — a non-conversational row is now
          // renderable, so an unrecognised role no longer has to be discarded to
          // keep it out of the store.
          //
          // Blank-content rows are skipped: no committed item may be one that
          // renders nothing. Kind decides WHICH slot is populated and cannot
          // make an empty string render, and every content guard in ChatWindow
          // is a truthiness test, so such a row would sit in the conversation
          // as an item the user can never see. `QueryRequest.query` is
          // `min_length=1`, which admits a whitespace-only message, so this is
          // reachable rather than theoretical.
          //
          // Known cost, accepted deliberately — do not "fix" it by adding a
          // compensating counter without reading this: `offset` is a count of
          // local rows used as an INDEX into the backend list, so skipping one
          // leaves that case's offset permanently one short. Later opens
          // re-read the tail, and the id-dedup that would normally absorb an
          // over-read cannot see locally-submitted turns —
          // `useMessageSubmission` mints `opt_msg_*` ids and `TurnResponse`
          // carries no message ids for the client to adopt — so a re-read turn
          // can append as a duplicate. The blast radius is one case, only if it
          // holds a blank row, and it clears on the next
          // CONVERSATION_CACHE_VERSION bump. Since #213 the consequence is
          // milder still: a re-read locally-submitted turn is reconciled to its
          // backend id rather than appended twice, so the skew costs a repeated
          // fetch of the tail but no longer corrupts the conversation.
          //
          // A parallel skipped-row counter was considered
          // and rejected — it double-counts on the capped-conversation
          // over-read, turning a duplicate into a SKIPPED real message, which is
          // the worse direction.
          //
          // `turn_number` is carried on a notice even though it is never shown
          // (see ChatWindow): the turn-floor guard below needs it to place the
          // row against a bounded local suffix. What is suppressed is the CLAIM
          // that the notice belongs to that turn, not the ordering fact.
          const incoming: OptimisticConversationItem[] = (data.messages ?? [])
            .filter((msg) => (msg.content ?? '').trim() !== '')
            .map((msg) => {
              const kind = messageKind(msg.role);
              return {
                id: msg.message_id,
                timestamp: msg.created_at,
                turn_number: msg.turn_number,
                // The label (#251). Carried per row rather than derived here:
                // this client cannot count asides itself — the persisted
                // conversation is capped to a recent SUFFIX
                // (`sanitizeAndCapForPersistence`) and the delta fetch
                // deliberately does not re-append the trimmed head, so a local
                // count would start from the wrong base on exactly the long
                // cases where a turn counter earns its keep.
                investigation_turn: msg.investigation_turn ?? null,
                optimistic: false,
                originalId: msg.message_id,
                question: kind === 'user' ? msg.content : undefined,
                response: kind === 'assistant' ? msg.content : undefined,
                notice: kind === 'notice' ? msg.content : undefined,
                // The KB context that turn's prompt carried, on the row where
                // it arrived (contract 11.2.0) — the rule the live turn used.
                sources: kind === 'assistant' ? sourcesToShow(msg.sources) : undefined
              };
            });
          if (incoming.length > 0 || drop.size > 0 || options.undone || committedHeld() < offset) {
            let appended = 0;
            let reconciledCount = 0;
            let continues = true;
            set((state) => {
              const held = state.conversations[caseId] || [];
              // Rows the offset counted can go under the request (`forgetArchived`, the hydrate of a second mount).
              // Written onto fewer, the page is a tail whose head the turn floor below keeps out for good.
              continues = held.filter(isCommittedMessage).length >= offset;
              if (!continues) return state;
              // The rows the fetched ones stand in for go in this same write.
              const stored = drop.size > 0 ? held.filter((row) => !drop.has(row.id)) : held;
              const dropped = stored.length !== held.length;

              // Give locally-minted turns their backend identity BEFORE dedup
              // (#213). `useMessageSubmission` mints `opt_msg_*` ids and
              // `TurnResponse` carries none to adopt, so without this a re-read
              // of a turn the client submitted matches nothing by id and
              // appends a second copy. Matching on turn AND slot is what keeps
              // a notice — which shares a turn with the exchange it landed
              // during, but never its slot — from being swallowed here.
              const { rows: existing, adopted } = reconcileOptimisticIds(stored, incoming);
              const existingIds = new Set(existing.map((m) => m.id));

              // Turn floor: the lowest turn_number we still hold locally. When a very
              // long conversation has been bounded to a most-recent suffix (see
              // `sanitizeAndCapForPersistence`), the delta fetch over-reads and hands
              // us messages BELOW this floor — the trimmed head. Dropping them here is
              // what keeps a bounded conversation from re-growing on every case open.
              // With no committed local messages yet (0), the floor lets everything
              // through (a cold hydrate). The cap keeps whole turns, so the floor turn
              // is fully present locally and its messages fall out via id dedup — no
              // half-turn is ever re-read out of order.
              const committedTurns = existing
                .filter(isCommittedMessage)
                .map((m) => m.turn_number)
                .filter((t): t is number => typeof t === 'number');
              const minLocalTurn = committedTurns.length ? Math.min(...committedTurns) : 0;

              // Append only messages that are (a) not already present (id dedup, vs
              // offset drift / races), (b) not just adopted onto a local row by
              // the reconciliation above, and (c) not below the retained-turn
              // floor.
              const fresh = incoming.filter(
                (m) =>
                  !existingIds.has(m.id) &&
                  !adopted.has(m.id) &&
                  (typeof m.turn_number !== 'number' || m.turn_number >= minLocalTurn)
              );
              // `existing !== stored` means a row adopted a backend id, which is
              // a state change even when nothing new is appended — returning
              // `state` here would discard it.
              if (fresh.length === 0 && existing === stored && !dropped && !options.undone) return state;
              appended = fresh.length;
              reconciledCount = adopted.size;

              let splitAt = existing.length;
              for (let i = existing.length - 1; i >= 0; i--) {
                if (existing[i].optimistic) {
                  splitAt = i;
                } else {
                  break;
                }
              }
              const committed = options.undone ? existing.filter(isCommittedMessage) : existing.slice(0, splitAt);
              const last = options.undone ? existing.filter((m) => !isCommittedMessage(m)) : existing.slice(splitAt);
              return {
                conversations: {
                  ...state.conversations,
                  [caseId]: [...committed, ...fresh, ...last]
                }
              };
            });
            if (!continues) { offset = committedHeld(); return !repeated && ask(true); }
            // `appended` is the post-dedup count actually merged; the raw
            // fetch size would over-report on the capped-conversation
            // over-read, where everything is dropped by the merge.
            if (appended > 0 || reconciledCount > 0) {
              log.info('Conversation delta applied', {
                caseId,
                added: appended,
                // Rows that adopted a backend id instead of being appended as a
                // duplicate. Logged because it is the only outward sign the
                // reconciliation ran (#213).
                reconciled: reconciledCount,
                offset
              });
            }
          }
          return true;
        });
      const fetched = ask(false)
        .catch((err): boolean => {
          log.error('Failed to fetch conversation delta', { caseId, offset, err });
          if (epoch === getEpoch() && ErrorClassifier.classify(err) instanceof CaseArchivedError) {
            void get().caseRefusedAsArchived(caseId, { read: false });
            // Its opening's row read live, so one of the two is old: the row is read again, once per opening.
            const started = opening?.caseId === caseId ? opening : null;
            void started?.row.then((row) => {
              if (!row || !get().archivedCaseIds[resolvedCaseId] || get().activeCase?.archive) return;
              started.row = get().readCaseBack(caseId).then(() => null);
            });
          }
          return false;
        })
        .finally(() => inFlightDeltaFetches.delete(slot));
      inFlightDeltaFetches.set(slot, fetched);
      return fetched;
    },

    reloadCommittedTurn: (caseId, rowIds) => {
      // The messages only. The case row (state, closure) is read back by the
      // caller, `applyUnrepliedTurn` (`lib/state/turn-case-state.ts`), which
      // also re-reads the sidebar list once, as for any committed turn.
      // The local pair cannot be filled (there is no reply to fill it with)
      // and must not stay beside the backend copy the fetch appends: the turn
      // committed, so the case's own rows are the turn. It is dropped in the
      // merge's own write, so a failed read leaves the user's message where it
      // was. Neither row was committed locally, so the offset does not move.
      return get().fetchConversationDelta(caseId, { replacing: rowIds });
    },

    readCaseBack: async (caseId) => {
      const resolvedCaseId = isOptimisticId(caseId)
        ? idMappingManager.getRealId(caseId) || caseId
        : caseId;
      if (isOptimisticId(resolvedCaseId)) return { kind: 'unread' }; // no backend row yet

      const epoch = getEpoch();
      try {
        // Single-case GET: always fresh, immune to list pagination (a case
        // ranked beyond the first list page would never be found there), and
        // no coupling to the sidebar's list cache.
        const row = await getCase(resolvedCaseId);
        if (!row) return { kind: 'unread' };
        if (epoch !== getEpoch()) {
          log.info('Session changed during case refresh — discarding', { caseId });
          return { kind: 'unread' };
        }

        // A denial means "another account drives this case". A fresh row that
        // names the viewer as its driver (the case was handed back) retires it,
        // whichever case is open now.
        set((state) => {
          const viewerId = state.currentUser?.id;
          const denied = state.writeDeniedCaseIds;
          if (!viewerId || row.driver_id !== viewerId) return {};
          if (!denied[caseId] && !denied[resolvedCaseId]) return {};
          const next = { ...denied };
          delete next[caseId];
          delete next[resolvedCaseId];
          return { writeDeniedCaseIds: next };
        });

        // A delete of the case is running, or no longer is. Only this read can
        // say so (lists carry no flag), so only it writes the flag.
        const deleting = row.deleting === true;
        set((state) => {
          if (deleting === (state.deletingCaseIds[resolvedCaseId] === true)) return {};
          const next = { ...state.deletingCaseIds };
          if (deleting) next[resolvedCaseId] = true;
          else delete next[resolvedCaseId];
          return { deletingCaseIds: next };
        });
        if (deleting && isOpen(caseId, resolvedCaseId)) watchDeleting(resolvedCaseId, epoch);

        // Newly archived: in no list any more. With a new state, the panel's transition effect reloads it.
        const held = isOpen(caseId, resolvedCaseId) ? get().activeCase : null;
        const refused = get().archivedCaseIds[resolvedCaseId] === true;
        if (refused) {
          const { [resolvedCaseId]: _read, ...archivedCaseIds } = get().archivedCaseIds;
          set({ archivedCaseIds });
        }
        pendingOpsManager.setCaseArchived(resolvedCaseId, Boolean(row.archive));
        if (row.archive && !held?.archive && (!held || held.state === row.state)) {
          void reloadDrivenCaseList(epoch);
        }

        set((state) => {
          const current = state.activeCase;
          // Guard on identity: the user may have switched cases while the
          // fetch was in flight. The optimistic id may have been reconciled
          // to the real id in the meantime, so accept either.
          if (!current || !namesCase(current.case_id, caseId, resolvedCaseId)) {
            return {};
          }
          // Belt-and-braces against out-of-order landings of concurrent
          // refreshes: never move a terminal activeCase back to an active
          // state.
          const currentIsTerminal = current.state === 'resolved' || current.state === 'closed';
          const rowIsTerminal = row.state === 'resolved' || row.state === 'closed';
          if (currentIsTerminal && !rowIsTerminal) return {};

          // Keep the current id: swapping identity mid-reconciliation is the
          // id-mapping manager's job, not a side effect of hydration.
          return { activeCase: { ...current, ...row, case_id: current.case_id } };
        });
        if (held && row.archive) void forgetArchived(held.case_id, epoch);
        // Archived until now and live again (an undo): its messages come back.
        if (held && !row.archive && (refused || held.archive)) void get().fetchConversationDelta(caseId, { undone: true });
        return { kind: 'row', row };
      } catch (error) {
        // Through the classifier: a labelled 404 (`CASE_NOT_FOUND`) is read
        // there, an unlabelled one by `getCase` itself (a core before #2806).
        if (ErrorClassifier.classify(error) instanceof CaseNotFoundError) {
          // The case is gone: deleted in another window, on another device or
          // by an operator, or no longer readable by this account (#384). Every
          // later write to it can only meet the same 404, so it is not left
          // open with a live composer. Closed only when it is still the open
          // case (the user may have moved on); either way its row leaves the
          // sidebar, past the cached page that still lists it.
          if (epoch !== getEpoch()) return { kind: 'unread' };
          const open = isOpen(caseId, resolvedCaseId);
          log.warn('Case no longer exists', { caseId: resolvedCaseId, open });
          pendingOpsManager.setCaseArchived(resolvedCaseId, false);
          set((state) => {
            if (!state.deletingCaseIds[resolvedCaseId]) return {};
            const next = { ...state.deletingCaseIds };
            delete next[resolvedCaseId];
            return { deletingCaseIds: next };
          });
          if (open) {
            set({ activeCase: null, hasUnsavedNewChat: false, goneCaseNotice: { caseId: resolvedCaseId } });
            void get().setActiveCaseId(null);
          }
          void reloadDrivenCaseList(epoch);
          return { kind: 'gone' };
        }
        // warn, not debug: this is the only recovery on the post-409 path and
        // the only source of closure metadata on case select, and debug logs
        // are dropped in production builds.
        log.warn('Active-case refresh failed', { caseId, error });
        return { kind: 'unread' };
      }
    },

    caseRefusedAsArchived: async (caseId, { read = true } = {}) => {
      const id = realCaseId(caseId);
      set((state) => ({ archivedCaseIds: { ...state.archivedCaseIds, [id]: true as const } }));
      pendingOpsManager.setCaseArchived(id, true);
      if (!read) return;
      const epoch = getEpoch();
      if (opening?.caseId === caseId) await opening.row;
      if (epoch !== getEpoch() || (isOpen(caseId, id) && get().activeCase?.archive)) return;
      await get().readCaseBack(caseId);
    },

    stopDeletingRereads: () => {
      for (const timer of deletingRereads.values()) clearTimeout(timer);
      deletingRereads.clear();
    },

    refreshActiveCase: async (caseId) => {
      const read = await get().readCaseBack(caseId);
      return read.kind === 'row' ? read.row : null;
    },

    reconcileActiveCaseState: async () => {
      const activeCase = get().activeCase;
      if (!activeCase) return;

      const transitionedCaseId = activeCase.case_id;
      const isTerminal = activeCase.state === 'resolved' || activeCase.state === 'closed';
      const epoch = getEpoch();

      try {
        await caseCacheManager.invalidateCache();
        if (epoch !== getEpoch()) return;
        if (isTerminal) {
          // The case read carries the outcome record the closed surfaces render
          // (#2615), which a list row lacks. `readCaseBack` resolves an
          // optimistic id, merges the row into the open case under its guards,
          // and handles a gone, deleting or handed-back case. The list row is
          // the fallback only when nothing was read.
          // A logout during either read must not issue the next one, nor
          // re-hydrate an activeCase for the ended session.
          const sessionChanged = () => {
            if (epoch === getEpoch()) return false;
            log.info('Session changed during reconcile — discarding active-case refresh', { transitionedCaseId });
            return true;
          };
          const read = await get().readCaseBack(transitionedCaseId);
          if (sessionChanged()) return;
          if (read.kind === 'unread') {
            const cases = await getUserCases({ limit: DEFAULT_CASE_LIST_LIMIT, offset: 0 });
            if (sessionChanged()) return;
            const realId = idMappingManager.getRealId(transitionedCaseId) ?? transitionedCaseId;
            const fresh = cases.find(c => c.case_id === transitionedCaseId || c.case_id === realId);
            if (fresh) {
              set((state) => {
                if (state.activeCase?.case_id !== transitionedCaseId) return {};
                return { activeCase: { ...state.activeCase, ...fresh, case_id: transitionedCaseId } };
              });
            }
          }
        }
        get().triggerRefreshSessions();
      } catch (error) {
        log.debug('Post-transition case refresh failed', error);
      }
    }
  };
};
