/**
 * The key a lazy case-create is sent under (faultmaven#3227). A resend of a
 * create that may have committed carries the key it was sent with, or the server
 * makes a second case; a key never outlives the new chat it was made for.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useMessageSubmission } from '@faultmaven/copilot-ui/shared/ui/hooks/useMessageSubmission';
import { useDataUpload } from '@faultmaven/copilot-ui/shared/ui/hooks/useDataUpload';
import * as api from '@faultmaven/copilot-ui/lib/api';
import { useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { bumpEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { idMappingManager, pendingOpsManager } from '@faultmaven/copilot-ui/lib/optimistic';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { createStubHost, hostWrapper } from '../support/host';

vi.mock('@faultmaven/copilot-ui/lib/api', () => ({
  submitTurn: vi.fn(), createCase: vi.fn(), getCase: vi.fn(), getCaseConversation: vi.fn(),
}));
const showError = vi.fn();
vi.mock('@faultmaven/copilot-ui/lib/errors', () => ({
  useError: () => ({ showError, dismissError: vi.fn() }),
}));
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const createCase = vi.mocked(api.createCase);
const refusal = (status: number, code?: string) =>
  Object.assign(new Error('refused'), { status, ...(code ? { headers: { 'x-error-code': code } } : {}) });
const inProgress = () => refusal(409, 'IDEMPOTENCY_REQUEST_IN_PROGRESS');
const gateway = () => refusal(504);
const offline = () => new TypeError('Failed to fetch');
const created = (id = 'case-new') => ({ case_id: id, title: 'Case-261227-1', state: 'inquiry' }) as never;
const keys = () => createCase.mock.calls.map(([, options]) => options?.idempotencyKey);
const newChat = () => act(() => useAppStore.setState({ activeCaseId: null, activeCase: null, hasUnsavedNewChat: true } as never));
const openCase = () => act(() => useAppStore.getState().handleCaseSelect('case-b'));

let stub: ReturnType<typeof createStubHost>;
const mounts = {
  message: () => {
    const { result } = renderHook(() => useMessageSubmission(), { wrapper: hostWrapper(stub.host) });
    return () => result.current.handleQuerySubmit('the API is returning 502s') as Promise<unknown>;
  },
  upload: () => {
    const { result } = renderHook(() => useDataUpload(), { wrapper: hostWrapper(stub.host) });
    const files = [new File(['ERROR x'], 'app.log', { type: 'text/plain' })];
    return () => result.current.handleTurnSubmit({ query: 'read this log', files, inputType: 'file' }) as Promise<unknown>;
  },
};
/** Sends, and runs out every automatic retry. */
async function run(send: () => Promise<unknown>) {
  let outcome: unknown;
  await act(async () => {
    const sending = send().then((o) => { outcome = o; });
    await vi.advanceTimersByTimeAsync(10_000);
    await sending;
  });
  return outcome;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  createCase.mockReset();
  bumpEpoch(); // no key held by an earlier test
  stub = createStubHost();
  setHostStore(stub.store);
  pendingOpsManager.clear();
  idMappingManager.clear();
  useAppStore.setState({ sessionId: 's1', activeCaseId: null, activeCase: null, hasUnsavedNewChat: true,
    conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: new Set() } as never);
  vi.mocked(api.submitTurn).mockResolvedValue({ agent_response: 'ok', turn_number: 1, milestones_completed: [],
    case_state: 'inquiry', progress_made: true, attachments_processed: [] } as never);
  vi.mocked(api.getCase).mockRejectedValue(new Error('not read'));
  vi.mocked(api.getCaseConversation).mockRejectedValue(new Error('not read'));
});
afterEach(() => vi.useRealTimers());

describe.each([
  { path: 'message' as const, other: 'upload' as const, lead: 'Your message was not sent.' },
  { path: 'upload' as const, other: 'message' as const, lead: 'Your message and 1 file (app.log) were not sent.' },
])('the key of a create on the $path path', ({ path, other, lead }) => {
  it('refused as in progress: told once, the list reloaded once, and the resend carries the key', async () => {
    createCase.mockRejectedValueOnce(inProgress()).mockResolvedValueOnce(created());
    const send = mounts[path]();
    const reloads = useAppStore.getState().refreshSessions;

    expect(await run(send)).toMatchObject({ sent: false });
    expect(createCase).toHaveBeenCalledTimes(1);
    expect(showError).toHaveBeenCalledTimes(1);
    expect(showError.mock.calls[0][0].userMessage).toBe(
      `${lead} An earlier try may still be running on the server. Your input is still in the message box.`);
    expect(useAppStore.getState()).toMatchObject({ activeCaseId: null, hasUnsavedNewChat: true, refreshSessions: reloads + 1 });

    await run(send);
    expect(keys()[1]).toBe(keys()[0]);
    expect(api.submitTurn).toHaveBeenCalledTimes(1);
  });

  it('kept after a network failure, and across a later definite one', async () => {
    createCase.mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline())
      .mockRejectedValueOnce(refusal(500)).mockResolvedValueOnce(created());
    const send = mounts[path]();
    const reloads = useAppStore.getState().refreshSessions;
    await run(send);
    expect(useAppStore.getState().refreshSessions).toBe(reloads);
    await run(send);
    await run(send);
    expect(keys()).toHaveLength(5);
    expect(new Set(keys()).size).toBe(1);
  });

  it('kept when one attempt was ambiguous and the last one was not', async () => {
    createCase.mockRejectedValueOnce(offline()).mockRejectedValueOnce(refusal(500)).mockResolvedValueOnce(created());
    const send = mounts[path]();
    await run(send);
    await run(send);
    expect(new Set(keys()).size).toBe(1);
  });

  it.each([
    { on: 'a definite failure', fail: () => refusal(500), then: () => {} },
    { on: 'a session change', fail: gateway, then: () => { bumpEpoch(); } },
    { on: 'opening a case', fail: gateway, then: () => { openCase(); newChat(); } },
  ])('dropped on $on', async ({ fail, then }) => {
    createCase.mockRejectedValueOnce(fail()).mockResolvedValueOnce(created());
    const send = mounts[path]();
    await run(send);
    then();
    await run(send);
    expect(keys()).toHaveLength(2);
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it('dropped when the server says the key was reused, though an attempt was ambiguous', async () => {
    createCase.mockRejectedValueOnce(offline()).mockRejectedValueOnce(refusal(409, 'IDEMPOTENCY_KEY_REUSE'))
      .mockResolvedValueOnce(created());
    const send = mounts[path]();
    await run(send);
    await run(send);
    expect(keys()[1]).toBe(keys()[0]);
    expect(keys()[2]).not.toBe(keys()[0]);
  });

  it('never shared with the other path, and dropped when the other path creates the case', async () => {
    createCase.mockRejectedValueOnce(gateway()).mockResolvedValueOnce(created()).mockResolvedValueOnce(created('case-2'));
    const send = mounts[path]();
    await run(send);
    await run(mounts[other]());
    newChat();
    await run(send);
    expect(new Set(keys()).size).toBe(3);
  });

  it('a case opened while the create is in flight drops it, and the failure does not put it back', async () => {
    let fail!: (e: unknown) => void;
    createCase.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; })).mockResolvedValueOnce(created());
    const send = mounts[path]();
    let first!: Promise<unknown>;
    await act(async () => { first = send(); await vi.advanceTimersByTimeAsync(0); });
    openCase();
    await act(async () => { fail(gateway()); await first; });
    newChat();
    await run(send);
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it('a panel mounted again on a new chat does not take the key of a create still in flight', async () => {
    let land!: (row: never) => void;
    createCase.mockImplementationOnce(() => new Promise((resolve) => { land = resolve; })).mockResolvedValueOnce(created('case-2'));
    const send = mounts[path]();
    let first!: Promise<unknown>;
    await act(async () => { first = send(); await vi.advanceTimersByTimeAsync(0); });
    newChat();
    await run(mounts[path]());
    expect(keys()[1]).not.toBe(keys()[0]);
    await act(async () => { land(created()); await first; });
  });
});
