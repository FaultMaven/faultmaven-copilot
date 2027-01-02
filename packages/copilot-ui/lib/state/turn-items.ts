import { attachmentOrigin } from '../api/formatters';
import type { SuggestedAction, SuggestionIntent, SuggestionType, TurnResponse } from '../api';
import type { DuplicateUpload } from '../errors/types';
import type { OptimisticConversationItem } from '../optimistic';
import { isCommittedMessage } from '../utils/memory-manager';
import { isOptimisticId } from '../utils/data-integrity';
import { slotOf } from './reconcile-message-ids';
import { inServerOrder } from './server-order';
import { investigationTurnFor, serverSuppliesInvestigationTurn } from './turn-label';
import { rowsBefore, sourcesToShow } from './turn-sources';

type SuggestedActionResponse = NonNullable<TurnResponse['suggested_actions']>[number];

/** The two optimistic rows a turn submission minted, by id. */
export interface TurnRowIds {
  user: string;
  assistant: string;
  /**
   * Every row id the conversation held when the turn was first SENT. A row
   * that was already there cannot be the server's copy of this turn, whatever
   * its turn number says: `POST /cases` with an `initial_message` stamps that
   * message `turn_number: 1` while `current_turn` stays 0, so the first turn
   * commits as turn 1 too.
   */
  presentAtSend: ReadonlySet<string>;
}

export interface ApplyTurnOptions {
  /** The assistant text when the turn answers with none (an upload-only turn can). */
  emptyResponseText?: string;
}

/**
 * Commit a successful turn: the conversation `rows` with the two optimistic
 * rows `ids` names replaced by what `response` says. Every other row is
 * returned as it is, and all of them in the one order (`inServerOrder`).
 *
 * The ONE mapping from `TurnResponse` to stored rows, for both turn paths
 * (`useMessageSubmission`, `useDataUpload`). Each used to write its own, behind
 * an `as OptimisticConversationItem` cast, so a field had to be added to both
 * by hand: `sources` was missing from both until #298, which is why no KB
 * citation ever rendered. Here the rows are typed, not cast, so the compiler
 * checks every field against the item and the generated `TurnResponse`.
 */
export function applyTurnResponse(
  allRows: readonly OptimisticConversationItem[],
  ids: TurnRowIds,
  response: TurnResponse,
  options: ApplyTurnOptions = {}
): OptimisticConversationItem[] {
  // A delta fetch that ran while this turn was in flight (the panel reopened,
  // the case switched away and back) may already hold the server's copy of
  // it: the reconciliation in the merge skips rows still in flight, so the
  // copy was appended beside the optimistic pair. Filling the pair would show
  // the turn twice. The copy IS this turn, so the pair adopts its identity.
  const copies = backendCopiesOfTurn(allRows, ids, response);
  const rows = copies.size === 0
    ? allRows
    : allRows.filter((row) => ![...copies.values()].includes(row));
  const adopt = (slot: 'question' | 'response', fallback: Partial<OptimisticConversationItem>) => {
    const copy = copies.get(slot);
    return copy ? { id: copy.id, originalId: copy.id, position: copy.position, [slot]: copy[slot] } : fallback;
  };

  // `TurnResponse.investigation_turn` shipped in contract 2.7.0 and the per-row
  // `Message.investigation_turn` only in 3.5.0, so against a server in between
  // one channel answers and the other does not. Taking the label from both
  // numbers ONE conversation two ways: the history falls back to the clock while
  // this turn's rows take the investigation count, so they can repeat the
  // number above them and then change when the panel is reopened. If no row
  // here carries the field, the server does not send it — leave these rows on
  // the clock with their neighbours.
  //
  // Otherwise the response reports the case's investigation turn AS OF this
  // turn, so it is the label for these two rows and only these, and the value
  // they are given when re-read from `/messages` later: it does not move on
  // reload (#251).
  const investigationTurn = serverSuppliesInvestigationTurn(rows)
    ? response.investigation_turn ?? null
    : null;
  const processed = response.attachments_processed ?? [];

  return inServerOrder(rows.map((item): OptimisticConversationItem => {
    if (item.id === ids.user) {
      return {
        ...item,
        // The server's account of the attachments when it gives one. A turn it
        // reports without them (the field is optional) keeps what the row
        // already shows, rather than dropping the chips.
        attachments: processed.length > 0 ? processed : item.attachments,
        // The local turn_number was a PREDICTION (`highestTurn + 1`). A user
        // message and its reply share a turn_number by backend design, so both
        // rows take the backend's. Without this the user row keeps a number that
        // is merely usually right, and the id reconciliation in the delta merge
        // (#213), which matches on turn AND slot, misses it whenever the
        // prediction was off and puts back the duplicate it exists to prevent.
        turn_number: response.turn_number,
        investigation_turn: investigationTurn,
        optimistic: false,
        ...adopt('question', { originalId: ids.user }),
      };
    }
    if (item.id === ids.assistant) {
      return {
        ...item,
        response: response.agent_response || options.emptyResponseText || '',
        turn_number: response.turn_number,
        investigation_turn: investigationTurn,
        suggestedActions: response.suggested_actions?.map(suggestionFromResponse) ?? null,
        sources: sourcesToShow(response.sources, rowsBefore(rows, ids.assistant)),
        optimistic: false,
        loading: false,
        // A successful (re)submission clears any error state a prior failed
        // attempt left (#101): otherwise the row renders in error styling and
        // isCommittedMessage drops it from persistence.
        error: false,
        failed: false,
        errorMessage: undefined,
        ...adopt('response', { originalId: ids.assistant }),
      };
    }
    return item;
  }));
}

/**
 * The rows a delta fetch already brought in for the turn of `response` (its
 * own number, not the client's prediction), keyed by the slot of
 * the optimistic row each one duplicates.
 *
 * Only committed rows with a backend id qualify that arrived AFTER the turn
 * was sent (`presentAtSend`), and only in a slot whose optimistic row is
 * present to take it over. A turn commits atomically (#1882), so a genuine
 * copy always brings BOTH rows: the copy is adopted only when each slot has
 * one candidate, or one with the very text, and otherwise nothing changes — the
 * duplicate stays rather than a row of another turn being swallowed. A notice shares a turn
 * with its exchange but never a slot, so it is untouched.
 */
function backendCopiesOfTurn(
  rows: readonly OptimisticConversationItem[],
  ids: TurnRowIds,
  { turn_number: turn, agent_response: answer }: TurnResponse
): Map<'question' | 'response', OptimisticConversationItem> {
  const present = new Set(rows.map((row) => row.id));
  const candidates = new Map<'question' | 'response', OptimisticConversationItem[]>();
  for (const row of rows) {
    if (row.id === ids.user || row.id === ids.assistant) continue;
    if (ids.presentAtSend.has(row.id)) continue;
    if (isOptimisticId(row.id) || !isCommittedMessage(row) || row.turn_number !== turn) continue;
    const slot = slotOf(row);
    if (slot !== 'question' && slot !== 'response') continue;
    if (!present.has(slot === 'question' ? ids.user : ids.assistant)) continue;
    candidates.set(slot, [...(candidates.get(slot) ?? []), row]);
  }
  const copyOf = (slot: 'question' | 'response', text: string | undefined) => {
    const found = candidates.get(slot) ?? [];
    return found.length === 1 ? found[0] : found.find((row) => row[slot] === text);
  };
  const question = copyOf('question', rows.find((row) => row.id === ids.user)?.question);
  const reply = copyOf('response', answer);
  return new Map(question && reply ? [['question', question], ['response', reply]] : []);
}

/**
 * One suggestion as the panel holds it, narrowed from the contract's
 * `SuggestedActionResponse`.
 *
 * - `type` is a bare string on the wire. A value this build does not know
 *   becomes UNRECOGNIZED, which renders as plain text and is never clickable
 *   (see `SuggestionType`).
 * - `intent` is kept whole, extra keys and all; see `SuggestionIntent`.
 * - `prefill` is kept as sent, `""` included: an empty prefill still marks the
 *   data-box action (`opensDataBox`).
 * - The contract's `null`s become absent fields.
 */
export function suggestionFromResponse(response: SuggestedActionResponse): SuggestedAction {
  return {
    label: response.label,
    type: knownSuggestionType(response.type),
    payload: response.payload ?? undefined,
    body: response.body ?? undefined,
    hints: response.hints ?? undefined,
    intent: forwardableIntent(response.intent),
    evidence_need_id: response.evidence_need_id ?? undefined,
    prefill: response.prefill ?? undefined,
  };
}

/**
 * The data-box action (contract 13.3.0, faultmaven#1930): an EVIDENCE whose
 * `prefill` is present, `""` included. A click opens the composer's data box
 * holding `prefill`, `body` its hint, and sends nothing; the user corrects and
 * sends it as data. Recognised by the field, never by label. Any other type
 * keeps its own click, or none.
 */
export function opensDataBox(action: SuggestedAction): action is SuggestedAction & { prefill: string } {
  return action.type === 'EVIDENCE' && typeof action.prefill === 'string';
}

function knownSuggestionType(type: string): SuggestionType {
  switch (type) {
    case 'DECIDE':
    case 'RUN':
    case 'EVIDENCE':
    case 'FREE_SPEECH':
      return type;
    default:
      return 'UNRECOGNIZED';
  }
}

function forwardableIntent(intent: SuggestedActionResponse['intent']): SuggestionIntent | undefined {
  if (!intent) return undefined;
  const { type } = intent;
  // An empty type is no type: the request would carry no `intent_type`.
  return typeof type === 'string' && type !== '' ? { ...intent, type } : undefined;
}

/**
 * The attachments of `response` whose content the case already held before
 * this submission: the server matched them (`duplicate_of`) and stored nothing
 * new.
 *
 * Not every match is one. Both exceptions are recognised exactly:
 *
 * - **A second copy within this submission**: the first copy is stored under a
 *   new `file_id`, and the second's `duplicate_of` names it.
 *
 * - **A match on this very turn** (`duplicate_turn === turn_number`, both on
 *   the message clock): an older server stamps a failed attempt's file with the
 *   turn number the retry then takes, so the match is the failed attempt, not
 *   data the case already held. A current server never reports it, except for
 *   the second copy within a submission, which is excluded above.
 *
 * A resent turn is otherwise not an exception: a file is committed only with
 * the turn that carried it, so a retry after a failed turn is a fresh upload
 * and a match on it is real. That includes the window where a turn committed
 * but the client saw an error: the retry runs as the next turn, so the match
 * names an EARLIER one, and the notice is the only signal the file landed.
 *
 *
 * `rows` is the conversation as submitted, BEFORE `applyTurnResponse`.
 * `duplicate_turn` is the MESSAGE clock (the original's `uploaded_at_turn`), so
 * each is given the turn the conversation PRINTS for it, read from committed
 * rows only. A failed or in-flight row's label is a prediction. When no
 * committed row labels that turn, the turn is left out rather than printed as
 * the other counter (see `investigationTurnFor`).
 */
export function duplicateUploads(
  response: TurnResponse,
  rows: readonly OptimisticConversationItem[] | undefined
): DuplicateUpload[] {
  const attachments = response.attachments_processed ?? [];
  const storedNow = new Set(attachments.filter((a) => !a.duplicate_of).map((a) => a.file_id));
  const history = (rows ?? []).filter(isCommittedMessage);

  const duplicates: DuplicateUpload[] = [];
  for (const attachment of attachments) {
    if (!attachment.duplicate_of || storedNow.has(attachment.duplicate_of)) continue;
    if (attachment.duplicate_turn === response.turn_number) continue;
    const original = attachment.duplicate_turn;
    const turn = typeof original === 'number' ? investigationTurnFor(original, history) : undefined;
    const origin = attachmentOrigin(attachment);
    duplicates.push(
      turn === undefined
        ? { filename: attachment.filename, origin }
        : { filename: attachment.filename, origin, turn }
    );
  }
  return duplicates;
}
