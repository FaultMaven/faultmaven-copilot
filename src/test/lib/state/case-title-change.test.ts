import { describe, it, expect, vi } from 'vitest';
import { applyCaseTitleChange, type CaseTitleChangeDeps } from '@faultmaven/copilot-ui/lib/state/case-title-change';
import { CaseNotFoundError, CaseTerminalError } from '@faultmaven/copilot-ui/lib/errors/types';

/** The error `authenticatedFetch` throws for a non-OK response, as `updateCaseTitle` lets it through. */
function http409(code?: string): Error {
  const error = new Error('Case is closed') as Error & { status: number; headers?: Record<string, string> };
  error.name = 'HTTPError';
  error.status = 409;
  if (code) error.headers = { 'x-error-code': code };
  return error;
}

/**
 * fm#1069, second failure: clicking "Generate title" showed a 409 and reverted.
 *
 * `POST /cases/{id}/title` persists the row itself, so the client also PUTting the
 * returned value was a redundant second write — and on a terminal case the backend
 * refuses writes with 409 (`require_case_not_terminal`). The failure path then
 * rolled the generated title back out of the UI and raised an error toast for a
 * change that had already succeeded.
 */

function makeDeps(overrides: Partial<CaseTitleChangeDeps> = {}) {
  const store = {
    conversationTitles: {} as Record<string, string>,
    titleSources: {} as Record<string, 'user' | 'backend' | 'system'>
  };

  const deps: CaseTitleChangeDeps = {
    readStore: () => store,
    setConversationTitles: (updater) => {
      store.conversationTitles = updater(store.conversationTitles);
    },
    setTitleSources: (updater) => {
      store.titleSources = updater(store.titleSources);
    },
    persistTitle: vi.fn().mockResolvedValue(undefined),
    onPersistError: vi.fn(),
    refreshCase: vi.fn(),
    readBackRefusal: vi.fn().mockResolvedValue('unexplained'),
    ...overrides
  };

  return { deps, store };
}

describe('applyCaseTitleChange', () => {
  describe("source 'backend' — already persisted by POST /title", () => {
    it('updates the store WITHOUT a second write to the backend', async () => {
      const { deps, store } = makeDeps();

      await applyCaseTitleChange('case-1', 'Postgres pool exhaustion', 'backend', deps);

      expect(store.conversationTitles['case-1']).toBe('Postgres pool exhaustion');
      expect(store.titleSources['case-1']).toBe('backend');
      expect(deps.persistTitle).not.toHaveBeenCalled();
    });

    it('keeps the generated title even when a PUT would have 409ed', async () => {
      // The exact terminal-case shape: any PUT here comes back 409. Since none is
      // sent, the title stands and no error reaches the user.
      const persistTitle = vi.fn().mockRejectedValue(new Error('409 Conflict'));
      const { deps, store } = makeDeps({ persistTitle });

      await applyCaseTitleChange('case-1', 'Checkout 502s after v2.1.3', 'backend', deps);

      expect(store.conversationTitles['case-1']).toBe('Checkout 502s after v2.1.3');
      expect(deps.onPersistError).not.toHaveBeenCalled();
    });
  });

  describe("source 'user' — the client is the origin", () => {
    it('persists the title the user typed', async () => {
      const { deps, store } = makeDeps();

      await applyCaseTitleChange('case-1', 'My own name for this', 'user', deps);

      expect(deps.persistTitle).toHaveBeenCalledWith('case-1', 'My own name for this');
      expect(store.conversationTitles['case-1']).toBe('My own name for this');
      expect(store.titleSources['case-1']).toBe('user');
    });

    it('rolls both maps back to their exact prior values when the write fails', async () => {
      const persistTitle = vi.fn().mockRejectedValue(new Error('boom'));
      const { deps, store } = makeDeps({ persistTitle });
      store.conversationTitles['case-1'] = 'Prior title';
      store.titleSources['case-1'] = 'backend';

      await applyCaseTitleChange('case-1', 'Attempted rename', 'user', deps);

      expect(store.conversationTitles['case-1']).toBe('Prior title');
      expect(store.titleSources['case-1']).toBe('backend');
      expect(deps.onPersistError).toHaveBeenCalled();
    });

    it('removes the keys entirely when there was nothing there before', async () => {
      // Restoring `undefined` as a value rather than deleting the key would leave
      // `conversationTitles[caseId]` present-but-undefined, which reads as "the
      // store has an entry" to anything checking membership.
      const persistTitle = vi.fn().mockRejectedValue(new Error('boom'));
      const { deps, store } = makeDeps({ persistTitle });

      await applyCaseTitleChange('case-1', 'Attempted rename', 'user', deps);

      expect('case-1' in store.conversationTitles).toBe(false);
      expect('case-1' in store.titleSources).toBe(false);
    });

    it('409 CASE_TERMINAL: shows the CaseTerminalError, refreshes the case, rolls back', async () => {
      const persistTitle = vi.fn().mockRejectedValue(http409('CASE_TERMINAL'));
      const { deps, store } = makeDeps({ persistTitle });
      store.conversationTitles['case-1'] = 'Prior title';

      await applyCaseTitleChange('case-1', 'Attempted rename', 'user', deps);

      expect(deps.onPersistError).toHaveBeenCalledTimes(1);
      const shown = vi.mocked(deps.onPersistError).mock.calls[0][0];
      expect(shown).toBeInstanceOf(CaseTerminalError);
      expect((shown as CaseTerminalError).recovery).toBe('graceful_degradation');
      expect(deps.refreshCase).toHaveBeenCalledWith('case-1', false);
      // Nothing was saved.
      expect(store.conversationTitles['case-1']).toBe('Prior title');
    });

    it('any other failure (an unlabelled 409 included) keeps today\'s path: raw error, no refresh', async () => {
      const raw = http409();
      const persistTitle = vi.fn().mockRejectedValue(raw);
      const { deps } = makeDeps({ persistTitle });

      await applyCaseTitleChange('case-1', 'Attempted rename', 'user', deps);

      expect(deps.onPersistError).toHaveBeenCalledWith(raw);
      expect(deps.refreshCase).not.toHaveBeenCalled();
    });
  });

  // #384, faultmaven#2806: a 404 or a 403 on the PUT is a case that is gone or
  // one another account drives; a core before #2806 sends both as an unlabelled
  // 404, so only the row read back can tell them apart.
  describe("a refused rename is read back", () => {
    const failure = (status: number, code?: string) =>
      Object.assign(new Error('Case not found or access denied'), { status, ...(code ? { headers: { 'x-error-code': code } } : {}) });

    it.each([
      { refusal: 'an unlabelled 404', error: failure(404) },
      { refusal: '404 CASE_NOT_FOUND', error: failure(404, 'CASE_NOT_FOUND') },
      { refusal: '403 CASE_NOT_DRIVER', error: failure(403, 'CASE_NOT_DRIVER') },
    ])('$refusal: rolled back, read back, and the toast says what the row found', async ({ error }) => {
      for (const [reading, expected] of [
        ['gone', (e: unknown) => expect(e).toBeInstanceOf(CaseNotFoundError)],
        ['driven_by_other', (e: unknown) => expect((e as Error).message).toBe("Only the case's driver can add to it.")],
        ['unexplained', (e: unknown) => expect(e).toBe(error)],
      ] as const) {
        const readBackRefusal = vi.fn().mockResolvedValue(reading);
        const { deps, store } = makeDeps({ persistTitle: vi.fn().mockRejectedValue(error), readBackRefusal });
        store.conversationTitles['case-1'] = 'Before';

        await applyCaseTitleChange('case-1', 'After', 'user', deps);

        expect(store.conversationTitles['case-1']).toBe('Before');
        expect(readBackRefusal).toHaveBeenCalledWith('case-1');
        expect(deps.onPersistError).toHaveBeenCalledTimes(1);
        expected((deps.onPersistError as ReturnType<typeof vi.fn>).mock.calls[0][0]);
        expect(deps.refreshCase).not.toHaveBeenCalled();
      }
    });

    it('a 404 for something else (labelled otherwise) and a 500 are not read back', async () => {
      for (const error of [failure(404, 'DOCUMENT_NOT_FOUND'), failure(500)]) {
        const { deps } = makeDeps({ persistTitle: vi.fn().mockRejectedValue(error) });
        await applyCaseTitleChange('case-1', 'After', 'user', deps);
        expect(deps.readBackRefusal).not.toHaveBeenCalled();
        expect(deps.onPersistError).toHaveBeenCalledWith(error);
      }
    });
  });
});
