/**
 * An archived case: its sentences and the rule "due", for a host that must not
 * load the entry. The Dashboard's case page says the same words as the panel
 * (faultmaven#3576). Why a root module and not the entry: see `deleting.ts`.
 * This file is the door; `lib/cases/archive.ts`, its one import, has none.
 */

export {
  archivingNotice,
  caseArchivedNotice,
  CASE_ARCHIVE_IN_PROGRESS_TEXT,
  CASE_ARCHIVED_TEXT,
  isArchivingDue,
  OPEN_RECORD_LABEL,
} from './lib/cases/archive';
