// src/shared/ui/CopilotPanel.tsx
/**
 * The Copilot panel: everything a signed-in user sees, and nothing about how
 * they came to be signed in.
 *
 * This was `SidePanelApp`, which owned the first-run screen and the sign-in
 * screen as well. Those are not shared: each host reaches them by its own route
 * — the extension through its options page and OAuth flow, the Dashboard
 * through the session it already holds — so they now live in the host's own
 * entry point, above this boundary.
 *
 * What that buys is not tidiness. `host` carries a non-nullable `HostSession`,
 * so there is no value this component can be called with that lacks a signed-in
 * user, and therefore no state in which it could render a sign-in screen. The
 * invariant is carried by the type rather than by a branch someone maintains.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { CaseNotFoundError, ErrorHandlerProvider, useErrorHandler, useError } from "../../lib/errors";
import { ToastContainer } from "./components/Toast";
import { ErrorModal } from "./components/ErrorModal";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { LoadingScreen } from "./components/LoadingScreen";
import { ErrorScreen } from "./components/ErrorScreen";
import DocumentDetailsModal from "./components/DocumentDetailsModal";
import { PersistenceManager } from "../../lib/utils/persistence-manager";
import { CaseSnapshot, isCaseTransition } from "../../lib/state/case-reconcile";
import { applyCaseTitleChange } from "../../lib/state/case-title-change";
import { titleChangeDeps } from "../../lib/state/case-title-deps";
import { idMappingManager, pendingOpsManager } from "../../lib/optimistic";
import { bumpEpoch, getEpoch } from "../../lib/state/session-epoch";
import { CASE_DELETING_NOTICE } from "../../lib/cases/deleting";
import { CASE_ARCHIVED_TEXT, caseArchivedNotice } from "../../lib/cases/archive";
import { DRIVER_READ_ONLY_NOTICE } from "../../lib/cases/driver";
import type { UserFacingError } from "../../lib/errors/types";
import { createLogger } from "../../lib/utils/logger";
import { notifyCaseChanged } from "./hooks/case-changed";
import { getKnowledgeDocument } from "../../lib/api";
import { useAppStore, debouncedPersist, saveNow } from "../../lib/state/store";
import { SignedInElsewhereError } from "../../lib/stored-data";
import { openCaseArchived, realCaseId } from "../../lib/state/slices/cases-slice";
import { queryClient } from "../../lib/api/query-client";
import { HostAdapterProvider, useHost } from "../host";
import type { HostUser, WiredHost } from "../host";

const log = createLogger('SidePanelApp');

// Layouts
import { CollapsibleNavigation, ContentArea } from "./layouts";

// Hooks
import { useSessionManagement } from "./hooks/useSessionManagement";
import { useCaseManagement } from "./hooks/useCaseManagement";
import { useDataRecovery } from "./hooks/useDataRecovery";
import { usePendingOperations } from "./hooks/usePendingOperations";
import { useMessageSubmission } from "./hooks/useMessageSubmission";
import { useDataUpload } from "./hooks/useDataUpload";
import { HostSaysArchived } from "./hooks/useOpenCaseArchived";

/**
 * What the panel should be showing when it appears.
 *
 * A host knows why it mounted the panel — the user pressed "investigate", or
 * opened a case's detail page — and that intent has to arrive as an ARGUMENT.
 * Without it a host can only express itself by writing the store's storage keys
 * behind the panel's back and hoping the hydrate picks them up, which couples
 * the host to a key name, an encoding and a race.
 *
 * `new` lands on the composer with an investigation open, not on the
 * "Start a new case" screen — one click short of where the host meant to put
 * the user. `existing` opens a named case. Omitted, the panel restores whatever
 * was open last, which is what a side panel that survives its host should do.
 */
export type InitialCase =
  | { kind: 'new' }
  | {
      kind: 'existing';
      caseId: string;
      /**
       * Show the case, do not let this user add to it.
       *
       * A reader opening a case someone else drives gets the transcript and no
       * composer or upload. Without it the panel offered both, and a turn sent
       * into a case the user does not drive is a write they cannot make — the
       * failure arrives from the server, after they have typed it (ADR-020).
       *
       * WHO may write is the host's question: it knows the case's driver and
       * the viewer. The panel only renders the answer.
       */
      readOnly?: boolean;
    };

/**
 * How much of the panel the host wants.
 *
 * `full` is the whole shell: the case-list sidebar, the account row, the
 * navigation. `embedded` is the conversation alone, for a host that already
 * provides those — a Dashboard page has its own case list and its own account
 * menu, and rendering a second set inside its layout is not a smaller version
 * of the panel, it is a duplicate of the page around it.
 *
 * It is a CHOICE about layout, not a capability: both hosts CAN render either.
 * That is why it is a prop rather than something inferred from `host.kind` — an
 * inference would make the extension unable to embed the panel and the
 * Dashboard unable to show the full shell, neither of which is true.
 */
export type PanelChrome = 'full' | 'embedded';

/**
 * The class the package's stylesheet is scoped to.
 *
 * Exported because it is a contract, not an implementation detail: a host
 * rendering package markup outside `CopilotPanel` needs the same scope, and a
 * host testing for style leakage needs to name it.
 */
export const PANEL_ROOT_CLASS = 'fm-copilot-panel';

export interface CopilotPanelProps {
  /**
   * The host this panel runs in. Non-nullable, and its `session` is
   * non-nullable too — see the note at the top of this file.
   */
  host: WiredHost;
  /**
   * What to open on mount. Applied once; the user is in charge afterwards.
   *
   * It WINS over the persisted active case: an explicit intent expressed by the
   * host this mount is more current than what the last one happened to leave
   * behind, and a host that has to fight the restore ends up seeding storage.
   */
  initialCase?: InitialCase;
  /**
   * How much shell to render. Defaults to `full`, which is what the extension's
   * side panel has always shown.
   */
  chrome?: PanelChrome;
  /**
   * Called after the panel commits a turn on a case, or observes a state
   * transition of a case (a turn that resolved or closed it, a refresh that
   * found it closed elsewhere), or finds the open case gone (its read-back
   * answered 404, and the panel closed it). The host re-reads the case.
   *
   * A notification, not a request: it carries only the case id, expects no
   * answer, and a throw from it is swallowed. It fires with a real case id only
   * — never for an optimistic id, and never for the panel hydrating the case it
   * was opened on (the synchronous placeholder row becoming the server's row is
   * not a change of the case). It may fire twice for a turn that also changed
   * state, and its id need not be the one `initialCase` named (the user can
   * switch cases in the panel): a host must compare it with the case it shows
   * and ignore the others.
   */
  onCaseChanged?: (caseId: string) => void;
  /**
   * The host's live verdict: this viewer may read the open case and not write
   * it. Unlike `initialCase.readOnly`, which is the host's answer for the case
   * it opened the panel on, this follows the case as the user moves between
   * cases, so a host whose user picks cases inside the panel (the extension)
   * can say "somebody else drives this one" for each. Either one makes the panel
   * read-only; neither is re-decided here.
   */
  readOnly?: boolean;
  /**
   * The host's word that the case it opened the panel on (`initialCase`) is archived: while
   * that case is open the panel shows it so, whatever its own reads say. Each change has the
   * panel read the case once; no longer said, what the panel knows itself decides.
   */
  archived?: boolean;
  /** "Open the record" calls this and nothing else; without it, `navigation.dashboard` and then `onCaseChanged`. */
  onOpenRecord?: (caseId: string) => void;
}

/**
 * Publishes the host to the subtree, then renders the panel.
 *
 * The provider is mounted HERE rather than in each host's entry point so there
 * is exactly one way the host reaches the shared UI: through this prop. A host
 * that mounted the provider itself could render this panel with one host in
 * context and a different one in the prop.
 */
export default function CopilotPanel({
  host,
  initialCase,
  chrome = 'full',
  onCaseChanged,
  readOnly: hostReadOnly,
  archived,
  onOpenRecord,
}: CopilotPanelProps) {
  const { recorded, retry } = useSignedInUser(host.session);
  if (retry) {
    return (
      <div role="alert" className={`${PANEL_ROOT_CLASS} flex h-full flex-col items-center justify-center gap-3 bg-fm-canvas p-6 text-center text-sm text-fm-text-primary`}>
        <p>Couldn&apos;t prepare this browser&apos;s storage for your account.</p>
        <button type="button" onClick={retry} className="px-3 py-2 bg-fm-accent text-white text-xs rounded hover:opacity-90">
          Try again
        </button>
      </div>
    );
  }
  if (!recorded) return null;
  return (
    // The panel's OWN query client, always, and not one the host passes in.
    //
    // Two pieces of this tree reach the cache by different routes: `ChatWindow`
    // calls `useQueryClient()` and reads whatever provider is above it, while
    // `useMessageSubmission` and `useDataUpload` import the module singleton
    // directly and invalidate on that. A host mounting its own client made
    // those two different objects, so every invalidation the hooks fired landed
    // in a cache nothing was reading — the case header simply went stale, with
    // nothing thrown. Owning the provider is what makes the two the same object
    // by construction.
    //
    // Nesting is harmless where a host has a client of its own: the innermost
    // provider wins for this subtree, and the host's own queries keep theirs.
    <QueryClientProvider client={queryClient}>
      <HostAdapterProvider value={host}>
        <ErrorHandlerProvider>
          <CopilotPanelContent
            session={host.session}
            initialCase={initialCase}
            chrome={chrome}
            onCaseChanged={onCaseChanged}
            hostReadOnly={hostReadOnly === true}
            saidArchived={archived === true}
            onOpenRecord={onOpenRecord}
          />
        </ErrorHandlerProvider>
      </HostAdapterProvider>
    </QueryClientProvider>
  );
}

/** Sessions the host reported ended: one mounted again is not signed in again. */
const endedSessions = new WeakSet<WiredHost['session']>();

/** Records whose panel this is: nothing mounts until the stored data is this user's. `retry`: that failed. */
function useSignedInUser(session: WiredHost['session']): { recorded: boolean; retry: (() => void) | null } {
  const [recorded, setRecorded] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const applyHostAuthState = useAppStore((state) => state.applyHostAuthState);

  // The identity can change under an open panel, or one that waits for its claim: a
  // sign-out elsewhere, or a different account signing in. Only the host can observe that,
  // so it reports it and the store reacts. Signing out FENCES the session before the panel
  // unmounts, so an in-flight writer's queued continuation does not repopulate the state.
  const open = useRef<WiredHost['session'] | null>(null);
  const reported = useCallback((user: HostUser | null) => {
    if (user?.id !== session.user.id) endedSessions.add(session);
    // Who waits here already is nobody new, for whom the page would reload.
    else if (open.current !== session && !endedSessions.has(session)) return;
    applyHostAuthState(user);
  }, [session, applyHostAuthState]);
  // Before the claim below, which then misses nothing that is said.
  useLayoutEffect(() => session.subscribeAuthState(reported), [session, reported]);

  useLayoutEffect(() => {
    let mounted = true;
    const record = () => {
      if (!mounted || endedSessions.has(session)) return;
      saveNow(); // Mounted again on this page: queued for the lock before the claim is.
      const claim = useAppStore.getState().recordSignedInUser(session);
      open.current = claim ? null : session;
      if (!claim) setRecorded(session.user.id);
      else claim.then(record, (error) => {
        if (!mounted) return;
        if (error instanceof SignedInElsewhereError) return reported(error.user);
        log.error('Could not claim the stored data for this account', error);
        setFailed(true);
      });
    };
    setFailed(false);
    record();
    return () => { mounted = false; };
  }, [session, attempt, reported]);
  return { recorded: recorded === session.user.id, retry: failed ? () => setAttempt((n) => n + 1) : null };
}

// Main app content with error handler integration
function CopilotPanelContent({
  session,
  initialCase,
  chrome,
  onCaseChanged,
  hostReadOnly,
  saidArchived,
  onOpenRecord,
}: {
  session: WiredHost['session'];
  initialCase?: InitialCase;
  chrome: PanelChrome;
  onCaseChanged?: (caseId: string) => void;
  hostReadOnly: boolean;
  saidArchived: boolean;
  onOpenRecord?: (caseId: string) => void;
}) {
  const { navigation } = useHost();

  // The host's per-mount callback, read through a ref so a host passing a fresh
  // closure each render neither re-runs the transition effect nor re-creates
  // the turn hooks' callbacks.
  const onCaseChangedRef = useRef(onCaseChanged);
  onCaseChangedRef.current = onCaseChanged;
  const onOpenRecordRef = useRef(onOpenRecord);
  onOpenRecordRef.current = onOpenRecord;
  const notifyHostCaseChanged = useCallback(
    (caseId: string) => notifyCaseChanged(onCaseChangedRef.current, caseId),
    [],
  );
  const { getErrorsByType, dismissError } = useErrorHandler();
  const { showError } = useError();

  // --- Zustand Store Selectors ---
  const activeTab = useAppStore((state) => state.activeTab);
  const capabilities = useAppStore((state) => state.capabilities);
  const initializingCapabilities = useAppStore((state) => state.initializingCapabilities);
  const capabilitiesError = useAppStore((state) => state.capabilitiesError);
  const sidebarCollapsed = useAppStore((state) => state.sidebarCollapsed);
  const refreshSessions = useAppStore((state) => state.refreshSessions);
  const viewingDocument = useAppStore((state) => state.viewingDocument);
  const isDocumentModalOpen = useAppStore((state) => state.isDocumentModalOpen);
  const hasUnsavedNewChat = useAppStore((state) => state.hasUnsavedNewChat);

  const conversations = useAppStore((state) => state.conversations);
  const conversationTitles = useAppStore((state) => state.conversationTitles);
  const pinnedCases = useAppStore((state) => state.pinnedCases);
  const activeCase = useAppStore((state) => state.activeCase);

  const setSidebarCollapsed = useAppStore((state) => state.setSidebarCollapsed);
  const setViewingDocument = useAppStore((state) => state.setViewingDocument);
  const setIsDocumentModalOpen = useAppStore((state) => state.setIsDocumentModalOpen);
  const initializeApp = useAppStore((state) => state.initializeApp);

  const setPinnedCases = useAppStore((state) => state.setPinnedCases);
  const setActiveCaseObj = useAppStore((state) => state.setActiveCase);
  const handleCaseSelect = useAppStore((state) => state.handleCaseSelect);
  const reconcileActiveCaseState = useAppStore((state) => state.reconcileActiveCaseState);

  // --- Identity & Session ---
  //
  // Who is signed in comes from the host, not from an auth stack this panel
  // runs: `session` is non-nullable, so there is nobody to ask for and nothing
  // to gate on. The account row reads `session.user` too, as `useSignedInUser` stored it.
  // The panel only ever mounts once its host says the environment is ready, so
  // the session initialises unconditionally here, for this user only.
  const { sessionId, clearSession } = useSessionManagement(true, session.user.id);

  // --- Case Management ---
  const {
    currentCaseId: activeCaseId,
    setActiveCase: setActiveCaseId
  } = useCaseManagement();

  // --- What the host asked to open ---
  //
  // Declared BEFORE the recovery hook so it runs first: effects fire in
  // declaration order, and this one is synchronous while recovery's restore
  // sits behind two storage reads. By the time the restore is reached the store
  // already carries the host's intent, and the restore stands down.
  //
  // Once. `initialCase` is what the host meant AT MOUNT; re-applying it on a
  // re-render would drag the user back out of whatever they opened next.
  const appliedInitialCase = useRef(false);
  useEffect(() => {
    if (appliedInitialCase.current || !initialCase) return;
    appliedInitialCase.current = true;

    if (initialCase.kind === 'new') {
      // The same state "+ New Case" produces, which is the point: a host asking
      // for a new investigation gets the composer the button gets, not a
      // near-miss of it.
      useAppStore.getState().startNewChat();
      log.info('Host opened the panel on a new investigation');
    } else {
      useAppStore.getState().handleCaseSelect(initialCase.caseId);
      log.info('Host opened the panel on a case', { caseId: initialCase.caseId });
    }
  }, [initialCase]);

  // A host may open a case this user can read and not write. The flag holds
  // for the life of the mount: the panel does not re-decide it, because the
  // question — is this viewer the case's driver — is the host's.
  //
  // The server's refusal is also an answer: a 403 on a write whose read-back
  // names another driver marks the case denied, and a denied case is read-only
  // whatever driver data the host holds.
  const writeDenied = useAppStore((state) =>
    state.activeCaseId ? state.writeDeniedCaseIds[state.activeCaseId] === true : false,
  );
  // A delete of the open case is running (contract 14.15.0, #401): nothing
  // more can be added, whoever drives it. The flag is keyed by real id; the
  // pointer may still be the optimistic one.
  const deleting = useAppStore((state) => {
    return state.activeCaseId ? state.deletingCaseIds[realCaseId(state.activeCaseId)] === true : false;
  });
  // Known by a refusal alone (no `archive`), there is no date to say.
  const knownArchived = useAppStore(openCaseArchived);
  // The host's word stands beside it and is not stored: a row that reads live clears what is.
  const hostCaseId = initialCase?.kind === 'existing' ? initialCase.caseId : null;
  const hostArchived = saidArchived && hostCaseId !== null && activeCaseId !== null && realCaseId(activeCaseId) === hostCaseId;
  const archived = knownArchived || hostArchived;
  // At the mount, its opening reads the row.
  const wasSaidArchived = useRef(saidArchived);
  useEffect(() => {
    if (wasSaidArchived.current === saidArchived) return;
    wasSaidArchived.current = saidArchived;
    if (hostCaseId) void useAppStore.getState().readCaseBack(hostCaseId);
  }, [saidArchived, hostCaseId]);
  // What its failed turns carried is listed, so age does not remove it: also after a row that reads live (`activeCase`).
  useEffect(() => {
    if (hostArchived) pendingOpsManager.setCaseArchived(hostCaseId, true);
  }, [hostArchived, hostCaseId, activeCase]);
  // Of an archived case, a failed turn's toast would still say to try again.
  const pastRetry = ({ context, recovery }: UserFacingError): boolean =>
    archived && recovery.includes('retry') && (!context || context.caseId === realCaseId(activeCaseId ?? ''));
  // Re-reads of a case being deleted belong to this mount.
  useEffect(() => () => useAppStore.getState().stopDeletingRereads(), []);
  const readOnly =
    hostReadOnly ||
    writeDenied ||
    deleting ||
    archived ||
    (initialCase?.kind === 'existing' && initialCase.readOnly === true);
  const readOnlyNotice = deleting
    ? CASE_DELETING_NOTICE
    : activeCase?.archive ? caseArchivedNotice(activeCase.archive.archived_at)
      : archived ? CASE_ARCHIVED_TEXT : DRIVER_READ_ONLY_NOTICE;
  // In the Dashboard's dock that page is open already: told of a change, it reads again.
  const openRecord = () => {
    if (!activeCaseId) return;
    const id = realCaseId(activeCaseId);
    if (onOpenRecordRef.current) return onOpenRecordRef.current(id);
    void navigation.dashboard(`/cases/${id}`);
    notifyHostCaseChanged(id);
  };

  // --- Data Recovery ---
  //
  // Hydration only. Whether anything was LOST — an extension reload, an update —
  // is the host's question, answered before this panel mounts.
  useDataRecovery();

  // --- Pending Operations ---
  const {
    getFailedOperationsForUser,
    handleUserRetry,
    handleDismissFailedOperation,
    getErrorMessageForOperation
  } = usePendingOperations(showError);

  // --- Message Submission ---
  const {
    submitting,
    handleQuerySubmit,
    abortInFlight: abortInFlightMessageTurns
  } = useMessageSubmission(notifyHostCaseChanged);

  // --- Data Upload ---
  const {
    handleTurnSubmit,
    uploading: isUploading,
    abortInFlight: abortInFlightUploadTurns
  } = useDataUpload(notifyHostCaseChanged);

  // Initialize first-run status and capabilities
  useEffect(() => {
    // A host that embeds the panel owns onboarding — and already knows where
    // its backend is — so the extension's first-run flag must not gate its
    // capabilities. Without this the only way for such a host to get a working
    // panel was to write `hasCompletedFirstRun` into storage itself.
    initializeApp({ skipOnboardingGate: chrome === 'embedded' });
  }, [initializeApp, chrome]);

  // Reconcile case state TRANSITIONS only (same case observed changing
  // state). Keying this on raw activeCase state made every case select run
  // reconcileActiveCaseState — which invalidates the sidebar list cache and
  // bumps the refresh trigger — costing a full network list fetch per click.
  // A case switch now just resets the baseline; genuine transitions (turn
  // responses, the /ui sync discovering an out-of-band change, terminal
  // hydration on reopen) still reconcile. See isCaseTransition for the
  // accepted reopen false positive.
  //
  // `hydrated` is whether the row came from the server: `handleCaseSelect`
  // writes a locally minted placeholder (state 'inquiry', no `enterprise_id`)
  // and `refreshActiveCase` replaces it with the server's row on the same id.
  // That first replacement reveals state that already existed, so it still
  // reconciles but is not announced to the host.
  const prevCaseSnapshotRef = useRef<CaseSnapshot & { hydrated: boolean }>({
    id: null,
    state: null,
    hydrated: false,
  });
  useEffect(() => {
    const next = {
      id: activeCase?.case_id ?? null,
      state: activeCase?.state ?? null,
      hydrated: Boolean(activeCase?.enterprise_id),
    };
    const prev = prevCaseSnapshotRef.current;
    prevCaseSnapshotRef.current = next;
    if (isCaseTransition(prev, next)) {
      reconcileActiveCaseState();
      // Not of an archived case: its page would replace this panel. "Open the record" tells the host.
      if (prev.hydrated && next.id && !archived) notifyHostCaseChanged(next.id);
    }
  }, [activeCase?.case_id, activeCase?.state, activeCase?.enterprise_id, archived, reconcileActiveCaseState, notifyHostCaseChanged]);

  // The open case was found gone (#384): the store has closed it and reloaded
  // the list. Say so, and tell the host, whose own read of the case then meets
  // the same 404 (the Dashboard swaps its page for its not-found view).
  const goneCaseNotice = useAppStore((state) => state.goneCaseNotice);
  useEffect(() => {
    if (!goneCaseNotice) return;
    useAppStore.getState().clearGoneCaseNotice();
    showError(new CaseNotFoundError('Case not found'));
    notifyHostCaseChanged(goneCaseNotice.caseId);
  }, [goneCaseNotice, showError, notifyHostCaseChanged]);

  const handleLogout = async () => {
    // 0. Fence the session FIRST, synchronously, before any await. handleLogout
    //    has several sequential awaits below during which a background writer
    //    (e.g. a createCase whose continuation is already queued) can resolve and
    //    re-write the state we're about to clear. Bumping the epoch here makes
    //    every in-flight writer's captured epoch stale, so its post-await store/
    //    storage/singleton writes are discarded instead of repopulating the purge.
    bumpEpoch();

    // Stop in-flight turn poll loops so they don't keep hitting the backend for
    // up to POLL_MAX_TOTAL_MS after logout. This is a budget concern, not a
    // correctness one — the epoch fence above already prevents stale writes.
    abortInFlightMessageTurns();
    abortInFlightUploadTurns();

    // 1. Best-effort backend logout + session teardown. Their failure (offline,
    //    a 401) must NOT skip the local purge below — otherwise the previous
    //    user's conversations / case-pointer / session survive in storage and
    //    rehydrate on the next login, possibly a DIFFERENT user on a shared
    //    profile (#143). logout() already completes the local logout even on a
    //    failed POST; wrap clearSession too so a throw there can't skip the purge.
    try {
      // The credential half belongs to the host: it owns the token chain, the
      // storage key and the rotation lock. This panel owns only the state below.
      await session.signOut?.();
      await clearSession();
    } catch (error) {
      log.warn('Logout/session teardown failed; proceeding with local purge', error);
    }

    // 2. Cancel any pending debounced persist BEFORE clearing storage: a write
    //    scheduled just before logout (holding the prior user's conversations)
    //    could otherwise fire DURING the async clear below and re-write the keys
    //    we're clearing. Cancelling first closes that window — no writer runs
    //    between here and the clear, so nothing re-schedules it (#143). The store
    //    reset in step 4 then schedules a fresh empty-state persist.
    debouncedPersist.cancel();
    try {
      await PersistenceManager.clearAllPersistenceData();
    } catch (error) {
      log.error('Failed to clear persistence data on logout', error);
    }

    // 3. Reset the in-memory optimistic singletons. These are module-level and
    //    outlive the session (the side panel is not reloaded on logout), so the
    //    previous user's id-mappings and pending operations would otherwise leak
    //    into the next session's optimistic state.
    idMappingManager.clear();
    pendingOpsManager.clear();

    // 4. Reset local store states
    useAppStore.setState({
      conversationTitles: {},
      titleSources: {},
      conversations: {},
      pendingOperations: {},
      hasUnsavedNewChat: true,
      activeCaseId: null,
      activeCase: null
    });
  };

  const handleNewChatFromNav = () => {
    log.debug('Setting up new chat from nav');
    useAppStore.getState().startNewChat();
  };

  // Stable identity: it reaches every assistant row's renderer, which is
  // memoised, and a fresh closure per render re-renders all of them.
  const handleDocumentView = useCallback(async (documentId: string) => {
    const epoch = getEpoch();
    try {
      const document = await getKnowledgeDocument(documentId);
      if (epoch !== getEpoch()) return;
      setViewingDocument(document);
      setIsDocumentModalOpen(true);
    } catch (error) {
      log.error('Failed to load document', { documentId, error });
      showError(error, { operation: 'kb_document_view', metadata: { documentId } });
    }
  }, [showError, setViewingDocument, setIsDocumentModalOpen]);

  if (initializingCapabilities) {
    return (
      <ErrorBoundary>
        <LoadingScreen message="Connecting to FaultMaven..." />
      </ErrorBoundary>
    );
  }

  if (capabilitiesError) {
    return (
      <ErrorBoundary>
        <ErrorScreen
          message={`Failed to connect to backend: ${capabilitiesError}`}
          // No settings surface in this host means no button, not a button that
          // does nothing. ErrorScreen already omits the action when it is
          // undefined, so the affordance disappears with the capability.
          action={navigation.settings
            ? { label: "Open Settings", onClick: navigation.settings }
            : undefined}
        />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      {/* `fm-copilot-panel` is the scope every rule in the package's stylesheet
          sits inside. Without it the reset, the button transition, the link
          hover, the scrollbar width and the markdown rules apply to the whole
          host application. */}
      <div className={`${PANEL_ROOT_CLASS} flex h-full bg-fm-canvas text-fm-text-primary text-sm font-fm-sans relative overflow-hidden`}>
        {/* The sidebar carries the case list AND the account row, so `embedded`
            omits the whole component rather than emptying it: a host that
            embeds the panel has its own case list and its own account menu,
            and a second set inside its layout duplicates the page around it. */}
        {chrome === 'full' && (
          <ErrorBoundary
            fallback={
              <div className="w-16 bg-fm-surface border-r border-fm-border p-4 flex flex-col items-center">
                <p className="text-xs text-fm-critical text-center mt-4">Nav error</p>
                <button
                  onClick={() => window.location.reload()}
                  className="mt-2 text-xs text-fm-accent hover:underline"
                >
                  Reload
                </button>
              </div>
            }
            onError={(error) => log.error('Navigation boundary caught error', { error })}
          >
            <CollapsibleNavigation
              currentUser={session.user}
              isCollapsed={sidebarCollapsed}
              onToggleCollapse={() => setSidebarCollapsed(!sidebarCollapsed)}
              activeCaseId={activeCaseId || undefined}
              hasUnsavedNewChat={hasUnsavedNewChat}
              conversationTitles={conversationTitles}
              pinnedCases={pinnedCases}
              refreshTrigger={refreshSessions}
              dashboardUrl={capabilities?.dashboardUrl}
              // A path, not a URL: where the Dashboard lives is the host's
              // business (a configured endpoint in the extension, the current
              // origin on the web), and how it is reached — focus an existing tab,
              // open a new one, push a route — is too.
              onOpenDashboard={() =>
                navigation.dashboard(activeCaseId ? `/cases/${activeCaseId}` : '/cases')
              }
              onCaseSelect={handleCaseSelect}
              onNewChat={handleNewChatFromNav}
              onLogout={handleLogout}
              onCaseTitleChange={(caseId: string, newTitle: string, source: 'user' | 'backend') =>
                applyCaseTitleChange(caseId, newTitle, source, titleChangeDeps(showError, log))
              }
              onPinToggle={(id) => {
                const newSet = new Set(pinnedCases);
                if (newSet.has(id)) newSet.delete(id);
                else newSet.add(id);
                setPinnedCases(newSet);
                saveNow(); // Only this browser keeps it.
              }}
              onAfterDelete={() => { }}
              onCasesLoaded={() => { }}
            />
          </ErrorBoundary>
        )}

        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <ErrorBoundary
            fallback={
              <div className="flex-1 flex items-center justify-center p-6">
                <div className="text-center max-w-sm">
                  <h3 className="text-sm font-medium text-fm-critical mb-2">Chat Error</h3>
                  <p className="text-sm text-fm-text-tertiary mb-4">
                    Something went wrong loading this case.
                  </p>
                  <div className="flex gap-2 justify-center">
                    <button
                      onClick={() => { setActiveCaseId(null); setActiveCaseObj(null); }}
                      className="px-3 py-2 bg-fm-accent text-white text-xs rounded hover:opacity-90"
                    >
                      Return to Dashboard
                    </button>
                    <button
                      onClick={() => window.location.reload()}
                      className="px-3 py-2 bg-fm-surface text-fm-text-primary text-xs rounded hover:bg-fm-elevated border border-fm-border"
                    >
                      Reload Extension
                    </button>
                  </div>
                </div>
              </div>
            }
            onError={(error) => log.error('Content area boundary caught error', { error })}
          >
            <HostSaysArchived.Provider value={hostArchived}>
            <ContentArea
              readOnly={readOnly}
              readOnlyNotice={readOnlyNotice}
              onOpenRecord={archived && !deleting ? openRecord : undefined}
              activeTab={activeTab}
              activeCaseId={activeCaseId || undefined}
              activeCase={activeCase}
              conversations={conversations}
              loading={submitting || isUploading}
              submitting={submitting}
              sessionId={sessionId}
              hasUnsavedNewChat={hasUnsavedNewChat}
              failedOperations={getFailedOperationsForUser()}
              onQuerySubmit={handleQuerySubmit}
              onTurnSubmit={handleTurnSubmit}
              onDocumentView={handleDocumentView}
              onNewChat={handleNewChatFromNav}
              onRetryFailedOperation={handleUserRetry}
              onDismissFailedOperation={handleDismissFailedOperation}
              getErrorMessageForOperation={getErrorMessageForOperation}
              setActiveCase={setActiveCaseObj}
            />
            </HostSaysArchived.Provider>
          </ErrorBoundary>
        </div>
      </div>

      <ErrorBoundary
        fallback={null}
        onError={(error) => log.error('Modal boundary caught error', { error })}
      >
        <ToastContainer
          activeErrors={getErrorsByType('toast').filter(({ error }) => !pastRetry(error))}
          onDismiss={dismissError}
          position="top-right"
        />

        <ErrorModal
          activeError={getErrorsByType('modal')[0] || null}
          onAction={async (errorId) => {
            const modalError = getErrorsByType('modal').find(e => e.id === errorId);
            if (modalError?.error.category === 'authentication') {
              await handleLogout();
            }
            dismissError(errorId);
          }}
        />

        <DocumentDetailsModal
          document={viewingDocument}
          isOpen={isDocumentModalOpen}
          onClose={() => { setIsDocumentModalOpen(false); setViewingDocument(null); }}
          onEdit={() => { setIsDocumentModalOpen(false); setViewingDocument(null); }}
        />

      </ErrorBoundary>
    </ErrorBoundary>
  );
}
