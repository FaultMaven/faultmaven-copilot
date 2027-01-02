import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import * as api from '@faultmaven/copilot-ui/lib/api';
import { bumpEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';

vi.mock('wxt/browser', () => ({
  browser: {
    storage: {
      local: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined)
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() }
    }
  }
}));

vi.mock('@faultmaven/copilot-ui/lib/api', () => ({
  getCaseConversation: vi.fn().mockResolvedValue({ messages: [] }),
  getUserCases: vi.fn().mockResolvedValue([]),
  getCase: vi.fn().mockRejectedValue(new Error('no backend row in this test')),
  DEFAULT_CASE_LIST_LIMIT: 100
}));

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}));

const resetStore = () =>
  useAppStore.setState({
    activeCaseId: null,
    activeCase: null,
    conversations: {},
    conversationTitles: {},
    titleSources: {},
    pinnedCases: new Set<string>(),
    sessionId: null
  });

describe('cases-slice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
  });

  describe('handleCaseSelect — delta offset', () => {
    it('asks from the last row read from the server; one on its way has no place there', async () => {
      useAppStore.setState({
        conversations: {
          'case-1': [
            { id: 'm1', optimistic: false, position: 0 } as any,
            { id: 'm2', optimistic: false, position: 1 } as any,
            { id: 'm3-opt', optimistic: true } as any
          ]
        }
      });

      useAppStore.getState().handleCaseSelect('case-1');
      // allow the fire-and-forget delta fetch to be issued
      await Promise.resolve();

      expect(api.getCaseConversation).toHaveBeenCalledWith('case-1', { offset: 1 });
    });

    it('uses offset 0 when there are no committed messages yet', async () => {
      useAppStore.setState({
        conversations: { 'case-2': [{ id: 'opt', optimistic: true } as any] }
      });

      useAppStore.getState().handleCaseSelect('case-2');
      await Promise.resolve();

      expect(api.getCaseConversation).toHaveBeenCalledWith('case-2', { offset: 0 });
    });

    it('a failed (non-optimistic) item does not move the place asked from', async () => {
      // A failed turn's AI item is optimistic:false but has NO backend row.
      useAppStore.setState({
        conversations: {
          'case-3': [
            { id: 'm0', optimistic: false, position: 0 } as any,
            { id: 'm1', optimistic: false, position: 1 } as any,
            { id: 'm2', optimistic: false, failed: true, error: true } as any
          ]
        }
      });

      useAppStore.getState().handleCaseSelect('case-3');
      await Promise.resolve();

      expect(api.getCaseConversation).toHaveBeenCalledWith('case-3', { offset: 1 });
    });

    it('does not fire a second delta fetch while one is in flight', async () => {
      let resolveFetch: (v: any) => void = () => {};
      (api.getCaseConversation as any).mockReturnValue(new Promise((r) => { resolveFetch = r; }));
      useAppStore.setState({ conversations: { 'case-4': [{ id: 'm1', optimistic: false, position: 0 } as any] } });

      useAppStore.getState().handleCaseSelect('case-4');
      useAppStore.getState().handleCaseSelect('case-4'); // while the first is in flight

      expect(api.getCaseConversation).toHaveBeenCalledTimes(1);
      resolveFetch({ messages: [] });
      await new Promise((r) => setTimeout(r, 0)); // let .finally clear the guard
    });

    it('dedups a message_id already present locally (no duplicate append)', async () => {
      useAppStore.setState({ conversations: { 'case-5': [{ id: 'real-1', optimistic: false, position: 0 } as any] } });
      (api.getCaseConversation as any).mockResolvedValue({
        messages: [
          { message_id: 'real-1', role: 'user', content: 'dup' },   // already present locally
          { message_id: 'real-2', role: 'assistant', content: 'new' }
        ]
      });

      useAppStore.getState().handleCaseSelect('case-5');
      await new Promise((r) => setTimeout(r, 0));

      const conv = useAppStore.getState().conversations['case-5'];
      expect(conv.map((m: any) => m.id)).toEqual(['real-1', 'real-2']);
    });

    // Contract 11.2.0: history returns each assistant row's KB context as
    // `Message.sources`; the row keeps it where the server marks something new,
    // the same rule the live turn used, so a fresh load shows the list where
    // the live conversation did.
    it('carries the KB context onto the history row where it arrived', async () => {
      const kb = (isNew: boolean) => ({
        type: 'knowledge_base',
        content: 'Rotate the secret, then restart the pods.',
        confidence: 0.8,
        metadata: { document_id: 'doc-1', title: 'Secret rotation runbook' },
        new_this_turn: isNew,
      });
      (api.getCaseConversation as any).mockResolvedValue({
        messages: [
          { message_id: 'm-1-u', role: 'user', content: 'pods crashloop', turn_number: 1 },
          { message_id: 'm-1-a', role: 'assistant', content: 'check the secret', turn_number: 1, sources: [kb(true)] },
          { message_id: 'm-2-u', role: 'user', content: 'rotated it', turn_number: 2 },
          { message_id: 'm-2-a', role: 'assistant', content: 'now restart', turn_number: 2, sources: [kb(false)] },
          { message_id: 'm-3-a', role: 'assistant', content: 'done?', turn_number: 3, sources: null },
        ]
      });

      useAppStore.getState().handleCaseSelect('case-kb');
      await new Promise((r) => setTimeout(r, 0));

      const byId = Object.fromEntries(
        useAppStore.getState().conversations['case-kb'].map((m: any) => [m.id, m])
      );
      expect(byId['m-1-a'].sources).toEqual([kb(true)]);
      expect(byId['m-2-a'].sources).toBeUndefined();
      expect(byId['m-3-a'].sources).toBeUndefined();
      expect(byId['m-1-u'].sources).toBeUndefined();
    });

    it('carries the row\'s investigation turn, which it cannot derive itself (#251)', async () => {
      // The label ChatWindow prints. It has to come off the row: this client
      // caps a persisted conversation to a recent SUFFIX
      // (`sanitizeAndCapForPersistence`) and the delta fetch deliberately does
      // not re-append the trimmed head, so counting non-aside turns locally
      // would start from the wrong base on exactly the long cases where a turn
      // counter is worth having.
      (api.getCaseConversation as any).mockResolvedValue({
        messages: [
          { message_id: 'm-7-u', role: 'user', content: 'logs', turn_number: 7, investigation_turn: 7 },
          // The aside: the message clock moved, the investigation turn did not.
          { message_id: 'm-8-u', role: 'user', content: 'write a haiku', turn_number: 8, investigation_turn: 7 },
          // A row from a server older than contract 3.5.0 reads as absent, not
          // as zero — ChatWindow falls back to the clock for it.
          { message_id: 'm-9-u', role: 'user', content: 'and now?', turn_number: 9 }
        ]
      });

      useAppStore.getState().handleCaseSelect('case-turns');
      await new Promise((r) => setTimeout(r, 0));

      const conv = useAppStore.getState().conversations['case-turns'] as any[];
      expect(conv.map((m) => [m.turn_number, m.investigation_turn])).toEqual([
        [7, 7],
        [8, 7],
        [9, null]
      ]);
    });

    it('keeps a system turn as a notice instead of dropping it (#209)', async () => {
      // The backend role CHECK admits 'system', and that is the channel the
      // runbook-conversion outcome travels on — including the FAILURE notice,
      // which is the only signal that the conversion failed at all. These rows
      // used to be filtered out of the store entirely, so a failed conversion
      // was completely silent in the extension.
      (api.getCaseConversation as any).mockResolvedValue({
        messages: [
          { message_id: 'm-1', role: 'user', content: 'why is it broken', turn_number: 1 },
          {
            message_id: 'm-2',
            role: 'system',
            content:
              'Runbook generation failed, so no draft was created for this case. ' +
              'You can write one yourself in the Dashboard under **Knowledge Base**.',
            turn_number: 1
          },
          { message_id: 'm-3', role: 'assistant', content: 'looking into it', turn_number: 1 }
        ]
      });

      useAppStore.getState().handleCaseSelect('case-sys');
      await new Promise((r) => setTimeout(r, 0));

      const conv = useAppStore.getState().conversations['case-sys'];
      expect(conv.map((m: any) => m.id)).toEqual(['m-1', 'm-2', 'm-3']);

      const notice = conv.find((m: any) => m.id === 'm-2') as any;
      expect(notice.notice).toContain('Runbook generation failed');
      // A notice is not attributed to either participant — the failure mode the
      // Dashboard hit, where a non-conversational row rendered as "You".
      expect(notice.question).toBeUndefined();
      expect(notice.response).toBeUndefined();
      // …but it does carry turn_number. Suppressing the CLAIM of turn membership
      // is ChatWindow's job, not this mapper's.
      expect(notice.turn_number).toBe(1);
    });

    it('maps an out-of-vocabulary role to a notice, not to a contentless item', async () => {
      // `messageKind` classifies by DEFAULT to notice rather than testing for
      // 'system', so a role the backend adds later does not reinstate the
      // silence this replaced. The invariant that used to be enforced by
      // dropping — no committed item may be contentless — is now structural:
      // every row populates exactly one slot. A contentless item would be
      // invisible in ChatWindow yet hold a message_id that permanently blocks a
      // corrected re-fetch through the id dedup.
      (api.getCaseConversation as any).mockResolvedValue({
        messages: [
          { message_id: 'm-1', role: 'user', content: 'why is it broken', turn_number: 1 },
          { message_id: 'm-x', role: 'tool', content: 'hypothetical future role', turn_number: 1 },
          { message_id: 'm-2', role: 'assistant', content: 'looking into it', turn_number: 1 }
        ]
      });

      useAppStore.getState().handleCaseSelect('case-vocab');
      await new Promise((r) => setTimeout(r, 0));

      const conv = useAppStore.getState().conversations['case-vocab'];
      expect(conv.map((m: any) => m.id)).toEqual(['m-1', 'm-x', 'm-2']);
      expect((conv.find((m: any) => m.id === 'm-x') as any).notice).toBe(
        'hypothetical future role'
      );

      // The structural invariant, stated over every row: exactly one content
      // slot is populated. Neither zero (a ghost) nor two (an ambiguous row).
      for (const m of conv as any[]) {
        const populated = [m.question, m.response, m.notice].filter(
          (v) => v !== undefined
        );
        expect(populated, `row ${m.id}`).toHaveLength(1);
      }
    });

    it('skips a blank-content row rather than committing an unviewable one', async () => {
      // Kind decides WHICH slot is populated; it cannot make an empty string
      // render, and every content guard in ChatWindow is a truthiness test. So a
      // blank row would sit in the conversation as an item the user can never
      // see. `QueryRequest.query` is `min_length=1` on the backend, which admits
      // a whitespace-only message — reachable, not theoretical.
      (api.getCaseConversation as any).mockResolvedValue({
        messages: [
          { message_id: 'm-1', role: 'user', content: 'why is it broken', turn_number: 1 },
          { message_id: 'm-blank-sys', role: 'system', content: '', turn_number: 1 },
          { message_id: 'm-ws-user', role: 'user', content: '   \n  ', turn_number: 1 },
          { message_id: 'm-2', role: 'assistant', content: 'looking into it', turn_number: 1 }
        ]
      });

      useAppStore.getState().handleCaseSelect('case-blank');
      await new Promise((r) => setTimeout(r, 0));

      const conv = useAppStore.getState().conversations['case-blank'];
      expect(conv.map((m: any) => m.id)).toEqual(['m-1', 'm-2']);

      // Every committed row renders something — the property the skip buys.
      for (const m of conv as any[]) {
        const populated = [m.question, m.response, m.notice].filter(Boolean);
        expect(populated, `row ${m.id}`).toHaveLength(1);
      }

      // …and the rows after it keep their places: the next open asks from the
      // last of the 4 rows the backend holds, not from the count of the 2 here.
      (api.getCaseConversation as any).mockClear();
      useAppStore.getState().handleCaseSelect('case-blank');
      await Promise.resolve();
      expect(api.getCaseConversation).toHaveBeenCalledWith('case-blank', { offset: 3 });
    });

    it('reconciles a locally-submitted turn instead of duplicating it (#213)', async () => {
      // The regression this closes. A turn the client submitted keeps its
      // client-minted `opt_msg_*` id — `TurnResponse` carries no backend id to
      // adopt — so a read that brings it matched nothing by id and appended a
      // second copy. Every opening after such a turn is that read.
      useAppStore.setState({
        conversations: {
          'case-dup': [
            { id: 'm-1-u', question: 'old q', turn_number: 1, optimistic: false, position: 0 } as any,
            { id: 'opt_msg_a', question: 'generate a runbook', turn_number: 2, optimistic: false } as any,
            { id: 'opt_msg_b', response: 'Creating your runbook draft.', turn_number: 2, optimistic: false } as any
          ]
        }
      });
      (api.getCaseConversation as any).mockResolvedValue({
        messages: [
          { message_id: 'm-1-u', role: 'user', content: 'old q', turn_number: 1 },
          { message_id: 'm-2-u', role: 'user', content: 'generate a runbook', turn_number: 2 },
          { message_id: 'm-2-a', role: 'assistant', content: 'Creating your runbook draft.', turn_number: 2 },
          { message_id: 'm-2-sys', role: 'system', content: 'Runbook generation failed.', turn_number: 2 }
        ]
      });

      useAppStore.getState().handleCaseSelect('case-dup');
      await new Promise((r) => setTimeout(r, 0));

      const conv = useAppStore.getState().conversations['case-dup'];
      // The turn appears ONCE, now under its backend ids…
      expect(conv.map((m: any) => m.id)).toEqual(['m-1-u', 'm-2-u', 'm-2-a', 'm-2-sys']);
      // …and the notice, which shares turn 2 with that exchange, is appended
      // rather than swallowed by the reconciliation.
      expect((conv.find((m: any) => m.id === 'm-2-sys') as any).notice).toContain(
        'Runbook generation failed'
      );
    });

    it('a notice has its place like any other row: the read starts at it when it is the last', async () => {
      useAppStore.setState({
        conversations: {
          'case-off': [
            { id: 'm1', optimistic: false, position: 0 } as any,
            { id: 'm2', optimistic: false, position: 1, notice: 'Your runbook draft is ready.' } as any
          ]
        }
      });

      useAppStore.getState().handleCaseSelect('case-off');
      await Promise.resolve();

      expect(api.getCaseConversation).toHaveBeenCalledWith('case-off', { offset: 1 });
    });

    it('does not re-grow a conversation stored without its start: it is read from its end', async () => {
      useAppStore.setState({
        conversations: { 'case-6': [{ id: 'm200', optimistic: false, turn_number: 200, position: 398 } as any] }
      });
      (api.getCaseConversation as any).mockResolvedValue({
        messages: [
          { message_id: 'm200', role: 'user', content: 'overlap', turn_number: 200 },
          { message_id: 'new201', role: 'assistant', content: 'genuinely new', turn_number: 201 }
        ]
      });

      useAppStore.getState().handleCaseSelect('case-6');
      await new Promise((r) => setTimeout(r, 0));

      expect((api.getCaseConversation as any).mock.calls).toEqual([['case-6', { offset: 398 }]]);
      const conv = useAppStore.getState().conversations['case-6'];
      expect(conv.map((m: any) => [m.id, m.position])).toEqual([['m200', 398], ['new201', 399]]);
    });

    it('appends the missing half of the last turn held (same turn_number, new id)', async () => {
      // Only the user message of turn 250 is present locally; the agent reply for
      // that same turn arrives on the delta.
      useAppStore.setState({
        conversations: { 'case-7': [{ id: 'u250', optimistic: false, turn_number: 250, position: 498 } as any] }
      });
      (api.getCaseConversation as any).mockResolvedValue({
        messages: [
          { message_id: 'u250', role: 'user', content: 'q', turn_number: 250 },
          { message_id: 'a250', role: 'assistant', content: 'a', turn_number: 250 }
        ]
      });

      useAppStore.getState().handleCaseSelect('case-7');
      await new Promise((r) => setTimeout(r, 0));

      const conv = useAppStore.getState().conversations['case-7'];
      expect(conv.map((m: any) => m.id)).toEqual(['u250', 'a250']);
    });
  });

  describe('the merge: where rows the server never took stand', () => {
    const answered = [{ id: 'm1', question: 'why?', turn_number: 1, position: 0 }, { id: 'm2', response: 'Because.', turn_number: 1, position: 1 }];
    // As a failed turn leaves its pair: the question optimistic, the answer failed.
    const failed = [{ id: 'opt_msg_q', question: 'and now?', optimistic: true }, { id: 'opt_msg_a', response: 'Failed.', failed: true, error: true }];
    const message = (message_id: string, role: string, turn_number: number) => ({ message_id, role, content: message_id, created_at: '2026-09-01T08:00:00Z', turn_number });
    const hold = (rows: unknown[]) => useAppStore.setState({ conversations: { 'case-o': rows } } as never);
    /** The next answer: the last row held, which was asked from, and what came after it. */
    const serve = (last: string, ...messages: unknown[]) => vi.mocked(api.getCaseConversation).mockResolvedValueOnce({ messages: [message(last, 'assistant', 1), ...messages] } as never);
    const ids = () => useAppStore.getState().conversations['case-o'].map((m) => m.id);
    const fetchLive = () => useAppStore.getState().fetchConversationDelta('case-o');

    // The order before cases could be archived (23c747df9), of a live case.
    it.each([
      ['a turn from another window', [message('m3', 'user', 2), message('m4', 'assistant', 2)], ['m1', 'm2', 'opt_msg_q', 'opt_msg_a', 'm3', 'm4']],
      ['a system notice', [message('n1', 'system', 1)], ['m1', 'm2', 'opt_msg_q', 'opt_msg_a', 'n1']],
      ['the failed turn, saved after all', [message('and now?', 'user', 2), message('The disk.', 'assistant', 2)], ['m1', 'm2', 'opt_msg_q', 'opt_msg_a', 'and now?', 'The disk.']],
    ])('live: %s comes after a failed turn', async (_what, incoming, order) => {
      hold([...answered, ...failed]);
      serve('m2', ...incoming);
      await fetchLive();
      expect(ids()).toEqual(order);
    });

    it('live: it comes before a question on its way', async () => {
      hold([...answered, { id: 'opt_msg_q', question: 'and now?', optimistic: true }, { id: 'opt_msg_a', optimistic: true, loading: true }]);
      serve('m2', message('m3', 'user', 2));
      await fetchLive();
      expect(ids()).toEqual(['m1', 'm2', 'm3', 'opt_msg_q', 'opt_msg_a']);
    });

    it('after an undo, with a live fetch in flight: last all the same; and the next live fetch keeps its place', async () => {
      hold([...answered, ...failed]);
      useAppStore.setState({ activeCaseId: 'case-o', activeCase: { case_id: 'case-o', state: 'investigating' } } as never);
      let answer = (_: unknown) => {};
      vi.mocked(api.getCaseConversation).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }) as never);
      serve('m3'); // the read of the undo: nothing the one in flight does not bring
      const live = fetchLive();
      await useAppStore.getState().caseRefusedAsArchived('case-o', { read: false });
      vi.mocked(api.getCase).mockResolvedValueOnce({ case_id: 'case-o', state: 'investigating', archive: null } as never);
      await useAppStore.getState().readCaseBack('case-o');
      expect(api.getCaseConversation).toHaveBeenCalledTimes(1);

      answer({ messages: [message('m2', 'assistant', 1), message('m3', 'user', 2)] });
      await live;
      await vi.waitFor(() => expect(api.getCaseConversation).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(ids()).toEqual(['m1', 'm2', 'm3', 'opt_msg_q', 'opt_msg_a']));

      await new Promise((resolve) => setTimeout(resolve, 0)); // that read is over
      serve('m3', message('m4', 'assistant', 2));
      await fetchLive();
      expect(ids()).toEqual(['m1', 'm2', 'm3', 'opt_msg_q', 'opt_msg_a', 'm4']);
    });

    it('refused after another case was opened: marked, and neither row is read again', async () => {
      let refuse = (_: unknown) => {};
      for (const case_id of ['case-o', 'case-p']) {
        vi.mocked(api.getCase).mockResolvedValueOnce({ case_id, state: 'investigating', archive: null } as never);
      }
      vi.mocked(api.getCaseConversation).mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }) as never);
      useAppStore.getState().handleCaseSelect('case-o');
      useAppStore.getState().handleCaseSelect('case-p');
      await new Promise((resolve) => setTimeout(resolve, 0));
      refuse(Object.assign(new Error('archived'), { status: 409, headers: { 'x-error-code': 'CASE_ARCHIVED' } }));
      await vi.waitFor(() => expect(useAppStore.getState().archivedCaseIds).toEqual({ 'case-o': true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(vi.mocked(api.getCase).mock.calls).toEqual([['case-o'], ['case-p']]);
      useAppStore.setState({ archivedCaseIds: {} });
    });

    it.each([
      ['the read after an undo', () => useAppStore.getState().fetchConversationDelta('case-o', { undone: true })],
      ['a committed turn read back', () => useAppStore.getState().reloadCommittedTurn('case-o', ['opt_msg_q'])],
    ])('%s, waiting for a fetch in flight when the session ends: not sent', async (_what, ask) => {
      hold([...answered, ...failed]);
      let answer = (_: unknown) => {};
      vi.mocked(api.getCaseConversation).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }) as never);
      const live = fetchLive();
      const waiting = ask();
      bumpEpoch();
      answer({ messages: [message('m3', 'user', 2)] });
      expect(await live).toBe(false);
      expect(await waiting).toBe(false);
      expect(api.getCaseConversation).toHaveBeenCalledTimes(1);
      expect(ids()).toEqual(['m1', 'm2', 'opt_msg_q', 'opt_msg_a']);
    });
  });

  describe('the merge: a page whose first row is not held where it was asked from, when it lands', () => {
    const message = (n: number) => ({ message_id: `m${n}`, role: n % 2 ? 'user' : 'assistant', content: `line ${n}`, created_at: '2026-09-01T08:00:00Z', turn_number: Math.ceil(n / 2) });
    const all = Array.from({ length: 8 }, (_, i) => message(i + 1));
    const local = (n: number) => ({ id: `m${n}`, [n % 2 ? 'question' : 'response']: `line ${n}`, turn_number: Math.ceil(n / 2), position: n - 1 });
    const six = [1, 2, 3, 4, 5, 6].map(local);
    const failed = [{ id: 'opt_msg_q', question: 'and now?', optimistic: true }, { id: 'opt_msg_a', response: 'Failed.', failed: true, error: true }];
    const hold = (...rows: unknown[]) => useAppStore.setState({ conversations: { 'case-o': rows } } as never);
    const ids = () => useAppStore.getState().conversations['case-o'].map((m) => m.id);
    const offsets = () => vi.mocked(api.getCaseConversation).mock.calls.map(([, options]) => options?.offset);
    /** The next request: `land` answers it, `refuse` fails it. */
    const request = () => {
      let land = (_: unknown) => {};
      let refuse = (_: unknown) => {};
      vi.mocked(api.getCaseConversation).mockReturnValueOnce(new Promise((resolve, reject) => { land = resolve; refuse = reject; }) as never);
      return { land: (messages: unknown[]) => land({ messages }), refuse };
    };
    const asked = (times: number) => vi.waitFor(() => expect(api.getCaseConversation).toHaveBeenCalledTimes(times));
    const fetchIt = (options = {}) => useAppStore.getState().fetchConversationDelta('case-o', options);

    it('is not written; all of it is asked for once more', async () => {
      const [first, second] = [request(), request()];
      hold(...six);
      const done = fetchIt();
      hold(...failed);
      first.land(all.slice(5));
      await asked(2);
      expect(ids()).toEqual(['opt_msg_q', 'opt_msg_a']);
      second.land(all);
      expect(await done).toBe(true);
      expect(offsets()).toEqual([5, 0]);
      expect(ids().filter((id) => id.startsWith('m'))).toEqual(all.map((m) => m.message_id));
    });

    it.each([
      ['as many', six, ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']],
      ['more, a turn having come in meanwhile', [...six, { id: 'n7', question: 'mine', turn_number: 5 }, { id: 'n8', notice: 'done', turn_number: 5 }], ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'n7', 'n8']],
    ])('rows held: %s: merged, one request', async (_what, held, order) => {
      const first = request();
      hold(...six);
      const done = fetchIt();
      hold(...held);
      first.land(all.slice(5));
      expect(await done).toBe(true);
      expect(offsets()).toEqual([5]);
      expect(ids()).toEqual(order);
    });

    it('the rows go again under the second request: it is written all the same, and there is no third', async () => {
      const [first, second] = [request(), request()];
      hold(...six, ...failed);
      const done = fetchIt({ replacing: ['opt_msg_q', 'opt_msg_a'] });
      hold(...six.slice(0, 4), ...failed);
      first.land(all.slice(5));
      await asked(2);
      expect(ids()).toEqual(['m1', 'm2', 'm3', 'm4', 'opt_msg_q', 'opt_msg_a']);
      hold(...failed);
      second.land(all);
      expect(await done).toBe(true);
      expect(offsets()).toEqual([5, 0]);
      expect(ids()).toEqual(all.map((m) => m.message_id));
    });

    it('because another row stands there by now: the order is the server\'s again', async () => {
      const [first, second] = [request(), request()];
      const notice = { message_id: 'n1', role: 'system', content: 'done', turn_number: 3 };
      hold(...six, { id: 'n1', notice: 'done', turn_number: 3, position: 6 });
      const done = fetchIt();
      first.land([...all.slice(6), notice]); // both were asked before the notice was written, and stored after it
      await asked(2);
      second.land([...all, notice]);
      expect(await done).toBe(true);
      expect(offsets()).toEqual([6, 0]);
      expect(ids()).toEqual([...all.map((m) => m.message_id), 'n1']);
      fetchIt();
      expect(offsets()).toEqual([6, 0, 8]);
    });

    it('another opening of the case under the second request joins it: no request of its own', async () => {
      const [first, second] = [request(), request()];
      hold(...six);
      const done = fetchIt();
      hold();
      first.land(all.slice(5));
      await asked(2);
      useAppStore.getState().handleCaseSelect('case-o');
      const joined = fetchIt();
      second.land(all);
      expect(await Promise.all([done, joined])).toEqual([true, true]);
      expect(offsets()).toEqual([5, 0]);
      expect(ids()).toEqual(all.map((m) => m.message_id));
    });

    it.each([
      ['the session ends under the second request', () => { bumpEpoch(); }, {}],
      ['the second request finds the case archived', (refuse: (error: unknown) => void) => {
        refuse(Object.assign(new Error('archived'), { status: 409, headers: { 'x-error-code': 'CASE_ARCHIVED' } }));
      }, { 'case-o': true }],
    ])('%s: nothing written', async (_what, happen, marked) => {
      const [first, second] = [request(), request()];
      hold(...six);
      const done = fetchIt();
      hold();
      first.land(all.slice(5));
      await asked(2);
      happen(second.refuse);
      second.land(all);
      expect(await done).toBe(false);
      expect(ids()).toEqual([]);
      expect(useAppStore.getState().archivedCaseIds).toEqual(marked);
      useAppStore.setState({ archivedCaseIds: {} });
    });
  });

  describe('refreshActiveCase', () => {
    const closedRow = {
      case_id: 'case-h1',
      title: 'Hydrated',
      state: 'closed',
      created_at: '2026-07-01T00:00:00Z',
      updated_at: '2026-07-02T00:00:00Z',
      owner_id: 'u1',
      enterprise_id: 'e1',
      closure_reason: 'inquiry_only',
      closed_at: '2026-07-02T00:00:00Z'
    };

    it('hydrates activeCase state and closure fields from the backend case row on select', async () => {
      // The /messages rows never carry case-level state, so reopening a
      // terminal case must get state/closure_reason/closed_at from the case
      // row — ResolutionActionsCard reads them off activeCase.
      (api.getCase as any).mockResolvedValue(closedRow);

      useAppStore.getState().handleCaseSelect('case-h1');
      // Placeholder first: synchronous select renders immediately.
      expect(useAppStore.getState().activeCase?.state).toBe('inquiry');
      await new Promise((r) => setTimeout(r, 0));

      const ac = useAppStore.getState().activeCase!;
      expect(ac.state).toBe('closed');
      expect(ac.closure_reason).toBe('inquiry_only');
      expect(ac.closed_at).toBe('2026-07-02T00:00:00Z');
      expect(api.getCase).toHaveBeenCalledWith('case-h1');
    });

    it('does not regress a terminal activeCase to an active state from an out-of-order response', async () => {
      (api.getCase as any).mockResolvedValue(
        { ...closedRow, case_id: 'case-h2', state: 'investigating', closure_reason: null, closed_at: null }
      );
      useAppStore.setState({
        activeCase: {
          ...closedRow,
          case_id: 'case-h2',
          state: 'resolved',
          closure_reason: null
        } as any
      });

      await useAppStore.getState().refreshActiveCase('case-h2');

      expect(useAppStore.getState().activeCase?.state).toBe('resolved');
    });

    it('does not touch activeCase when the user switched cases mid-fetch', async () => {
      let resolveFetch: (v: any) => void;
      (api.getCase as any).mockReturnValue(new Promise((r) => { resolveFetch = r; }));
      useAppStore.setState({
        activeCase: { ...closedRow, case_id: 'case-other', state: 'inquiry', closure_reason: null, closed_at: null } as any
      });

      const p = useAppStore.getState().refreshActiveCase('case-h3');
      resolveFetch!({ ...closedRow, case_id: 'case-h3' });
      await p;

      expect(useAppStore.getState().activeCase?.case_id).toBe('case-other');
      expect(useAppStore.getState().activeCase?.state).toBe('inquiry');
    });

    it('leaves activeCase unchanged and does not throw when the fetch fails', async () => {
      (api.getCase as any).mockRejectedValue(new Error('network down'));
      useAppStore.setState({
        activeCase: { ...closedRow, case_id: 'case-h4', state: 'inquiry' } as any
      });

      await expect(
        useAppStore.getState().refreshActiveCase('case-h4')
      ).resolves.toBeNull();

      expect(useAppStore.getState().activeCase?.state).toBe('inquiry');
    });
  });

  describe('togglePinnedCase', () => {
    it('adds then removes a case id, returning a new Set each time', () => {
      const { togglePinnedCase } = useAppStore.getState();

      togglePinnedCase('case-1');
      expect(useAppStore.getState().pinnedCases.has('case-1')).toBe(true);

      togglePinnedCase('case-1');
      expect(useAppStore.getState().pinnedCases.has('case-1')).toBe(false);
    });
  });

  describe('setActiveCase', () => {
    it('supports a functional updater', () => {
      useAppStore.getState().setActiveCase({ case_id: 'case-1', title: 'A' } as any);
      useAppStore.getState().setActiveCase((prev) =>
        prev ? ({ ...prev, title: 'B' } as any) : prev
      );
      expect(useAppStore.getState().activeCase?.title).toBe('B');
    });
  });

});
