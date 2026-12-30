/**
 * How a user's own message is rendered, for a host that must not load the
 * entry — the cross-repo door.
 *
 * WHY A ROOT MODULE AND NOT THE ENTRY. The Dashboard's Transcript tab shows the
 * same messages as the panel. It may not import this package's entry, which
 * pulls the panel, the host store and the transport into its eager graph
 * (ADR-016 D3), nor a `shared/` path, which its import rule refuses. The
 * component travels rather than the splitter alone, so the two surfaces cannot
 * differ. It reaches React and `lib/utils/user-text.ts`, and nothing else.
 */

export { UserText } from './shared/ui/components/UserText';
