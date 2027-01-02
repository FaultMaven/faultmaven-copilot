/** What the panel stores of an account, in the one shape it has: for a test that seeds or reads it. */
import { CONVERSATION_CACHE_VERSION, CURRENT_CASE_KEY, STORED_STATE_KEY, type PanelState } from '@faultmaven/copilot-ui/lib/state/stored-state';
import { DATA_OWNER_KEY, writeOnlyFor } from '@faultmaven/copilot-ui/lib/owned-storage';

type Part = { [K in keyof PanelState]?: unknown } & { conversationCacheVersion?: number };

/** `owner`'s state, whole: what `part` leaves out is empty. */
export const storedState = (owner: string, part: Part = {}) => ({
  [STORED_STATE_KEY]: {
    owner, conversationCacheVersion: CONVERSATION_CACHE_VERSION, conversations: {}, conversationTitles: {}, titleSources: {},
    pinnedCases: [], idMappings: { optimisticToReal: {}, realToOptimistic: {} }, ...part,
  },
});
/** The case `owner` had open last. */
export const openCase = (owner: string, caseId: string) => ({ [CURRENT_CASE_KEY]: { owner, caseId } });

/** What a store holds of the state, `{}` when nothing: to read one field of it. */
export const stateIn = (data: Record<string, unknown>) => (data[STORED_STATE_KEY] ?? {}) as Partial<PanelState> & { owner?: string };
/** For `toMatchObject` on a whole store. */
export const holding = (part: Part & { owner?: string }) => ({ [STORED_STATE_KEY]: part });

/** This page has claimed the store, whose data is `data`, for `userId`: without that it saves nothing of an account. */
export function claimed(data: Record<string, unknown>, userId = 'stub-user'): void {
  data[DATA_OWNER_KEY] = userId;
  writeOnlyFor(userId);
}
