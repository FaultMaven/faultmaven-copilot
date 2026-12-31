/**
 * An archived case, and one that will be (contract 19.13.0, faultmaven#3576).
 * `GET /cases/{case_id}` carries `archive` once the case is archived: it is
 * read-only, in no list, and its content is in its record, which the Dashboard
 * shows. `archives_at` is set from 14 days before the earliest time a finished
 * case can be archived; a daily job does it, so the time can be in the past.
 * A server older than 19.13.0 sends neither.
 */

/** What an archived case is, for every surface that says it. */
export const CASE_ARCHIVED_TEXT = 'This case was archived and is read-only.';
/** The link to the case's page in the Dashboard. */
export const OPEN_RECORD_LABEL = 'Open the record';
/** A title that was not written because the case is being archived (503). */
export const CASE_ARCHIVE_IN_PROGRESS_TEXT = 'This case is being archived. Try again in a minute.';

/** The day an instant falls on for the viewer, in the UI's language. */
function viewerDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

/** The line shown where the composer would be. */
export function caseArchivedNotice(archivedAt: string): string {
  return `This case was archived on ${viewerDate(archivedAt)} and is read-only.`;
}

/** Whether the case can be archived at any time now: its date has come. */
export function isArchivingDue(archivesAt: string, now: number = Date.now()): boolean {
  return new Date(archivesAt).getTime() <= now;
}

/**
 * What a finished case says about its coming archiving, or null with no date.
 * Only the driver can ask, so only the driver is told that a question moves it.
 */
export function archivingNotice(
  archivesAt: string | null | undefined,
  viewerDrives: boolean,
  now: number = Date.now(),
): string | null {
  if (!archivesAt) return null;
  const after = 'After that you can read it, but you cannot ask more questions about it.';
  if (isArchivingDue(archivesAt, now)) return `This case will be archived soon. ${after}`;
  const ahead = `This case will be archived on ${viewerDate(archivesAt)}. ${after}`;
  return viewerDrives ? `${ahead} A question asked before then keeps it open for another 90 days.` : ahead;
}
