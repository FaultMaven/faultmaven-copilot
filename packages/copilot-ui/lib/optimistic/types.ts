/**
 * Optimistic Update Types
 *
 * Type definitions for optimistic updates system.
 */

// Re-export from PendingOperationsManager for convenience
export type { PendingOperation } from './PendingOperationsManager';

import {
  Source,
  SuggestedAction,
  AttachmentResult,
} from '../api';

import { UserCase } from '../../types/case';
export type { UserCase };

/**
 * One conversation row: what the store holds and ChatWindow renders.
 */
export interface ConversationItem {
  id: string;
  question?: string;
  response?: string;
  /**
   * A non-conversational notice about the case — the third content slot,
   * alongside `question` and `response`.
   *
   * Set for backend rows classified `notice` by `messageKind` (`role: "system"`
   * and anything outside the contract vocabulary): today, the outcome of
   * background work such as runbook conversion. Exactly ONE of `question` /
   * `response` / `notice` is populated on a delta-fetched item, which is what
   * keeps a non-conversational row from committing as a contentless ghost —
   * invisible in ChatWindow, yet holding a `message_id` that would permanently
   * block a corrected re-fetch through the id dedup in `handleCaseSelect`.
   *
   * A notice is not attributed to either participant and claims no turn. See
   * `lib/state/message-kind.ts`.
   */
  notice?: string;
  error?: boolean;
  timestamp: string;
  sources?: Source[];
  suggestedActions?: SuggestedAction[] | null;

  // File attachments processed in this turn
  attachments?: AttachmentResult[];

  // Additional properties for optimistic updates (optional in base)
  role?: 'user' | 'assistant' | 'system';
  content?: string;
  user_input?: string;
  loading?: boolean;
  optimistic?: boolean;
  failed?: boolean;
  originalId?: string;
  errorMessage?: string; // User-friendly error message
  onRetry?: (itemId: string) => void | Promise<void>; // Retry callback
  turn_number?: number; // Turn number for navigation to conversation context
  /**
   * Which turn OF THE INVESTIGATION this row belongs to (API contract 3.5.0,
   * FaultMaven/faultmaven#1387) — what the UI prints as "Turn N".
   *
   * Distinct from `turn_number` above, which is the message clock and advances
   * on asides too. Null/absent from a server older than 3.5.0, and from a row
   * this client minted that has not yet been reconciled against the backend;
   * `displayedTurn` in `lib/state/turn-label` handles both. Never use it to
   * ADDRESS a turn — see that module.
   */
  investigation_turn?: number | null;
}

/**
 * Optimistic conversation item with additional metadata
 */
export interface OptimisticConversationItem extends ConversationItem {
  optimistic: boolean; // Can be true for optimistic, false for confirmed
  originalId?: string;
  pendingOperationId?: string;
  /**
   * Where the row stands in the server's conversation: its index in `GET /cases/{id}/messages`, kept from
   * the read that brought it. A committed row without one has not been read back yet, whatever its id,
   * or was stored before rows had one.
   */
  position?: number;
}

/**
 * Title source types for precedence tracking
 */
export type TitleSource = 'user' | 'backend' | 'system';

/**
 * Optimistic operation status
 */
export type OptimisticStatus = 'pending' | 'completed' | 'failed';