import {
  focusManager,
  onlineManager,
  QueryObserver,
} from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { queryClient, WAKING_READ } from './queryClient';

describe('the console query client', () => {
  it('re-reads a mounted read when the tab regains focus or the network comes back — and never one that wakes its sandbox', async () => {
    const reads = { free: 0, waking: 0 };
    const free = new QueryObserver(queryClient, {
      queryKey: ['a read that costs nothing'],
      queryFn: async () => ++reads.free,
    });
    const waking = new QueryObserver(queryClient, {
      queryKey: ['a read that wakes its sandbox'],
      queryFn: async () => ++reads.waking,
      ...WAKING_READ,
    });
    // What the provider does for the app: the client listens for focus
    // and for the network from here on.
    queryClient.mount();
    const unsubscribe = [free.subscribe(() => {}), waking.subscribe(() => {})];
    try {
      await expect.poll(() => reads).toEqual({ free: 1, waking: 1 });
      // Away and back, then offline and back: the two moments at which
      // the library re-reads every mounted query unless told otherwise.
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await expect.poll(() => reads.free).toBe(2);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await expect.poll(() => reads.free).toBe(3);
      expect(reads.waking).toBe(1);
    } finally {
      for (const stop of unsubscribe) stop();
      queryClient.unmount();
      focusManager.setFocused(undefined);
      queryClient.clear();
    }
  });
});
