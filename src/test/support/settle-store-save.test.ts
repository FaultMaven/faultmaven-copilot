import { afterEach, beforeEach, describe, expect, it, TestRunner, vi } from 'vitest';
import { forgetClaim, writeOnlyFor } from '@faultmaven/copilot-ui/lib/owned-storage';
import { clearSessionEnding, markSessionEnding } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { settleStoreSave } from './settle-store-save';

const storageSet = (globalThis as any).browser.storage.local.set as ReturnType<typeof vi.fn>;
const savedTitles = () =>
  storageSet.mock.calls.map(([items]) => items.conversationTitles).filter(Boolean);

const changeStore = (title: string) =>
  useAppStore.setState({ conversationTitles: { 'case-1': title } });

describe('settling the store save when a test file ends', () => {
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Left on through the call: a file that ends under fake timers must not stall it.
    vi.useFakeTimers();
    forgetClaim();
    storageSet.mockClear();
    logged = vi.spyOn(console, 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    clearSessionEnding();
    logged.mockRestore();
  });

  it('writes and logs the pending save before it returns, and nothing after', async () => {
    changeStore('flushed');
    await settleStoreSave();

    expect(savedTitles()).toEqual([{ 'case-1': 'flushed' }]);
    const loggedByReturn = logged.mock.calls.length;
    expect(loggedByReturn).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(1200);
    expect(savedTitles()).toEqual([{ 'case-1': 'flushed' }]);
    expect(logged).toHaveBeenCalledTimes(loggedByReturn);
  });

  it('in a page that has claimed the store: leaves the record, and no save scheduled again', async () => {
    writeOnlyFor('u1');
    changeStore('left');
    await settleStoreSave();
    expect(storageSet.mock.calls.map(([items]) => Object.keys(items))).toEqual([['faultmaven_unload_record']]);
    const loggedByReturn = logged.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2200);
    expect(storageSet).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledTimes(loggedByReturn);
  });

  it('drops the pending save while a session ends', async () => {
    changeStore('dropped');
    markSessionEnding();
    await settleStoreSave();
    // Ended only for the call: a save left pending would now be written.
    clearSessionEnding();

    await vi.advanceTimersByTimeAsync(1200);
    expect(storageSet).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it('is an afterAll of every test file, through the shared setup', async ({ task }) => {
    changeStore('hooked');
    // This file registers no afterAll, so these are the setup's.
    for (const hook of TestRunner.getSuiteHooks(task.file).afterAll) await hook(task.file);

    expect(savedTitles()).toEqual([{ 'case-1': 'hooked' }]);
  });
});
