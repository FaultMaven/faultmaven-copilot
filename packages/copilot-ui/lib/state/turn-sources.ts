import type { Source } from '../api';
import type { ConversationItem } from '../optimistic';

/**
 * Which `sources` to store on an assistant row.
 *
 * `TurnResponse.sources` (and `Message.sources`, its persisted copy) is the
 * runbook sections that turn's reply cites: the ones it says it used, and the
 * ones the lookup for a question about the knowledge base found. Each came from
 * a search run for that turn, so the server marks every entry `new_this_turn`
 * and the row keeps the list. The card groups it by search
 * (`InlineSourcesRenderer`).
 *
 * A turn from before API contract 19.13.2 (an older core, or stored by one)
 * also lists pre-fetched context, which stood in every prompt and so repeats
 * turn to turn. Only the entries the previous turn did not carry are marked
 * there, and the row keeps the list only where something in it is new.
 *
 * A self-hosted core older than 11.2.0 sends `sources` with no flag at all.
 * For that server the row keeps the list where it differs from the last list
 * an earlier row kept (`earlier`, the rows before this one) — the rule this
 * client used before the server said what was new. An empty list keeps
 * nothing on any server.
 *
 * The live turn paths (both through `applyTurnResponse`, `lib/state/turn-items`)
 * and the history mapper (`cases-slice`) all call this, so a conversation read
 * back from the server shows the list exactly where the live turn did.
 */
export function sourcesToShow(
  sources: Source[] | null | undefined,
  earlier: readonly ConversationItem[] = []
): Source[] | undefined {
  if (!sources || sources.length === 0) return undefined;
  if (sources.some((source) => typeof source.new_this_turn === 'boolean')) {
    return sources.some((source) => source.new_this_turn === true) ? sources : undefined;
  }
  let recorded: readonly Source[] = [];
  for (let i = earlier.length - 1; i >= 0; i--) {
    const kept = earlier[i].sources;
    if (kept && kept.length > 0) {
      recorded = kept;
      break;
    }
  }
  return sameSources(recorded, sources) ? undefined : sources;
}

/**
 * A knowledge-base source the viewer may not open, redacted by the server
 * (contract 13.1.0, fm#1920). A case retrieves with its DRIVER's knowledge
 * (ADR-020 D9), so a reply can cite a runbook that a reader of the case
 * cannot open themselves: the server keeps the entry, so the count stays
 * true, and strips it to `content` "", `confidence` null
 * and `metadata` `{"access": "restricted", "runbook": n}` — no title, no
 * document id, no trigger (`restrictedRunbookKey` reads `n`).
 *
 * It names no runbook, so it is never a link, a "Source N" or a preview; it
 * renders as "A runbook you don't have access to".
 */
export function isRestrictedSource(source: Source): boolean {
  return source.type === 'knowledge_base' && source.metadata?.access === 'restricted';
}

/**
 * A redacted source's runbook number (contract 16.2.0, fm#2824): redacted
 * entries of one list sharing it are sections of one runbook. Null when not
 * redacted or not a safe integer ≥ 1 (a core before 16.2.0 sends none).
 */
export function restrictedRunbookKey(source: Source): number | null {
  if (!isRestrictedSource(source)) return null;
  const value: unknown = source.metadata?.runbook;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** Shown in place of a runbook the viewer may not open. */
export const RESTRICTED_SOURCE_LABEL = "A runbook you don't have access to";

/** The rows before `itemId` — the ones a turn's row is compared against. */
export function rowsBefore<T extends { id: string }>(rows: readonly T[], itemId: string): readonly T[] {
  const at = rows.findIndex((row) => row.id === itemId);
  return at === -1 ? rows : rows.slice(0, at);
}

function sourceKey(source: Source): string {
  return `${source.type}|${String(source.metadata?.document_id ?? '')}|${source.content}`;
}

function sameSources(a: readonly Source[], b: readonly Source[]): boolean {
  return a.length === b.length && a.every((source, i) => sourceKey(source) === sourceKey(b[i]));
}
