import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient();

/**
 * The options of a read that wakes its sandbox — a directory listing, a
 * file's content: read when its pane asks, never because the tab came
 * back into focus or the network did. The library re-reads every mounted
 * query at those two moments, which is right for a read that costs
 * nothing and wrong for these: merely returning to a workbench thawed —
 * or cold-started — a sandbox that had gone to sleep, and a file that had
 * changed in the sandbox meanwhile, read again, replaced an edit not yet
 * saved. Looking must not thaw.
 */
export const WAKING_READ = {
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;
