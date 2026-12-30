import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { mintEnvdToken } from '@/lib/api';
import { WAKING_READ } from '@/lib/queryClient';
import { m } from '@/paraglide/messages';
import {
  createWatcher,
  downloadFile,
  type EnvdAuth,
  EnvdError,
  getWatcherEvents,
  killProcess,
  listDir,
  listProcesses,
  makeDir,
  moveEntry,
  removeEntry,
  removeWatcher,
  uploadFile,
} from '../envd-client';
import { DirectoryWatcherController } from './directory-watcher';

function operationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes.set([((bytes.at(6) ?? 0) & 0x0f) | 0x40], 6);
  bytes.set([((bytes.at(8) ?? 0) & 0x3f) | 0x80], 8);
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0'));
  return [
    hex.slice(0, 4).join(''),
    hex.slice(4, 6).join(''),
    hex.slice(6, 8).join(''),
    hex.slice(8, 10).join(''),
    hex.slice(10).join(''),
  ].join('-');
}

/**
 * 一个沙箱的 envd 面数据层:token、文件、进程。token 是无状态 HMAC,
 * 不过期 — 铸一次缓存整个会话(轮换 API token 才作废,那时 401 拦截兜底)。
 */
export function useEnvdAuth(sandboxId: string) {
  return useQuery({
    queryKey: ['envdToken', sandboxId],
    queryFn: async (): Promise<EnvdAuth> => {
      const { envdAccessToken } = await mintEnvdToken(sandboxId);
      return { sandboxId, envdAccessToken };
    },
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}

/**
 * 目录列表。enabled 由调用方裁决:文件动词会唤醒冻结沙箱,所以第一次
 * 浏览必须站在一次显式点击后面(与终端同一条纪律)。
 */
export function useDirectory(
  auth: EnvdAuth | undefined,
  path: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['envdDir', auth?.sandboxId, path],
    queryFn: () => {
      if (!auth) throw new Error(m.workbench_missing_envd_auth());
      return listDir(auth, path);
    },
    enabled: enabled && auth !== undefined,
    // A passive refetch would wake a frozen sandbox (WAKING_READ).
    retry: false,
    ...WAKING_READ,
  });
}

/** 文件动词的 mutation 家族,成功后重扫当前目录。 */
export function useFileMutations(auth: EnvdAuth | undefined) {
  const queryClient = useQueryClient();
  const invalidate = () => {
    if (auth) {
      void queryClient.invalidateQueries({
        queryKey: ['envdDir', auth.sandboxId],
      });
    }
  };
  const requireAuth = (): EnvdAuth => {
    if (!auth) throw new Error(m.workbench_missing_envd_auth());
    return auth;
  };

  const mkdir = useMutation({
    mutationFn: (path: string) => makeDir(requireAuth(), path),
    onSuccess: invalidate,
  });
  const move = useMutation({
    mutationFn: (args: { source: string; destination: string }) =>
      moveEntry(requireAuth(), args.source, args.destination),
    onSuccess: invalidate,
  });
  const remove = useMutation({
    mutationFn: (path: string) => removeEntry(requireAuth(), path),
    onSuccess: invalidate,
  });
  const upload = useMutation({
    mutationFn: (args: { path: string; file: File }) =>
      uploadFile(requireAuth(), args.path, args.file),
    onSuccess: invalidate,
  });
  const download = useMutation({
    mutationFn: async (args: { path: string; name: string }) => {
      const blob = await downloadFile(requireAuth(), args.path);
      // 浏览器侧落盘:临时 object URL + 隐形 <a download>。
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = args.name;
      anchor.click();
      URL.revokeObjectURL(url);
    },
  });

  return { mkdir, move, remove, upload, download };
}

/**
 * 当前目录的实时刷新:envd 的轮询三动词(CreateWatcher → GetWatcherEvents
 * → RemoveWatcher),沙箱里(agent、终端)动了文件,面板 2 秒内自己跟上。
 *
 * 唤醒纪律是这个 hook 的全部难点:GetWatcherEvents 不唤醒(读 daemon
 * 内存,冻结沙箱的盘也不会变),可以放心轮询;Create 只在 active 时发。
 * Remove 交给服务端按物理状态裁决,清理本身绝不唤醒。active 走 ref:
 * 降温/回暖不重跑 effect,单一所有者循环自己看当下状态;冻结保留既有
 * watcher,只有 not_found 才放下旧 ID 并在真实回暖后重建。
 */
export function useDirectoryWatch(
  auth: EnvdAuth | undefined,
  path: string,
  opts: { enabled: boolean; active: boolean },
) {
  const queryClient = useQueryClient();
  const activeRef = useRef(opts.active);
  activeRef.current = opts.active;

  useEffect(() => {
    if (!opts.enabled || !auth) return;
    const watcher = new DirectoryWatcherController({
      create: (operationId) => createWatcher(auth, path, operationId),
      poll: (watcherId) => getWatcherEvents(auth, watcherId),
      remove: async (watcherId) => {
        await removeWatcher(auth, watcherId);
      },
      isActive: () => activeRef.current,
      isNotFound: (error) =>
        error instanceof EnvdError && error.code === 'not_found',
      isRetryable: (error) =>
        !(error instanceof EnvdError) ||
        error.status === 408 ||
        error.status === 429 ||
        error.status >= 500,
      operationId,
      delay: (milliseconds) =>
        new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
      onDirty: (active) => {
        const queryKey = ['envdDir', auth.sandboxId, path];
        if (active) {
          void queryClient.invalidateQueries({ queryKey });
        } else {
          // Mark stale without refetching: ListDir would wake a frozen sandbox.
          void queryClient.invalidateQueries({ queryKey, refetchType: 'none' });
        }
      },
    });

    // The loop runs while the page is visible, as the list it takes the
    // sandbox's state from does (the query library polls a visible page
    // only). A hidden tab kept ticking on the state it had last seen:
    // its sandbox stopped, the watcher went with the shell, and the next
    // tick — the tab still taking the sandbox for active — armed a new
    // one, which is a use. A workbench left open in a background tab
    // cold-started its sandbox every time it stopped (measured
    // 2026-11-19 with this controller against a node: stopped at 6 s,
    // awake at 8 s, again at 16 s, 24 s and 32 s, its twin without a tab
    // stopped throughout).
    //
    // Back in view, the state is still the one the page went away with
    // until the list has been read again: a tick in between found the
    // file events of the time away, took a sandbox frozen meanwhile for
    // active, and re-listed the directory — which thawed it (measured in
    // a browser, 2026-11-20: 4 of 10 with the list 0.7 s away, 7 of 10
    // at 1.5 s). So it waits for a list read after the return.
    let backAt = 0;
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') backAt = Date.now();
    };
    document.addEventListener('visibilitychange', onVisibility);
    const tick = () => {
      if (document.visibilityState === 'hidden') return;
      const listedAt =
        queryClient.getQueryState(['sandboxes'])?.dataUpdatedAt ?? 0;
      if (listedAt >= backAt) void watcher.tick();
    };
    tick();
    const timer = setInterval(tick, 2000);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      watcher.dispose();
    };
  }, [auth, path, opts.enabled, queryClient]);
}

/**
 * 进程表。List 在服务端刻意不唤醒(读 daemon 内存),所以这里可以放心
 * 轮询;只在沙箱有物理容器时开启(active/frozen),停机沙箱没有进程表。
 */
export function useProcesses(auth: EnvdAuth | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['envdProcesses', auth?.sandboxId],
    queryFn: () => {
      if (!auth) throw new Error(m.workbench_missing_envd_auth());
      return listProcesses(auth);
    },
    enabled: enabled && auth !== undefined,
    refetchInterval: 2000,
    retry: false,
  });
}

export function useKillProcess(auth: EnvdAuth | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      pid: number;
      signal: 'SIGNAL_SIGTERM' | 'SIGNAL_SIGKILL';
    }) => {
      if (!auth) throw new Error(m.workbench_missing_envd_auth());
      return killProcess(auth, args.pid, args.signal);
    },
    onSettled: () => {
      if (auth) {
        void queryClient.invalidateQueries({
          queryKey: ['envdProcesses', auth.sandboxId],
        });
      }
    },
  });
}
