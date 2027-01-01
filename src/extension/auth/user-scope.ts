/**
 * User Data Scope
 *
 * A sign-in claims what is stored in browser.storage.local for its user, and so
 * removes a prior user's conversations, session and case data when a DIFFERENT
 * user signs in on a shared browser profile (#144). What is removed, and the
 * record of the owner, are the shared UI's (`lib/stored-data.ts`): it writes the
 * data, and claims it again as the panel mounts.
 */

import { claimOwnedStorage } from '@faultmaven/copilot-ui/lib/stored-data';
import { createLogger } from '@faultmaven/copilot-ui/lib/utils/logger';

const log = createLogger('UserScope');

/**
 * Enforce that all at-rest per-user data belongs to `userId`.
 *
 * MUST be called at every identity-establishment write (OAuth callback,
 * dashboard bridge, local login) BEFORE broadcasting auth / reloading the panel,
 * so the subsequent hydrate and session init read clean storage. It never
 * touches the auth/token keys, so a freshly-written credential for the new user
 * survives the purge regardless of call order relative to the token write; nor
 * the endpoints or the first-run flag.
 *
 * Changes nothing when the owner is unchanged. Data with NO recorded owner is
 * removed too: its provenance can't be verified, and a legitimate owner
 * re-fetches it from the backend (not the pins, which are stored here alone).
 * Returns true iff a purge ran.
 *
 * Never throws: a sign-in does not fail over this. The panel's own claim then
 * removes what is left before it reads anything.
 */
export async function enforceUserDataScope(userId: string | undefined | null): Promise<boolean> {
  if (!userId) {
    log.warn('enforceUserDataScope called without a userId; skipping');
    return false;
  }
  try {
    return await claimOwnedStorage(userId);
  } catch (error) {
    log.error('Failed to enforce user data scope', error);
    return false;
  }
}
