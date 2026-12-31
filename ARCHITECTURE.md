# FaultMaven Copilot Architecture

## Overview

FaultMaven Copilot is a browser extension providing AI-powered troubleshooting assistance embedded directly in the browser. Built with WXT framework, React 19+, and TypeScript, it delivers an optimistic, responsive user experience with instant feedback and robust error handling.

### Core Design Principles

1.  **Optimistic UI & Zero Latency**: Instant feedback for all user actions (0ms response time).
    *   Messages appear immediately via `OptimisticIdGenerator`.
    *   Background synchronization handles API calls.
    *   Automatic reconciliation of optimistic IDs with real backend UUIDs.
2.  **Robust State Management**: Centralized Zustand stores for predictable state.
    *   Separation of concerns: UI components only render data; logic resides in Stores and Hooks.
    *   Slices: `AppSlice`, `AuthSlice`, `SessionSlice`, `CasesSlice`, `PendingOpsSlice`.
3.  **Resilience & Offline Handling**: "Resilient Operation" pattern.
    *   Retries transient failures with exponential backoff; non-idempotent writes are NOT auto-retried on ambiguous failures (see the Resilient Operation section).
    *   Concurrent-write drift is handled by optimistic-concurrency (409) detection + last-write-wins precedence on merge (there is no field-level conflict-resolution engine).
4.  **Session Persistence**: Client-based session management (`ClientSessionManager`).
    *   Recovers sessions automatically after browser crashes or reloads.
    *   Preserves chat history and user context.
5.  **Developer Experience**: Typed `EventBus` for cross-component communication and automated quality checks (`husky`, `lint-staged`).

### Technology Stack

*   **Framework**: WXT v0.20.6 (modern WebExtension toolkit)
*   **UI**: React 19+, TypeScript, Tailwind CSS
*   **State Management**: Zustand
*   **Data Fetching**: TanStack Query (React Query) + Custom `authenticatedFetch`
*   **Build**: Vite-based with hot module reloading
*   **Testing**: Vitest, React Testing Library (100% pass rate)
*   **Storage**: `browser.storage.local`, written via a debounced persistence subscription in `state/store.ts`

---

## Directory Structure

The codebase follows a modular, domain-driven structure:

```
packages/copilot-ui/          # @faultmaven/copilot-ui — the shared UI package
├── index.ts                  # The supported entry for a host
├── contract.ts               # Cross-repo handshake names
├── turn-label.ts             # The turn-label rules, without the entry
├── deleting.ts               # The deleting notice and re-read schedule, without the entry
├── archive.ts                # What an archived case says, and the rule "due", without the entry
├── user-text.ts              # UserText, how a user's own message renders, without the entry
├── mermaid-config.ts         # MERMAID_CONFIG, the mermaid site config MermaidDiagram passes; a host's own
│                             # initializer should pass it too (the Dashboard's switches in fm#2119 Part B)
├── shared/
│   ├── host/adapter.ts       # The HostAdapter contract a host implements
│   └── ui/
│       ├── CopilotPanel.tsx  # Root panel component
│       ├── components/       # Reusable UI atoms/molecules
│       ├── hooks/            # Custom React Hooks (useMessageSubmission, useCaseManagement, …)
│       └── layouts/
├── lib/                      # Core logic
│   ├── api/                  # client.ts, session-core.ts, services/ (case, session, knowledge, user)
│   ├── errors/               # Error handling system (classifiers, types)
│   ├── optimistic/           # Optimistic UI logic (ID generation, pending operations)
│   ├── session/              # Session management (ClientSessionManager)
│   ├── state/                # Zustand store (store.ts) and slices/
│   └── utils/                # Shared utilities (logger, retry, memory-manager)
├── types/                    # case.ts and the generated API types
└── config.ts                 # Build-time constants
src/                          # The extension host
├── entrypoints/              # WXT entry points
│   ├── background.ts         # Service worker (session, auth events, side-panel yield)
│   ├── sidepanel_manual/     # Main Side Panel UI entry
│   ├── options/              # Settings page
│   └── auth-bridge.content.ts # Bridge for Dashboard authentication
└── extension/
    ├── ExtensionApp.tsx      # Mounts CopilotPanel with the extension host
    ├── messaging.ts          # EventBus (runtime messaging)
    ├── side-panel-yield.ts
    ├── auth/                 # Token chain, OAuth, local auth, teardown
    ├── host/                 # HostAdapter implementation, endpoints, page capture
    └── components/           # Sign-in and welcome screens
```

See [docs/HOST_INDEPENDENT_UI.md](docs/HOST_INDEPENDENT_UI.md) for the boundary between the two trees.

---

## Page Capture Pipeline

The copilot captures web page content (dashboards, alert pages, status pages) and converts it to structured markdown for the FaultMaven backend.

### Capture path

Capture is `src/extension/host/extension-page-capture.ts`. No content script implements a `getPageContent` handler; the extractor is always injected programmatically via `browser.scripting.executeScript()` with a fully inlined function (it is serialized, so it takes no imports). There is no separate `page-content.content.ts` or `html-to-structured-text.ts`; the extraction logic lives inline in `extension-page-capture.ts`.

### Extraction

The inlined extractor converts the live DOM to structured markdown. Key features:

*   **Visibility-aware**: Uses `getComputedStyle()` on the live DOM to skip hidden elements (`display: none`, `visibility: hidden`, `opacity: 0`, `aria-hidden`)
*   **`tryKeyValue` heuristic**: Detects label + value patterns in child elements (e.g., `<div><span>CPU Usage</span><span>92%</span></div>` → `CPU Usage: 92%`)
*   **`tryStatValue` heuristic**: Detects large-font stat panels (fontSize >= 24px) with monitoring units (`%`, `ms`, `req/s`, `p99`, etc.) — catches Grafana stat panels, Datadog big number widgets
*   **ARIA alert promotion**: Elements with `role="alert"` or `aria-live="assertive"` get wrapped in a `## Alert` heading so they're promoted by the priority pass
*   **Error-first priority pass**: Splits output into sections on `##` headings, sorts sections containing error keywords (`firing`, `critical`, `error`, `down`, `failed`, `timeout`, etc.) to the top
*   **Form value extraction**: Reads `.value` property directly from inputs/selects/textareas (not lost like with `outerHTML` or `textContent`)
*   **Preamble**: `[captured_at: ISO timestamp]` and page title/meta description
*   **Cap**: MAX_CHARS = 12,000

### Permission Handling

`activeTab` permission only activates on toolbar icon clicks, NOT side-panel button clicks. When capture is initiated from the side panel, `extension-page-capture.ts` requests host permission via `browser.permissions.request()` for the tab's origin before injecting the script.

### Backend Integration

Content is submitted as `pasted_content` with `source_metadata.source_type = "page_capture"` and filename `page-capture-{ts}.txt`. The backend passes it through without re-processing (see [Data Preprocessing v5.1](../faultmaven/docs/architecture/data-processing/data-preprocessing-design-specification.md)).

---

## State Management Architecture

We use **Zustand** for global state management, replacing complex prop drilling.

### Store Slices

1.  **AppSlice**: UI state (sidebar collapse, modals, active tab, unsaved-new-chat flag).
2.  **AuthSlice**: User authentication, tokens, and roles.
3.  **SessionSlice**: Session lifecycle, capabilities, and recovery.
4.  **CasesSlice**: Case lists, active conversations, and optimistic updates.
5.  **PendingOpsSlice**: Failed-operation retry/dismiss (the live pending-operation state is held by `pendingOpsManager`, not persisted — see the persistence notes).

### Data Flow

1.  **Action**: User clicks "Send".
2.  **Hook**: `useMessageSubmission` calls `CasesSlice.submitQuery`.
3.  **Optimistic Update**: Store updates `conversations` state immediately with a temporary ID.
4.  **Background Operation**: `resilientOperation` triggers API call via `case-service`.
5.  **Reconciliation**: On success, the Store fills in the message's response/turn data and clears its optimistic flag. On failure, the Store marks it as failed (red state). Note: only **case** ids are swapped optimistic→real; a message keeps its local `opt_msg_*` id (a turn response carries no message id), and backend message truth is restored via the delta fetch on case open.

---

## API Architecture

API logic is decoupled from UI components.

### Services (`packages/copilot-ui/lib/api/services/`)

*   `case-service.ts`: CRUD for cases, query submission, history fetching.
*   `session-service.ts`: Session creation and heartbeats.
*   `knowledge-service.ts`: Knowledge base operations.
*   `user-service.ts`: current-user profile.

Auth (login/logout/refresh) belongs to the extension host: `src/extension/auth/`.

### Event Bus (`src/extension/messaging.ts`)

A typed **Event Bus** over `browser.runtime.sendMessage` / `onMessage` carries events between the background worker and the extension pages (side panel, options). It does not reach content scripts: the auth-bridge content script sends its own `runtime.sendMessage` to the worker. `EventType` in `messaging.ts` lists the events.

*   `EventBus.emit({ type: 'auth_state_changed', authState })`
*   `EventBus.on('auth_state_changed', handler)` — returns the unsubscribe

---

## Error Handling System

A comprehensive system transforms technical errors into user-friendly guidance.

*   **ErrorClassifier**: Maps HTTP 401, 500, Network Errors to `UserFacingError`.
*   **Recovery Strategies**:
    *   **Auto-Retry**: For network blips (exponential backoff).
    *   **Manual Retry**: UI button for user intervention.
    *   **Re-Auth**: Modal prompting login for 401s.
*   **UI Feedback**: Toasts, Modals, or Inline Error states depending on severity.

---

## Optimistic Updates & Resilience

### The "Resilient Operation" Pattern

We wrap critical actions (like sending a message) in a `resilientOperation` wrapper:

```typescript
await resilientOperation({
  operation: async () => api.submitQuery(...),
  context: { operation: 'send_message' },
  idempotent: false, // a turn submission is a non-idempotent POST — see below
  onFailure: (error) => {
    // Mark message as failed in UI
    pendingOpsManager.fail(optimisticId, error);
  }
});
```

**Idempotency & ambiguous failures.** A network error on a POST is *ambiguous* — the request may already have reached the server and committed. Auto-retrying it would silently **duplicate** the write (a second turn, a second case). So non-idempotent writes pass `idempotent: false`, which makes `resilientOperation` **not** auto-retry `network`-category failures (they surface with a manual-retry affordance instead). Rejections that were provably *not* processed (429, 401) are still retried; timeouts and 5xx are non-retryable by default. Writes that carry an **`Idempotency-Key`** are the exception: case creation and turns send a stable per-operation key, so the backend replays a committed write instead of repeating it. A keyed turn (contract 12.2.0) also auto-retries a client timeout or an uncoded gateway 504 with the same key and waits out `409 TURN_IN_PROGRESS`, under a wall-clock deadline on starting a retry: 660 s for the fallback (no published bound, no upload) (worst case about deadline + one 300 s request timeout, ~960 s), and otherwise the one `deriveTurnTiming` derives from a published bound, an upload, or both (`lib/utils/turn-timing.ts`); a coded 504 that says nothing committed (`REQUEST_TIMEOUT`, `LLM_TIMEOUT`) is retried once (`lib/utils/keyed-turn-retry.ts`). A `409 CASE_TERMINAL` (contract 12.3.0, any route: the case is resolved or closed) is final: it maps to `CaseTerminalError`, which no policy retries and which offers no Retry, and the case row is read back so the panel shows it closed.

### ID Reconciliation (case ids only)

1.  **Generate**: `opt_case_123` (Client)
2.  **Submit**: API creates the case.
3.  **Respond**: API returns the real case id `uuid_456`.
4.  **Reconcile**: `IdMappingManager` swaps `opt_case_123` -> `uuid_456` transparently.

This applies to **case** ids only. Message ids are not reconciled — the turn
response carries no message id, so an optimistic message keeps its `opt_msg_*` id
locally after it commits; the authoritative message list is delta-fetched from the
backend when the case is opened.

---

## Testing Strategy

The project maintains a high standard of code quality with **100% test pass rate**.

*   **Framework**: Vitest + React Testing Library.
*   **Unit Tests**: Logic in `lib/`, Stores, and Hooks.
*   **Integration Tests**: `auth-flow.test.ts`, `ChatWindow.e2e.test.tsx`.
*   **Automation**: `husky` runs `npm run test` and `npm run compile` before every commit.

To run tests:
```bash
npm run test
```
