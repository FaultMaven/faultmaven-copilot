import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useMessageSubmission } from '@faultmaven/copilot-ui/shared/ui/hooks/useMessageSubmission';
import * as api from '@faultmaven/copilot-ui/lib/api';
import { pendingOpsManager, OptimisticIdGenerator, idMappingManager } from '@faultmaven/copilot-ui/lib/optimistic';
import { useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { createStubHost, hostWrapper } from '../support/host';
import { claimed, openCase } from '../support/stored-state';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { AuthenticationError, SessionExpiredError, SessionSwitchedError } from '@faultmaven/copilot-ui/lib/errors/types';

const mockShowError = vi.fn();

// Mock dependencies
vi.mock('@faultmaven/copilot-ui/lib/api', () => ({
  submitTurn: vi.fn(),
  createCase: vi.fn(),
  authManager: {
    isAuthenticated: vi.fn().mockResolvedValue(true)
  },
  generateCaseTitle: vi.fn(),
  getCaseConversation: vi.fn()
}));

vi.mock('@faultmaven/copilot-ui/lib/errors', () => ({
  useError: () => ({
    showError: mockShowError,
    dismissError: vi.fn()
  }),
  useErrorHandler: () => ({
    errors: [],
    showError: mockShowError,
    dismissError: vi.fn(),
    dismissAll: vi.fn(),
    getErrorsByType: () => [],
    hasError: () => false
  })
}));

vi.mock('@faultmaven/copilot-ui/lib/optimistic', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@faultmaven/copilot-ui/lib/optimistic')>();
  return {
    ...actual,
    pendingOpsManager: {
      add: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
      remove: vi.fn(),
      getByStatus: vi.fn().mockReturnValue([])
    },
    OptimisticIdGenerator: {
      generateMessageId: vi.fn().mockReturnValue('mock-message-id'),
      generateCaseId: vi.fn().mockReturnValue('mock-case-id')
    }
  };
});

// Mock logger
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  })
}));

// Mock retry logic to execute immediately
vi.mock('@faultmaven/copilot-ui/lib/utils/retry', () => ({
  retryWithBackoff: vi.fn((fn) => fn())
}));

describe('useMessageSubmission', () => {
  // The host every render below mounts. Nothing in this file mocks the
  // extension APIs any more, so an unconverted `browser.storage.local.set`
  // would be swallowed by the global mock in setup.ts and the assertions on
  // `stub.set` would find nothing.
  let stub: ReturnType<typeof createStubHost>;
  const render = () =>
    renderHook(() => useMessageSubmission(), { wrapper: hostWrapper(stub.host) });

  beforeEach(() => {
    stub = createStubHost();
    // The slice is the single writer of the active-case pointer and reaches
    // storage through the host, so the bridge points at the same stub: what
    // these assert is that ONE writer wrote, not which layer called it.
    setHostStore(stub.store);
    claimed(stub.data);
    vi.clearAllMocks();
    mockShowError.mockClear();

    (OptimisticIdGenerator.generateMessageId as any)
      .mockReturnValueOnce('user-msg-id')
      .mockReturnValueOnce('ai-msg-id');

    // Setup Zustand store state
    useAppStore.setState({
      sessionId: 'session-123',
      activeCaseId: 'case-123',
      hasUnsavedNewChat: false,
      conversations: { 'case-123': [] },
      titleSources: {},
      conversationTitles: {},
      pinnedCases: new Set(),
      activeCase: {
        case_id: 'case-123',
        title: 'Test',
        state: 'inquiry',
        created_at: '2026-01-01T00:00:00Z',
        owner_id: 'u1',
        enterprise_id: 'e1',
        closure_reason: null,
        closed_at: null,
        message_count: 0
      }
    });
  });

  it('should initialize with default state', () => {
    const { result } = render();
    expect(result.current.submitting).toBe(false);
  });

  it('should handle successful query submission via submitTurn', async () => {
    const { result } = render();

    // Mock successful TurnResponse
    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'AI Response',
      turn_number: 1,
      milestones_completed: [],
      case_state: 'inquiry',
      progress_made: false,
      is_stuck: false,
      attachments_processed: []
    });

    await act(async () => {
      await result.current.handleQuerySubmit('test query');
    });

    // 1. Optimistic updates
    expect(result.current.submitting).toBe(false);
    expect(useAppStore.getState().conversations['case-123']).toHaveLength(2);
    expect(pendingOpsManager.add).toHaveBeenCalled();

    // 2. API Call - now uses submitTurn with TurnRequest + an abort signal
    // (so an unmount cancels the turn's async polling).
    expect(api.submitTurn).toHaveBeenCalledWith(
      'case-123',
      expect.objectContaining({ query: 'test query' }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );

    // 3. Success handling
    expect(pendingOpsManager.complete).toHaveBeenCalledWith('ai-msg-id');
  });

  it('should sync activeCase.state from TurnResponse.case_state', async () => {
    const { result } = render();

    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'Starting the investigation.',
      turn_number: 2,
      milestones_completed: [],
      case_state: 'investigating',
      progress_made: true,
      is_stuck: false,
      attachments_processed: []
    });

    await act(async () => {
      await result.current.handleQuerySubmit('Yes, let us investigate');
    });

    expect(useAppStore.getState().activeCase?.state).toBe('investigating');
  });

  // #305: the suggestions go through the one builder both turn paths share.
  it("narrows the turn's suggestions, keeping each intent whole", async () => {
    const { result } = render();
    const reclassify = { type: 'file_reclassification', file_id: 'file_42', data_type: 'logs_and_errors' };

    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'Which kind of file is this?',
      turn_number: 1,
      milestones_completed: [],
      case_state: 'inquiry',
      progress_made: false,
      suggested_actions: [
        { label: 'Logs', type: 'DECIDE', payload: 'Treat it as logs', intent: reclassify },
        { label: 'Compare dashboards', type: 'COMPARE', body: 'Grafana vs logs' },
      ],
    });

    await act(async () => {
      await result.current.handleQuerySubmit('here is a file');
    });

    const ai = (useAppStore.getState().conversations['case-123'] || [])
      .find((i) => i.response === 'Which kind of file is this?');
    expect(ai?.suggestedActions?.map((a) => a.type)).toEqual(['DECIDE', 'UNRECOGNIZED']);
    expect(ai?.suggestedActions?.[0].intent).toEqual(reclassify);
  });

  // The server routes a clicked suggestion on its intent's own type and keys,
  // including ones the client does not enumerate, so the request carries it
  // exactly as the server sent it.
  it("sends a clicked suggestion's intent verbatim", async () => {
    const { result } = render();
    const reclassify = { type: 'file_reclassification', file_id: 'file_42', data_type: 'logs_and_errors' };

    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'Reprocessed as logs.',
      turn_number: 2,
      milestones_completed: [],
      case_state: 'inquiry',
      progress_made: true,
    });

    await act(async () => {
      await result.current.handleQuerySubmit('Treat it as logs', reclassify);
    });

    expect(api.submitTurn).toHaveBeenCalledWith(
      'case-123',
      expect.objectContaining({ intentType: 'file_reclassification', intentData: reclassify }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  // #291: the server executes a confirmation click only when it names the
  // standing offer (faultmaven#1812). The key travels on the card's intent, so
  // a click that lost it would always be refused.
  it("sends a confirmation card's offer key with its intent", async () => {
    const { result } = render();
    const confirm = { type: 'confirmation', confirmation_value: true, proposal_id: 'gate1:7f3a9c0e1d2b4a56' };

    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'Starting the investigation.',
      turn_number: 2,
      milestones_completed: [],
      case_state: 'investigating',
      progress_made: true,
    });

    await act(async () => {
      await result.current.handleQuerySubmit("Yes, that's correct. Let's investigate.", confirm);
    });

    const request = (api.submitTurn as any).mock.calls[0][1];
    expect(request.intentType).toBe('confirmation');
    expect(request.intentData).toEqual({
      type: 'confirmation',
      confirmation_value: true,
      proposal_id: 'gate1:7f3a9c0e1d2b4a56',
    });
  });

  // #328 (contract 13.3.0): "Yes, save it as data" names the chat-data offer it
  // answers. The server admits the save only when `offer_id` names an offer of
  // the case (a 422 otherwise), so the click must carry it unchanged.
  it("sends a save_chat_data card's offer_id with its intent", async () => {
    const { result } = render();
    const save = { type: 'save_chat_data', offer_id: 'cdo_3f9a1c2b7d4e' };

    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'Saved the output as data.',
      turn_number: 4,
      milestones_completed: [],
      case_state: 'investigating',
      progress_made: true,
    });

    await act(async () => {
      await result.current.handleQuerySubmit('Save that output as data.', save);
    });

    const request = (api.submitTurn as any).mock.calls[0][1];
    expect(request.query).toBe('Save that output as data.');
    expect(request.intentType).toBe('save_chat_data');
    expect(request.intentData).toEqual({ type: 'save_chat_data', offer_id: 'cdo_3f9a1c2b7d4e' });
  });

  // A reply's citations arrive on TurnResponse.sources; until they were
  // copied onto the item, InlineSourcesRenderer's citation path never ran.
  it('carries TurnResponse.sources onto the assistant item', async () => {
    const { result } = render();
    const kbSource = {
      type: 'knowledge_base' as const,
      content: 'Restart the pod after rotating the secret.',
      confidence: 0.82,
      metadata: { document_id: 'doc-1', title: 'Secret rotation runbook', trigger: 'symptom' },
      new_this_turn: true,
    };

    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'Based on the runbook, rotate the secret.',
      turn_number: 1,
      milestones_completed: [],
      case_state: 'investigating',
      progress_made: true,
      attachments_processed: [],
      sources: [kbSource],
    });

    await act(async () => {
      await result.current.handleQuerySubmit('pods crashloop after deploy');
    });

    const ai = (useAppStore.getState().conversations['case-123'] || [])
      .find((i) => i.response === 'Based on the runbook, rotate the secret.');
    expect(ai?.sources).toEqual([kbSource]);
  });

  // A core before contract 19.13.2 resends its pre-fetched context on every turn
  // and marks it `new_this_turn` only on the turn it arrives (11.2.0).
  it('does not record an unchanged KB context again on the next turn', async () => {
    const { result } = render();
    const kbSource = {
      type: 'knowledge_base' as const,
      content: 'Restart the pod after rotating the secret.',
      confidence: 0.82,
      metadata: { document_id: 'doc-1', title: 'Secret rotation runbook' },
      new_this_turn: true,
    };
    const turn = (n: number, text: string, isNew: boolean) => ({
      agent_response: text, turn_number: n, milestones_completed: [], case_state: 'investigating',
      progress_made: true, attachments_processed: [],
      sources: [{ ...kbSource, new_this_turn: isNew }],
    });

    // Two turns need two id pairs. Earlier tests can leave values queued on
    // this mock, so reset it rather than append to whatever is there.
    (OptimisticIdGenerator.generateMessageId as any).mockReset()
      .mockReturnValueOnce('user-1').mockReturnValueOnce('ai-1')
      .mockReturnValueOnce('user-2').mockReturnValueOnce('ai-2');
    (api.submitTurn as any).mockResolvedValueOnce(turn(1, 'First reply.', true));
    await act(async () => { await result.current.handleQuerySubmit('first'); });
    (api.submitTurn as any).mockResolvedValueOnce(turn(2, 'Second reply.', false));
    await act(async () => { await result.current.handleQuerySubmit('second'); });

    const rows = useAppStore.getState().conversations['case-123'] || [];
    expect(rows.find((i) => i.response === 'First reply.')?.sources).toEqual([kbSource]);
    expect(rows.find((i) => i.response === 'Second reply.')?.sources).toBeUndefined();
  });

  // A self-hosted core older than 11.2.0 resends the context with no flag; the
  // row keeps it only where it differs from what an earlier row kept.
  it('keeps an unflagged context once against a server older than 11.2.0', async () => {
    const { result } = render();
    const kbSource = {
      type: 'knowledge_base' as const,
      content: 'Restart the pod after rotating the secret.',
      confidence: 0.82,
      metadata: { document_id: 'doc-1', title: 'Secret rotation runbook' },
    };
    const turn = (n: number, text: string) => ({
      agent_response: text, turn_number: n, milestones_completed: [], case_state: 'investigating',
      progress_made: true, attachments_processed: [], sources: [kbSource],
    });

    (OptimisticIdGenerator.generateMessageId as any).mockReset()
      .mockReturnValueOnce('user-1').mockReturnValueOnce('ai-1')
      .mockReturnValueOnce('user-2').mockReturnValueOnce('ai-2');
    (api.submitTurn as any).mockResolvedValueOnce(turn(1, 'First reply.'));
    await act(async () => { await result.current.handleQuerySubmit('first'); });
    (api.submitTurn as any).mockResolvedValueOnce(turn(2, 'Second reply.'));
    await act(async () => { await result.current.handleQuerySubmit('second'); });

    const rows = useAppStore.getState().conversations['case-123'] || [];
    expect(rows.find((i) => i.response === 'First reply.')?.sources).toEqual([kbSource]);
    expect(rows.find((i) => i.response === 'Second reply.')?.sources).toBeUndefined();
  });

  it('should create new case if no active case exists', async () => {
    useAppStore.setState({ activeCaseId: null, hasUnsavedNewChat: true, conversations: {} });
    const { result } = render();

    // Must be a well-formed optimistic id (opt_ prefix) — IdMappingManager
    // rejects anything else when reconciling to the real case id.
    (OptimisticIdGenerator.generateCaseId as any).mockReturnValue('opt_case_test');
    (api.createCase as any).mockResolvedValue({
      case_id: 'real-case-id',
      title: 'Case-0625-1',
      state: 'inquiry'
    });
    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'Response',
      turn_number: 1,
      milestones_completed: [],
      case_state: 'inquiry',
      progress_made: false,
      is_stuck: false,
      attachments_processed: []
    });

    await act(async () => {
      await result.current.handleQuerySubmit('test query');
    });

    // The optimistic case id doubles as the Idempotency-Key so an ambiguous
    // network failure can be safely auto-retried without creating a second case.
    expect(api.createCase).toHaveBeenCalledWith(
      expect.objectContaining({ title: null }),
      { idempotencyKey: 'opt_case_test' }
    );
    expect(useAppStore.getState().activeCaseId).toBe('real-case-id');
  });

  it('a failed case creation reports sent: false with a "not sent" toast; a sent query reports sent: true (#312)', async () => {
    useAppStore.setState({ activeCaseId: null, hasUnsavedNewChat: true, conversations: {} });
    const { result } = render();
    (OptimisticIdGenerator.generateCaseId as any).mockReturnValue('opt_case_test');
    (api.createCase as any).mockRejectedValue(Object.assign(new Error('Server error'), { status: 500 }));

    let outcome: any;
    await act(async () => { outcome = await result.current.handleQuerySubmit('test query', undefined, 'typed', () => true); });

    expect(outcome).toEqual({ sent: false });
    const shown = mockShowError.mock.calls[0][0] as { userMessage: string };
    expect(shown.userMessage).toContain('Your message was not sent.');
    expect(shown.userMessage).toContain('still in the message box');
    expect(api.submitTurn).not.toHaveBeenCalled();
  });

  // faultmaven#2167: the case create's failure is the cause `notSentError` reads.
  it('a session being refreshed at case creation says not sent, with no sign-in advice', async () => {
    useAppStore.setState({ activeCaseId: null, hasUnsavedNewChat: true, conversations: {} });
    const { result } = render();
    (api.createCase as any).mockRejectedValue(new SessionExpiredError());

    let outcome: any;
    await act(async () => { outcome = await result.current.handleQuerySubmit('test query', undefined, 'typed', () => true); });

    expect(outcome).toEqual({ sent: false });
    const shown = mockShowError.mock.calls[0][0] as { userMessage: string; userAction: string };
    expect(shown.userMessage).toBe('Your message was not sent. Your session has expired. Your input is still in the message box.');
    expect(shown.userAction).toBe('Send again to retry.');
  });

  // Must not change: signed out advises sign-in.
  it('signed out at case creation says not sent, with sign-in advice', async () => {
    useAppStore.setState({ activeCaseId: null, hasUnsavedNewChat: true, conversations: {} });
    const { result } = render();
    (api.createCase as any).mockRejectedValue(new AuthenticationError('No credential is stored: signed out'));

    let outcome: any;
    await act(async () => { outcome = await result.current.handleQuerySubmit('test query'); });

    expect(outcome).toEqual({ sent: false });
    expect((mockShowError.mock.calls[0][0] as { userAction: string }).userAction).toBe('Sign in first, then send again.');
  });

  it('another account signed in at case creation shows that notice itself (#350)', async () => {
    useAppStore.setState({ activeCaseId: null, hasUnsavedNewChat: true, conversations: {} });
    const { result } = render();
    const cause = new SessionSwitchedError();
    (api.createCase as any).mockRejectedValue(cause);

    let outcome: any;
    await act(async () => { outcome = await result.current.handleQuerySubmit('test query'); });

    expect(outcome).toEqual({ sent: false });
    expect(mockShowError).toHaveBeenCalledTimes(1);
    expect(mockShowError.mock.calls[0][0]).toBe(cause);
  });

  it('a query that is dispatched reports sent: true (#312)', async () => {
    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'ok', turn_number: 1, milestones_completed: [], case_state: 'inquiry',
      progress_made: false, is_stuck: false, attachments_processed: []
    });
    const { result } = render();
    let outcome: any;
    await act(async () => { outcome = await result.current.handleQuerySubmit('hello'); });
    expect(outcome).toEqual({ sent: true });
  });

  it('should handle API errors gracefully', async () => {
    const { result } = render();

    // Mock API failure
    (api.submitTurn as any).mockRejectedValue(new Error('Network Error'));

    await act(async () => {
      await result.current.handleQuerySubmit('test query');
    });

    // Wait for retries to complete and failure to be handled
    await waitFor(() => {
      // Must fail WITHOUT rollback (third arg false) so the failed turn stays visible.
      expect(pendingOpsManager.fail).toHaveBeenCalledWith('ai-msg-id', expect.stringContaining('Network Error'), false);
    });

    expect(mockShowError).toHaveBeenCalled();
    expect(result.current.submitting).toBe(false);
  });

  // Regression: issue #101 — a successful retry must clear the error/failed
  // flags set by the prior failed attempt, or the answer renders red and gets
  // dropped from committed-only persistence.
  it('clears error/failed flags when a retried submission succeeds', async () => {
    const { result } = render();

    // First attempt fails → the AI item is marked error/failed (kept visible).
    (api.submitTurn as any).mockRejectedValue(new Error('Network Error'));
    await act(async () => {
      await result.current.handleQuerySubmit('test query');
    });
    await waitFor(() => {
      expect(pendingOpsManager.fail).toHaveBeenCalledWith('ai-msg-id', expect.any(String), false);
    });
    const failedItem = (useAppStore.getState().conversations['case-123'] || [])
      .find((m: any) => m.id === 'ai-msg-id');
    expect(failedItem?.error).toBe(true);
    expect(failedItem?.failed).toBe(true);

    // Retry (same message ids) now succeeds. Grab the retryFn the failed op
    // registered — it re-runs the submission against the existing failed item.
    const registeredOp = (pendingOpsManager.add as any).mock.calls.at(-1)?.[0];
    expect(registeredOp?.retryFn).toBeTypeOf('function');
    (api.submitTurn as any).mockResolvedValue({
      agent_response: 'Recovered response',
      turn_number: 1,
      milestones_completed: [],
      case_state: 'inquiry',
      progress_made: false,
      is_stuck: false,
      attachments_processed: []
    });
    await act(async () => {
      await registeredOp.retryFn();
    });

    const healed = (useAppStore.getState().conversations['case-123'] || [])
      .find((m: any) => m.id === 'ai-msg-id');
    expect(healed?.response).toBe('Recovered response');
    expect(healed?.error).toBe(false);
    expect(healed?.failed).toBe(false);
    expect(healed?.errorMessage).toBeUndefined();
  });

  // Regression: issue #132 — logout must fence in-flight background writers so a
  // createCase/turn that resolves AFTER the logout purge can't repopulate state.
  describe('session-epoch fence (issue #132)', () => {
    it('does not re-create case pointer / id-mapping / conversations when logout lands mid-createCase', async () => {
      // No active case → handleQuerySubmit goes through createOptimisticCaseInBackground.
      useAppStore.setState({ activeCaseId: null, hasUnsavedNewChat: true, conversations: {} });
      (OptimisticIdGenerator.generateCaseId as any).mockReturnValue('opt_case_test');

      const addMappingSpy = vi.spyOn(idMappingManager, 'addMapping');

      // Simulate a logout that lands WHILE createCase is in flight: the network
      // resolves, but the session epoch has already moved (handleLogout bumped it).
      (api.createCase as any).mockImplementation(async () => {
        bumpEpoch();
        return { case_id: 'real-case-id', title: 'Case-0625-1', state: 'inquiry' };
      });

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('a query typed just before logout');
      });

      // The stale continuation must NOT reconcile the optimistic case into the
      // purged store: no id-mapping, no real-case conversation, and the active
      // case pointer is never re-pointed at the ended session's real case id.
      expect(addMappingSpy).not.toHaveBeenCalled();
      expect(useAppStore.getState().conversations['real-case-id']).toBeUndefined();
      expect(stub.set).not.toHaveBeenCalledWith(
        expect.objectContaining(openCase('stub-user', 'real-case-id'))
      );
      // The turn itself is never fired for the ended session.
      expect(api.submitTurn).not.toHaveBeenCalled();

      addMappingSpy.mockRestore();
    });

    it('does not write turn success back into a store purged mid-flight', async () => {
      // Active case exists; the turn resolves after a logout bumps the epoch.
      (api.submitTurn as any).mockImplementation(async () => {
        bumpEpoch();
        return {
          agent_response: 'AI Response (stale — session already ended)',
          turn_number: 1,
          milestones_completed: [],
          case_state: 'inquiry',
          progress_made: false,
          is_stuck: false,
          attachments_processed: []
        };
      });

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('test query');
      });

      // Success handler is fenced: the pending op is never completed against the
      // ended session and the stale agent_response never lands in the store.
      expect(pendingOpsManager.complete).not.toHaveBeenCalled();
      const conv = useAppStore.getState().conversations['case-123'] || [];
      expect(conv.some((m: any) => m.response?.includes('stale'))).toBe(false);
    });

    // The #143 hazard — a logout landing DURING the multi-second title-generation
    // LLM call, whose result then lands in the purged store — is closed by
    // construction now: this hook does not generate titles at all. The backend
    // names a placeholder-titled case in the background when the turn is
    // processed (fm#1069), so there is no client-side title round-trip left for a
    // logout to race. The test below pins that absence; if a client-side trigger
    // is ever reintroduced here, it fails and #143 has to be answered again.
    it('never generates a title client-side, at any turn number (#143, fm#1069)', async () => {
      useAppStore.setState({
        activeCaseId: 'case-123',
        conversations: { 'case-123': [] },
        conversationTitles: {},
        titleSources: {} // no source — under the old code this made it "eligible"
      });

      // Turn 5 is the exact turn number the removed client gate fired on.
      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'ok',
        turn_number: 5,
        milestones_completed: [],
        case_state: 'inquiry',
        progress_made: false,
        is_stuck: false,
        attachments_processed: []
      });

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('the fifth turn');
      });

      expect(api.generateCaseTitle).not.toHaveBeenCalled();
      // ...and nothing was written to the title store, so a server-set title is
      // free to render via selectCaseTitle's backend source.
      expect(useAppStore.getState().conversationTitles['case-123']).toBeUndefined();
    });

    it('does not refetch twice when the turn also changed case state', async () => {
      // A state change makes SidePanelApp's transition effect run
      // reconcileActiveCaseState, which invalidates the list cache and bumps this
      // same counter itself. Firing both spends two list GETs to answer one
      // question.
      const before = useAppStore.getState().refreshSessions;

      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'Starting the investigation.',
        turn_number: 2,
        milestones_completed: [],
        case_state: 'investigating', // activeCase starts at 'inquiry'
        progress_made: true,
        is_stuck: false,
        attachments_processed: []
      });

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('Yes, let us investigate');
      });

      expect(useAppStore.getState().activeCase?.state).toBe('investigating');
      expect(useAppStore.getState().refreshSessions).toBe(before);
    });

    it('refetches the case list after a turn so a server-set title reaches the sidebar', async () => {
      const before = useAppStore.getState().refreshSessions;

      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'ok',
        turn_number: 1,
        milestones_completed: [],
        case_state: 'inquiry',
        progress_made: false,
        is_stuck: false,
        attachments_processed: []
      });

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('why is the pod crashing?');
      });

      expect(useAppStore.getState().refreshSessions).toBeGreaterThan(before);
    });
  });

  // Regression: issue #147 — a prior failed case-create can leave activeCaseId as
  // a stale opt_case_* with no id-mapping. A turn must never be POSTed against an
  // optimistic id (backend 404s); the stale pointer is resolved or discarded.
  describe('stale optimistic active-case guard (#147)', () => {
    it('creates a fresh real case instead of POSTing a turn against an unreconciled opt_case_*', async () => {
      // Stale optimistic pointer with NO mapping (prior create failed).
      useAppStore.setState({ activeCaseId: 'opt_case_stale', conversations: {} });
      (OptimisticIdGenerator.generateCaseId as any).mockReturnValue('opt_case_new');
      (api.createCase as any).mockResolvedValue({
        case_id: 'real-case-id', title: 'Case-0625-1', state: 'inquiry'
      });
      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'ok', turn_number: 1, milestones_completed: [],
        case_state: 'inquiry', progress_made: false, is_stuck: false, attachments_processed: []
      });

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('test query');
      });

      // A fresh case was created and the turn went to the REAL id, never the stale opt id.
      expect(api.createCase).toHaveBeenCalled();
      expect(api.submitTurn).toHaveBeenCalledWith(
        'real-case-id', expect.anything(), expect.anything()
      );
      expect(api.submitTurn).not.toHaveBeenCalledWith(
        'opt_case_stale', expect.anything(), expect.anything()
      );
    });

    it('resolves a reconciled opt_case_* via the id-mapping without creating a new case', async () => {
      idMappingManager.addMapping('opt_case_reconciled', 'real-mapped-id');
      useAppStore.setState({ activeCaseId: 'opt_case_reconciled', conversations: { 'real-mapped-id': [] } });
      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'ok', turn_number: 1, milestones_completed: [],
        case_state: 'inquiry', progress_made: false, is_stuck: false, attachments_processed: []
      });

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('test query');
      });

      expect(api.createCase).not.toHaveBeenCalled();
      expect(api.submitTurn).toHaveBeenCalledWith(
        'real-mapped-id', expect.anything(), expect.anything()
      );
    });

    it('rolls back the optimistic active-case pointer when case creation fails', async () => {
      useAppStore.setState({ activeCaseId: null, hasUnsavedNewChat: true, conversations: {} });
      (OptimisticIdGenerator.generateCaseId as any).mockReturnValue('opt_case_test');
      (api.createCase as any).mockRejectedValue(new Error('create failed'));

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('test query');
      });

      // The failed optimistic pointer is cleared so the next submit starts fresh
      // rather than POSTing a turn against the dead opt id, and the UI returns to
      // the unsaved-new-chat composer state.
      expect(useAppStore.getState().activeCaseId).toBeNull();
      expect(useAppStore.getState().hasUnsavedNewChat).toBe(true);
      expect(api.submitTurn).not.toHaveBeenCalled();
      expect(mockShowError).toHaveBeenCalled();
      expect(result.current.submitting).toBe(false);
    });
  });

  // One named assertion per converted call site in this hook. Both writes go to
  // the same key from different points in the optimistic-case lifecycle, so
  // asserting the VALUE is what tells them apart.
  describe('reaches storage through the host', () => {
    beforeEach(() => {
      useAppStore.setState({ activeCaseId: null, hasUnsavedNewChat: true, conversations: {} });
      (OptimisticIdGenerator.generateCaseId as any).mockReturnValue('opt_case_probe');
      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'ok', turn_number: 1, milestones_completed: [],
        case_state: 'inquiry', progress_made: false, is_stuck: false, attachments_processed: []
      });
    });

    it('writes the OPTIMISTIC case pointer through host.store.set before the backend create', async () => {
      // Creation never resolves a real id here, so the only write that can have
      // happened is the optimistic one.
      (api.createCase as any).mockRejectedValue(new Error('create failed'));

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('test query');
      });

      expect(stub.set).toHaveBeenCalledWith(openCase('stub-user', 'opt_case_probe'));
    });

    it('writes the REAL case pointer through host.store.set once creation reconciles', async () => {
      (api.createCase as any).mockResolvedValue({
        case_id: 'real-case-id', title: 'Case-0625-1', state: 'inquiry'
      });

      const { result } = render();
      await act(async () => {
        await result.current.handleQuerySubmit('test query');
      });

      expect(stub.set).toHaveBeenCalledWith(openCase('stub-user', 'opt_case_probe'));
      expect(stub.set).toHaveBeenCalledWith(openCase('stub-user', 'real-case-id'));
      // The reconciled id is what survives.
      expect(stub.data).toMatchObject(openCase('stub-user', 'real-case-id'));
    });
  });
  /**
   * #251 — the row's "Turn N" label.
   *
   * `TurnResponse.investigation_turn` is the case's investigation turn AS OF
   * the turn just submitted, which makes it the label for that row and only
   * that row — and the same value `/messages` will return for it later, so
   * the number does not move when the panel is reopened.
   */
  describe('investigation turn on the submitted row', () => {
    const priorTurn = (n: number, investigation: number) => ({
      id: `m-${n}`,
      question: `q${n}`,
      timestamp: '2026-09-01T10:00:00Z',
      turn_number: n,
      investigation_turn: investigation,
      optimistic: false
    });

    it('takes the backend value onto both rows of the turn', async () => {
      // Turn 8 of the conversation, turn 7 of the investigation: one earlier
      // exchange was an aside.
      useAppStore.setState({
        conversations: { 'case-123': [priorTurn(7, 7) as any, priorTurn(8, 7) as any] }
      });
      const { result } = render();

      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'Checking the pod memory limits.',
        turn_number: 9,
        investigation_turn: 8,
        milestones_completed: [],
        case_state: 'investigating',
        progress_made: true,
        attachments_processed: []
      });

      await act(async () => {
        await result.current.handleQuerySubmit('what is the memory limit?');
      });

      const conv = useAppStore.getState().conversations['case-123'] as any[];
      const submitted = conv.filter((m) => m.id === 'user-msg-id' || m.id === 'ai-msg-id');
      expect(submitted).toHaveLength(2);
      for (const row of submitted) {
        expect(row.turn_number).toBe(9);
        expect(row.investigation_turn).toBe(8);
      }
    });

    it('predicts the next investigation turn while the turn is in flight', async () => {
      // Read at the moment the request goes out — the optimistic rows are
      // already in the store by then. Without the prediction these rows fall
      // back to the message clock and show 9, then visibly correct to 8.
      useAppStore.setState({
        conversations: { 'case-123': [priorTurn(7, 7) as any, priorTurn(8, 7) as any] }
      });
      const { result } = render();

      let inFlight: any[] = [];
      (api.submitTurn as any).mockImplementation(async () => {
        inFlight = (useAppStore.getState().conversations['case-123'] as any[])
          .filter((m) => m.optimistic);
        return {
          agent_response: 'ok',
          turn_number: 9,
          investigation_turn: 8,
          milestones_completed: [],
          case_state: 'investigating',
          progress_made: true,
          attachments_processed: []
        };
      });

      await act(async () => {
        await result.current.handleQuerySubmit('what is the memory limit?');
      });

      expect(inFlight).toHaveLength(2);
      expect(inFlight.map((m) => m.investigation_turn)).toEqual([8, 8]);
      expect(inFlight.map((m) => m.turn_number)).toEqual([9, 9]);
    });

    it('corrects the prediction down when the turn was an aside', async () => {
      // The user asks for a haiku: the message clock advances and the
      // investigation turn does not, so the label the prediction put up is
      // replaced by the server's.
      useAppStore.setState({
        conversations: { 'case-123': [priorTurn(7, 7) as any] }
      });
      const { result } = render();

      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'Warm sun on the sill…',
        turn_number: 8,
        investigation_turn: 7,
        milestones_completed: [],
        case_state: 'investigating',
        progress_made: false,
        attachments_processed: []
      });

      await act(async () => {
        await result.current.handleQuerySubmit('write me a haiku about a sleepy cat');
      });

      const conv = useAppStore.getState().conversations['case-123'] as any[];
      const submitted = conv.filter((m) => m.id === 'user-msg-id' || m.id === 'ai-msg-id');
      expect(submitted.map((m) => m.investigation_turn)).toEqual([7, 7]);
      expect(submitted.map((m) => m.turn_number)).toEqual([8, 8]);
    });

    it('does not take the response value when the server sends no per-row field', async () => {
      // `TurnResponse.investigation_turn` shipped in contract 2.7.0, the
      // per-row `Message.investigation_turn` only in 3.5.0. Against a server
      // in between, history rows arrive with null and fall back to the clock;
      // adopting the response here would label this row 8 while the row above
      // it reads 9, and reload would renumber it. The rows reading null ARE
      // the signal that the server does not send the field.
      useAppStore.setState({
        conversations: {
          'case-123': [
            { ...priorTurn(7, 7), investigation_turn: null } as any,
            { ...priorTurn(8, 8), investigation_turn: null } as any
          ]
        }
      });
      const { result } = render();

      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'ok',
        turn_number: 9,
        investigation_turn: 8, // the 2.7.0 channel still answers
        milestones_completed: [],
        case_state: 'investigating',
        progress_made: true,
        attachments_processed: []
      });

      await act(async () => {
        await result.current.handleQuerySubmit('what changed?');
      });

      const conv = useAppStore.getState().conversations['case-123'] as any[];
      const submitted = conv.filter((m) => m.id === 'user-msg-id' || m.id === 'ai-msg-id');
      expect(submitted).toHaveLength(2);
      for (const row of submitted) {
        expect(row.investigation_turn).toBeNull();
        expect(row.turn_number).toBe(9);
      }
    });

    it('leaves the label to the message clock when a server sends none', async () => {
      // A backend older than contract 2.7.0. `null`, not 0 — 0 is a real
      // investigation turn and would print as a turn the case has not reached.
      useAppStore.setState({ conversations: { 'case-123': [] } });
      const { result } = render();

      (api.submitTurn as any).mockResolvedValue({
        agent_response: 'ok',
        turn_number: 1,
        milestones_completed: [],
        case_state: 'inquiry',
        progress_made: false,
        attachments_processed: []
      });

      await act(async () => {
        await result.current.handleQuerySubmit('why is it broken?');
      });

      const conv = useAppStore.getState().conversations['case-123'] as any[];
      for (const row of conv) {
        expect(row.investigation_turn).toBeNull();
        expect(row.turn_number).toBe(1);
      }
    });
  });
});
