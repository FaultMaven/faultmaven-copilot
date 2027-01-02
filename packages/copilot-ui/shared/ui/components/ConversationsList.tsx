import { useState, useEffect, useCallback, useRef } from 'react';
import { UserCase, getUserCases, SIDEBAR_CASE_LIST_QUERY, deleteCase as deleteCaseApi, generateCaseTitle } from '../../../lib/api';
import { ConversationItem } from './ConversationItem';
import LoadingSpinner from './LoadingSpinner';
import { extractErrorMessage } from '../../../lib/errors/http-error';
import { describeWait, CaseArchivedError, CaseArchiveInProgressError, CaseDeleteInProgressError, CaseNotFoundError, CaseWorkInProgressError, CaseDeleteUnavailableError } from '../../../lib/errors/types';
import { ErrorClassifier } from '../../../lib/errors/classifier';
import {
  sanitizeBackendCases,
  validateStateIntegrity,
  isOptimisticId,
  type RealCase
} from '../../../lib/utils/data-integrity';
import { idMappingManager } from '../../../lib/optimistic';
import { selectCaseTitle } from '../../../lib/state/case-title';
import { createLogger } from '../../../lib/utils/logger';
import { CASE_DELETING_NOTICE } from '../../../lib/cases/deleting';
import { CASE_ARCHIVED_TEXT, CASE_ARCHIVE_IN_PROGRESS_TEXT } from '../../../lib/cases/archive';
import { DRIVER_READ_ONLY_NOTICE, isCreatedBy } from '../../../lib/cases/driver';
import { reloadDrivenCaseList } from '../../../lib/state/case-list-reload';
import { forgetCaseHere } from '../../../lib/state/forget-case';
import { getEpoch } from '../../../lib/state/session-epoch';
import { useAppStore } from '../../../lib/state/store';
import { isCaseWriteRefusal, readBackRefusedWrite } from '../../../lib/state/write-refused';

const log = createLogger('ConversationsList');

const COLLAPSED_GROUPS_STORAGE_KEY = 'fm-copilot:collapsedCaseGroups';

/** A load that failed for any reason but a rate limit, whatever the browser's text (#386). */
const LIST_LOAD_FAILED = "Couldn't refresh the list.";

const CASE_GROUP_KEYS = ['pinned', 'active', 'completed'] as const;
type CaseGroupKey = typeof CASE_GROUP_KEYS[number];

const isCaseGroupKey = (value: unknown): value is CaseGroupKey =>
  typeof value === 'string' && (CASE_GROUP_KEYS as readonly string[]).includes(value);

function loadCollapsedGroups(): Set<CaseGroupKey> {
  try {
    const raw = localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter(isCaseGroupKey));
  } catch {
    return new Set();
  }
}

interface ConversationsListProps {
  activeCaseId?: string;
  onCaseSelect?: (caseId: string) => void;
  onSessionSelect?: (sessionId: string) => void; // kept for compatibility
  onNewSession: (sessionId: string) => void;
  conversationTitles?: Record<string, string>;
  hasUnsavedNewChat?: boolean;
  refreshTrigger?: number;
  className?: string;
  onFirstCaseDetected?: () => void;
  onAfterDelete?: (deletedCaseId: string, remaining: Array<{ case_id: string; updated_at?: string; created_at?: string }>) => void;
  onCasesLoaded?: (cases: UserCase[]) => void;
  /**
   * A case's title changed. `source` says who already owns the write, and the
   * handler needs it to decide whether a backend call is still owed:
   *
   * - `'user'`  — the user typed this title here. Nothing has persisted it yet,
   *               so the handler must PUT it (and roll back if that fails).
   * - `'backend'` — the backend generated AND persisted it (POST /title writes
   *               the row itself). Only the store needs updating; a PUT here is
   *               a redundant write that 409s on a terminal case and rolls the
   *               generated title straight back out of the UI (fm#1069).
   */
  onCaseTitleChange?: (caseId: string, newTitle: string, source: 'user' | 'backend') => void;
  pinnedCases?: Set<string>;
  onPinToggle?: (caseId: string) => void;
  /**
   * The signed-in user's id. Every listed case is one this user drives
   * (`access=write`), so each offers rename and title generation, the
   * driver's writes; delete is the CREATOR's (ADR-020 D2) and is offered only
   * on a row this user created.
   */
  currentUserId?: string;
}

export function ConversationsList({
  activeCaseId,
  onCaseSelect,
  onNewSession,
  conversationTitles = {},
  hasUnsavedNewChat = false,
  refreshTrigger = 0,
  className = '',
  onAfterDelete,
  onCasesLoaded,
  onCaseTitleChange,
  pinnedCases = new Set(),
  onPinToggle,
  currentUserId
}: ConversationsListProps) {
  const [cases, setCases] = useState<RealCase[]>([]); // STRICT: Only real cases from backend
  const [loading, setLoading] = useState(true);
  // Two texts, shown together (the notice first): the last load's own error,
  // which stays until a load stores the list or is dismissed, and an action's
  // notice (a failed delete), which goes on its own timer. Kept apart so the
  // timer never edits the list's error, and Retry sits only beside a failed
  // load (#388).
  const [listError, setListError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The one timer of the notice on screen. A new notice replaces it, so an
  // earlier notice's timer never clears a later one, even with the same text.
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showNotice = useCallback((text: string, ms: number) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice(text);
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null;
      setNotice(null);
    }, ms);
  }, []);
  const clearNotice = useCallback(() => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = null;
    setNotice(null);
  }, []);
  useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current); }, []);
  // Until the server's list is stored once, an empty list is not "no cases".
  const [hasLoaded, setHasLoaded] = useState(false);
  // How many server lists were stored: a failed delete's row goes back only
  // over its own optimistic removal, never over a list stored since.
  const listsStored = useRef(0);
  const [titleGenStatus, setTitleGenStatus] = useState<{ message: string; type: 'success' | 'info' | 'error' | '' }>({ message: "", type: "" });

  // Track recently deleted cases to prevent them from reappearing due to backend issues
  const [recentlyDeleted, setRecentlyDeleted] = useState<Set<string>>(new Set());

  const [collapsedGroups, setCollapsedGroups] = useState<Set<CaseGroupKey>>(loadCollapsedGroups);

  const toggleGroupCollapsed = useCallback((groupKey: CaseGroupKey) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey); else next.add(groupKey);
      try {
        localStorage.setItem(COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        // localStorage unavailable (e.g. private mode) — preference stays in-memory only
      }
      return next;
    });
  }, []);

  useEffect(() => { loadCases(); }, []);
  useEffect(() => { if (refreshTrigger > 0) loadCases(); }, [refreshTrigger]);

  // Auto-clear title generation status after 4 seconds
  useEffect(() => {
    if (titleGenStatus.message) {
      const timer = setTimeout(() => {
        setTitleGenStatus({ message: "", type: "" });
      }, 4000);
      return () => clearTimeout(timer);
    }
  }, [titleGenStatus.message]);

  /** True when the server's list was stored; false when the load failed or was rate-limited. */
  const loadCases = async (): Promise<boolean> => {
    try {
      setLoading(true);
      setListError(null);
      // The cases this user DRIVES (ADR-020 D8), never every case they can
      // read: the extension lists what it can write.
      const list = await getUserCases(SIDEBAR_CASE_LIST_QUERY);

      // ✅ PERFORMANCE WIN: Direct object access instead of JSON.stringify
      // JSON.stringify is computationally expensive and unnecessary
      log.debug('Fetched cases from API', {
        count: list?.length || 0
      });

      // DEFENSIVE: Strictly sanitize backend data
      const sanitizedRealCases = sanitizeBackendCases(list || [], 'loadCases');

      // Filter out recently deleted cases (defensive against backend bugs)
      const filteredCases = sanitizedRealCases.filter(c => !recentlyDeleted.has(c.case_id));

      if (filteredCases.length < sanitizedRealCases.length) {
        log.info('Filtered recently deleted cases', {
          received: sanitizedRealCases.length,
          filtered: filteredCases.length,
          removedCount: sanitizedRealCases.length - filteredCases.length
        });
      }

      setCases(filteredCases); // Store only real cases in state
      listsStored.current += 1;
      setHasLoaded(true);

      log.debug('Backend cases stored in state', { count: filteredCases.length });

      // ARCHITECTURAL FIX: Notify parent with ONLY real backend cases (no optimistic contamination)
      onCasesLoaded?.(sanitizedRealCases);
      return true;
    } catch (err: any) {
      log.error('Failed to load cases', err);

      // Special handling for rate limit errors - don't spam retries
      if (err.name === 'RateLimitError' || err.status === 429) {
        const retryAfter = err.retryAfter || 60;
        log.warn('Rate limited', { retryAfter });
        // Same renderer as the rate-limit toast: an hourly window read
        // "wait 3600 seconds" here while the toast said "about 60 minutes".
        setListError(`Rate limit reached. Please wait ${describeWait(retryAfter * 1000)} before refreshing.`);

        // Don't clear cases on rate limit - keep showing existing data
        // onCasesLoaded?.([]) - DON'T notify parent, keep existing state
      } else {
        // Any other failure keeps the list too, whatever the browser's text
        // (#386): the cases are still there, only this refresh failed.
        setListError(LIST_LOAD_FAILED);
      }
      return false;
    } finally {
      setLoading(false);
    }
  };

  const getCaseTitle = (c: UserCase): string =>
    // Precedence lives in one place (`selectCaseTitle`): store title > backend
    // title > fallback. The store (`conversationTitles`) is the single, synchronously
    // updated client source, so this never reverts one case's title while renaming
    // another.
    selectCaseTitle({ store: conversationTitles?.[c.case_id], backend: c.title }, 'Untitled Case');

  const handleRenameCase = async (caseId: string, newTitle: string) => {
    const title = (newTitle || '').trim();
    if (!title) return;

    log.info('Case title renamed', { caseId, newTitle: title });

    // Notify parent — it owns the optimistic store write (conversationTitles +
    // titleSources) AND the backend sync/rollback (SidePanelApp.onCaseTitleChange).
    // The store is authoritative and read first, so there is no separate local copy.
    onCaseTitleChange?.(caseId, title, 'user');
  };

  const handleGenerateTitle = async (caseId: string) => {
    const epoch = getEpoch();
    // Optimistic ids resolve to the real id: the API call and a refusal's
    // read-back both name the real case.
    const resolvedCaseId = isOptimisticId(caseId) ? idMappingManager.getRealId(caseId) || caseId : caseId;
    try {
      log.info('Generating smart title', {
        caseId: resolvedCaseId,
        isOptimistic: isOptimisticId(caseId)
      });

      const { title, source } = await generateCaseTitle(resolvedCaseId, { max_words: 8 });
      if (epoch !== getEpoch()) return useAppStore.getState().triggerRefreshSessions(); // Whoever is here now reads their own list.

      const newTitle = (title || '').trim();
      if (!newTitle) {
        log.debug('Smart title generation returned empty', { reason: 'insufficient_context' });
        setTitleGenStatus({ message: "More conversation needed for a meaningful title", type: "info" });
        return;
      }

      // ✅ SENTRY BREADCRUMB: This info log will be attached to error reports
      log.info('Smart title generated', { caseId, source });

      // POST /title generated AND persisted the row. Mirror it into the store
      // only — the PUT the parent used to issue here was not harmless: on a
      // terminal case it hits `require_case_not_terminal` and comes back 409,
      // and the parent's failure path then rolls the freshly generated title
      // back out of the UI and shows an error for a write that had already
      // succeeded (fm#1069).
      onCaseTitleChange?.(caseId, newTitle, 'backend');

      // Show different messages based on whether title was newly generated or already existed
      if (source === 'existing') {
        setTitleGenStatus({ message: "Title set previously", type: "info" });
      } else {
        setTitleGenStatus({ message: "Title generated successfully", type: "success" });
      }
    } catch (e: any) {
      const errorMessage = e?.message || 'Title generation failed';
      log.warn('Smart title generation failed', { error: errorMessage, caseId });

      const refusal = ErrorClassifier.classify(e);
      // A delete of the case is running: handled as the turn hooks handle it.
      // The read-back shows the case read-only, or closes it once it is gone.
      if (refusal instanceof CaseDeleteInProgressError) {
        if (epoch !== getEpoch()) return;
        void useAppStore.getState().refreshActiveCase(resolvedCaseId);
        void reloadDrivenCaseList(epoch);
        setTitleGenStatus({ message: CASE_DELETING_NOTICE, type: 'info' });
        return;
      }

      if (refusal instanceof CaseArchivedError || refusal instanceof CaseArchiveInProgressError) {
        const archived = refusal instanceof CaseArchivedError;
        if (archived && epoch === getEpoch()) void useAppStore.getState().caseRefusedAsArchived(resolvedCaseId);
        setTitleGenStatus({ message: archived ? CASE_ARCHIVED_TEXT : CASE_ARCHIVE_IN_PROGRESS_TEXT, type: 'info' });
        return;
      }

      // A 403 or 404: the case is gone, or another account drives it (#384,
      // faultmaven#2806). Only its row says which, and acts on it (the case
      // closes, or leaves the list); the status says what was found.
      if (isCaseWriteRefusal(e, refusal)) {
        const reading = await readBackRefusedWrite(resolvedCaseId, epoch);
        if (reading === 'gone' || reading === 'driven_by_other') {
          setTitleGenStatus({
            message: reading === 'gone' ? CaseNotFoundError.USER_MESSAGE : DRIVER_READ_ONLY_NOTICE,
            type: 'info',
          });
          return;
        }
      }

      // Display the exact backend error message to user (no interpretation)
      // Backend handles validation and provides user-friendly messages
      setTitleGenStatus({
        message: errorMessage,  // Show backend message as-is
        type: "info"  // Treat backend validation messages as info, not errors
      });
    }
  };

  const handleDeleteCase = async (caseId: string) => {
    const epoch = getEpoch();
    // The row removed optimistically, and its place. A failed or refused delete
    // re-inserts it (only it, never twice) unless a server list stored since
    // has already said whether it is listed.
    const at = cases.findIndex(c => c.case_id === caseId);
    const removed = at >= 0 ? cases[at] : undefined;
    const storedBefore = listsStored.current;
    const reinsert = () => removed && listsStored.current === storedBefore && setCases(prev =>
      (prev.some(c => c.case_id === caseId) ? prev : [...prev.slice(0, at), removed, ...prev.slice(at)]));
    // Reloads, then shows `message`. A reload that did not store the list keeps
    // its own error, shown after the message; after 5 s only the message goes.
    const reloadAndSay = async (message: string): Promise<boolean> => {
      let listed = false;
      try {
        listed = await loadCases();
      } catch (err) {
        log.warn('Failed to refresh cases after a failed delete', { error: err });
      }
      showNotice(message, 5000);
      return listed;
    };
    try {
      // Optimistically remove from UI immediately for better UX
      setCases(prev => prev.filter(c => c.case_id !== caseId));

      log.info('Deleting case', { caseId });

      await deleteCaseApi(caseId);
      if (epoch !== getEpoch()) return useAppStore.getState().triggerRefreshSessions(); // And nothing is opened in their page.

      // Success - case deleted
      log.info('Case deleted successfully', { caseId });
      forgetCaseHere(caseId, 'deleted');

      // Add to recently deleted set to prevent it from reappearing if backend is slow to update
      setRecentlyDeleted(prev => new Set(prev).add(caseId));

      // Auto-clear from recentlyDeleted after 5 seconds
      setTimeout(() => {
        setRecentlyDeleted(prev => {
          const newSet = new Set(prev);
          newSet.delete(caseId);
          log.debug('Auto-cleared from deletion filter', { caseId });
          return newSet;
        });
      }, 5000);

      // Notify parent and handle navigation
      const remaining = cases.filter(c => c.case_id !== caseId);
      try {
        if (onAfterDelete) {
          onAfterDelete(caseId, remaining);
        }
      } catch (err) {
        log.warn('onAfterDelete callback failed', { error: err, caseId });
      }

      // If we deleted the active case, auto-switch to most recent remaining; else start new
      try {
        if (activeCaseId && activeCaseId === caseId) {
          const sorted = [...remaining].sort((a,b) => new Date(b.updated_at || b.created_at || 0).getTime() - new Date(a.updated_at || a.created_at || 0).getTime());
          const next = sorted[0];
          if (next && next.case_id) {
            log.info('Auto-switching to next case after delete', { nextCaseId: next.case_id });
            if (onCaseSelect) {
              onCaseSelect(next.case_id);
            }
          } else {
            log.info('No remaining cases, starting new session');
            if (onNewSession) {
              onNewSession('');
            }
          }
        }
      } catch (err) {
        log.warn('Navigation after delete failed', { error: err, caseId });
      }

      // Refresh from server to ensure list reflects backend state
      try {
        await loadCases();
      } catch (err) {
        log.warn('Failed to refresh cases after delete', { error: err });
      }
    } catch (e: unknown) {
      // The delete's own refusals (contract 14.14.0) cleared nothing, so the
      // case still exists: re-insert its row before the reload, so it shows
      // meanwhile, and say why.
      const refusal = ErrorClassifier.classify(e);
      if (refusal instanceof CaseWorkInProgressError || refusal instanceof CaseDeleteUnavailableError) {
        log.warn('Case deletion refused; the case is kept', { caseId, refusal: refusal.name });
        reinsert();
        await reloadAndSay(`${refusal.userMessage} ${refusal.userAction}`);
        return;
      }

      // Any other failure: the reload reads the server's list (`deleteCase`
      // drops the cached page whatever the answer), so a list it stores says
      // whether the case is still there; one that did not store the list puts
      // the row back.
      const errorMessage = extractErrorMessage(e);
      log.error('Case deletion failed', { caseId, error: errorMessage });
      if (!(await reloadAndSay(`Failed to delete case: ${errorMessage}`))) reinsert();
    }
  };

  const groupCasesByState = (items: UserCase[]) => {
    const groups = {
      pinned: [] as UserCase[],
      active: [] as UserCase[],
      completed: [] as UserCase[],
    };

    const sortByRecent = (a: UserCase, b: UserCase) =>
      new Date(b.updated_at || b.created_at || 0).getTime() -
      new Date(a.updated_at || a.created_at || 0).getTime();

    items.filter(c => c && c.case_id).forEach(c => {
      if (pinnedCases.has(c.case_id)) {
        groups.pinned.push(c);
        return;
      }

      const status = c.state || 'inquiry';
      if (status === 'resolved' || status === 'closed') groups.completed.push(c);
      else groups.active.push(c); // inquiry + investigating
    });

    // Sort each group by most recent first
    groups.pinned.sort(sortByRecent);
    groups.active.sort(sortByRecent);
    groups.completed.sort(sortByRecent);

    return groups;
  };

  const handlePinToggle = (caseId: string) => {
    onPinToggle?.(caseId);
  };

  const renderCaseGroup = (groupKey: CaseGroupKey, title: string, items: UserCase[]) => {
    if (items.length === 0) return null;
    const isCollapsed = collapsedGroups.has(groupKey);
    const panelId = `case-group-${groupKey}`;
    const headerId = `case-group-${groupKey}-header`;
    return (
      <div key={groupKey}>
        <h3 id={headerId} className="m-0">
          <button
            type="button"
            onClick={() => toggleGroupCollapsed(groupKey)}
            aria-expanded={!isCollapsed}
            aria-controls={panelId}
            className="w-full flex items-center justify-between gap-2 px-3 py-0.5 text-xs font-semibold text-fm-text-tertiary uppercase tracking-wider hover:text-fm-text-primary transition-colors select-none"
          >
            <span className="flex items-center gap-1.5 min-w-0">
              <svg
                className={`w-3 h-3 flex-shrink-0 transition-transform ${isCollapsed ? '-rotate-90' : ''}`}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
              </svg>
              <span className="truncate">{title}</span>
            </span>
            <span className="text-[10px] font-medium text-fm-text-tertiary/70 normal-case tracking-normal flex-shrink-0">
              {items.length}
            </span>
          </button>
        </h3>
        {!isCollapsed && (
          <div id={panelId} role="region" aria-labelledby={headerId}>
            {items.map((c) => {
              // Every row came from `access=write` (or its cache slot), so the
              // user drives it: rename and title generation, the driver's
              // writes, are always offered. Delete is the creator's.
              const creator = isCreatedBy(c, currentUserId);
              return (
              <ConversationItem
                key={c.case_id}
                session={{ session_id: c.case_id, created_at: c.created_at || '', status: 'active', last_activity: c.updated_at || '', metadata: {} } as any}
                title={getCaseTitle(c)}
                isActive={Boolean(activeCaseId && c.case_id === activeCaseId)}
                isUnsavedNew={false}
                isPinned={pinnedCases.has(c.case_id)}
                onSelect={(id) => onCaseSelect && onCaseSelect(id)}
                onDelete={creator ? (id) => handleDeleteCase(id) : undefined}
                onRename={(id, t) => handleRenameCase(id, t)}
                onGenerateTitle={(id) => handleGenerateTitle(id)}
                onPin={onPinToggle ? () => handlePinToggle(c.case_id) : undefined}
              />
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const mergedCases = cases;

  // VALIDATION: Check state integrity
  const currentState = {
    conversations: undefined, // We don't have access to this here, but could be passed down
    conversationTitles
  };
  validateStateIntegrity(currentState, 'ConversationsList');

  if (loading && mergedCases.length === 0) {
    return (
      <div className={`flex flex-col min-h-0 ${className}`}>
        <div className="flex-1 flex items-center justify-center">
          <LoadingSpinner size="sm" />
        </div>
      </div>
    );
  }

  const caseGroups = groupCasesByState(mergedCases);

  return (
    <div className={`flex flex-col min-h-0 ${className}`}>
      {(notice || listError) && (
        <div className="flex-shrink-0 p-3 mx-3 mt-2 bg-fm-critical-bg border border-fm-critical-border rounded-lg">
          <p className="text-xs text-fm-critical">{[notice, listError].filter(Boolean).join(' ')}</p>
          <div className="mt-1 flex gap-3">
            {/* A failed load is the one error a new load can clear (#388). */}
            {listError === LIST_LOAD_FAILED && (
              <button type="button" onClick={() => { void loadCases(); }} className="text-xs text-fm-critical hover:text-fm-text-primary underline">Retry</button>
            )}
            {/* Before a list is stored, dismissing would leave a blank sidebar: the error is all there is. */}
            {hasLoaded && (
              <button type="button" onClick={() => { clearNotice(); setListError(null); }} className="text-xs text-fm-critical hover:text-fm-text-primary underline">Dismiss</button>
            )}
          </div>
        </div>
      )}

      {titleGenStatus.message && (
        <div className={`flex-shrink-0 p-2 mx-3 mt-2 border rounded-lg ${
          titleGenStatus.type === "error"
            ? "bg-fm-critical-bg border-fm-critical-border text-fm-critical"
            : titleGenStatus.type === "success"
            ? "bg-fm-success-bg border-fm-success-border text-fm-success"
            : "bg-fm-accent-soft border-fm-accent-border text-fm-accent"
        }`}>
          <p className="text-xs">{titleGenStatus.message}</p>
        </div>
      )}

      <div className="flex-1 overflow-y-auto min-h-0">
        {hasUnsavedNewChat && (() => {
          const now = new Date();
          const yy = String(now.getFullYear()).slice(2);
          const mm = String(now.getMonth() + 1).padStart(2, '0');
          const dd = String(now.getDate()).padStart(2, '0');
          return (
            <div className="space-y-1 pb-2">
              <ConversationItem
                key="__new_chat__"
                session={{ session_id: 'new', created_at: now.toISOString(), status: 'active', last_activity: now.toISOString(), metadata: {} } as any}
                title={`Case-${yy}${mm}${dd}-?`}
                isActive={!activeCaseId}
                isUnsavedNew={true}
                onSelect={() => onNewSession('')}
                onDelete={undefined}
                onRename={undefined}
              />
            </div>
          );
        })()}

        {mergedCases.length === 0 && hasLoaded ? (
          <div className="text-center py-8 px-4">
            <p className="text-sm text-fm-text-tertiary mb-3">No cases yet</p>
            <p className="text-xs text-fm-text-secondary">{`Click "New Case" to start your first case`}</p>
          </div>
        ) : (
          <div className="space-y-3 pb-6">
            {renderCaseGroup('pinned', 'Pinned', caseGroups.pinned)}
            {renderCaseGroup('active', 'Active', caseGroups.active)}
            {renderCaseGroup('completed', 'Completed', caseGroups.completed)}
          </div>
        )}
      </div>
    </div>
  );
}

export default ConversationsList;
