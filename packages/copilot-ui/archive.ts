/**
 * An archived case's sentences and the rule "due", for a host that must not load
 * the entry (faultmaven#3576). Why a root module: see `deleting.ts`.
 */
export {
  archivingNotice, caseArchivedNotice, CASE_ARCHIVE_IN_PROGRESS_TEXT, CASE_ARCHIVED_TEXT, isArchivingDue, OPEN_RECORD_LABEL,
} from './lib/cases/archive';
