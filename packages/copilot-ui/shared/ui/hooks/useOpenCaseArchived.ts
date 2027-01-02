import { createContext, useContext } from 'react';
import { openCaseArchived } from '../../../lib/state/slices/cases-slice';
import { useAppStore } from '../../../lib/state/store';

/** Whether the host says that the open case is archived (`CopilotPanelProps.archived`). */
export const HostSaysArchived = createContext(false);

/** Whether the open case shows as archived: the panel knows it, or the host says so. */
export function useOpenCaseArchived(): boolean {
  const known = useAppStore(openCaseArchived);
  return useContext(HostSaysArchived) || known;
}
