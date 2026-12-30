import type { Sandbox } from '@dormice/shared';
import {
  Link,
  useBlocker,
  useNavigate,
  useParams,
} from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@/components/ui/resizable';
import { useIsMobile } from '@/hooks/use-mobile';
import { m } from '@/paraglide/messages';
import { DestroySandboxButton } from '../components/DestroySandboxButton';
import { EditPolicyDialog } from '../components/EditPolicyDialog';
import { LifecycleCountdown } from '../components/LifecycleCountdown';
import { RebuildSandboxButton } from '../components/RebuildSandboxButton';
import { RestoreCard } from '../components/RestoreCard';
import { SandboxStateBadge } from '../components/SandboxStateBadge';
import { FilePreviewPane } from '../components/workbench/FilePreviewPane';
import { FileTreePane } from '../components/workbench/FileTreePane';
import { MonitorRail } from '../components/workbench/MonitorRail';
import { TerminalPane } from '../components/workbench/TerminalPane';
import type { EnvdEntry } from '../envd-client';
import { useSandbox } from '../hooks/useSandboxes';

/**
 * 一个沙箱的工作台(2026-07-18 monitor 方案拍板,取代六 tab):左文件树、
 * 中间预览+终端竖分、右监视栏常驻 — "真电脑"的样子,观察面不再藏进
 * tab。基础信息仍从 2 秒轮询的列表缓存里选(列表是 daemon 唯一的读,
 * 不发明第二个端点);文件/进程/终端走 envd 面 — 与官方 e2b SDK 同一条
 * wire。
 *
 * 两条纪律撑起整个版式:
 * - 看不解冻:右栏全是只读观察(指标/进程/活动服务端刻意不 wake),
 *   常驻无害;文件树与终端各自把第一次使用挡在显式点击后面 — 没有
 *   中央闸门,每个窗格自己裁决(单一裁决点)。
 * - 工作台全宽 + 锁视口:列表页是"读",限宽利于扫读;工作台是"干活",
 *   宽度即生产力(RULES/前端.md 容器宽度的拍板例外)。窄屏(<768px)
 *   退化为普通纵向滚动流,可拖分栏在触屏上本来就不成立。
 */
export function SandboxDetailPage() {
  const { name } = useParams({ from: '/_app/sandboxes/$name' });
  const navigate = useNavigate({ from: '/sandboxes/$name' });
  const { sandbox, isSuccess, silent } = useSandbox(name);
  // The list this page reads lacks a node: what it shows of this sandbox
  // is the last it saw, and a sandbox it cannot find may only be out of
  // sight. Said in the list page's own words.
  const silentNote = silent.length > 0 && (
    <Alert variant="destructive" className="shrink-0">
      <AlertDescription
        title={silent.map((s) => `${s.nodeId}: ${s.why}`).join('\n')}
      >
        {m.sandboxes_silent_nodes({
          nodes: silent.map((s) => s.nodeId).join(m.common_name_separator()),
        })}
      </AlertDescription>
    </Alert>
  );
  if (!sandbox) {
    if (!isSuccess) return null;
    if (silentNote) return <div className="p-4 md:p-6">{silentNote}</div>;
    return (
      <Empty className="m-4 border border-dashed md:m-6">
        <EmptyHeader>
          <EmptyTitle>{m.workbench_not_found_title({ name })}</EmptyTitle>
          <EmptyDescription>{m.workbench_not_found_desc()}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            variant="outline"
            size="sm"
            nativeButton={false}
            render={<Link to="/sandboxes" />}
          >
            {m.workbench_back_to_list()}
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  // 选中文件和窗格状态都属于这个 ID。同名重建时一起清空。
  return (
    <SandboxWorkbench
      key={sandbox.id}
      sandbox={sandbox}
      silentNote={silentNote}
    />
  );
}

function SandboxWorkbench({
  sandbox,
  silentNote,
}: {
  sandbox: Sandbox;
  silentNote: ReactNode;
}) {
  const navigate = useNavigate({ from: '/sandboxes/$name' });
  const [selected, setSelected] = useState<EnvdEntry | null>(null);
  const isMobile = useIsMobile();

  // The edit area holds text that is not in the sandbox yet (the preview
  // pane says so), and the step waiting on the operator's answer. One
  // question stands before every way of taking the open file out of the
  // editor: opening another file, renaming it (or a directory above it),
  // leaving the page, closing the tab. Each of those used to
  // drop the edit without a word — clicking another file was, in effect,
  // the discard gesture.
  const [dirty, setDirty] = useState(false);
  const [waiting, setWaiting] = useState<(() => void) | null>(null);
  const leave = (then: () => void) => {
    if (dirty) setWaiting(() => then);
    else then();
  };
  const blocker = useBlocker({
    shouldBlockFn: () => dirty,
    enableBeforeUnload: () => dirty,
    withResolver: true,
  });
  const stay = () => {
    setWaiting(null);
    blocker.reset?.();
  };
  const discard = () => {
    setWaiting(null);
    if (waiting) waiting();
    else blocker.proceed?.();
  };

  const header = (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        {/* A name may be 128 characters: cut here, whole in the title — left
            to its width it pushed the state and the countdown off the page. */}
        <h1
          className="min-w-0 truncate font-mono text-xl font-medium"
          title={sandbox.name}
        >
          {sandbox.name}
        </h1>
        <SandboxStateBadge state={sandbox.state} />
        <LifecycleCountdown sandbox={sandbox} />
      </div>
      <div className="flex items-center gap-2">
        <EditPolicyDialog sandboxes={[sandbox]} />
        <RebuildSandboxButton name={sandbox.name} />
        <DestroySandboxButton
          name={sandbox.name}
          // The operator has just confirmed destroying the sandbox: an
          // unsaved edit to one of its files has nowhere left to go.
          onDestroyed={() =>
            navigate({ to: '/sandboxes', ignoreBlocker: true })
          }
        />
      </div>
    </header>
  );

  const restore = (sandbox.state === 'archived' ||
    sandbox.state === 'restoring') && <RestoreCard sandbox={sandbox} />;

  const unsavedDialog = (
    <AlertDialog
      open={waiting !== null || blocker.status === 'blocked'}
      onOpenChange={(open) => {
        if (!open) stay();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {m.workbench_unsaved_title({ name: selected?.name ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {m.workbench_unsaved_desc()}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{m.workbench_unsaved_keep()}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={discard}>
            {m.workbench_unsaved_discard()}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  if (isMobile) {
    // 窄屏:普通纵向滚动流,窗格装进定高框(它们全是 h-full flex-col,
    // 装进什么高度都成立),右栏卡片自然流淌。
    return (
      <div className="flex w-full flex-col gap-3 p-4">
        {header}
        {silentNote}
        {restore}
        {unsavedDialog}
        <div className="h-[40vh] overflow-hidden rounded-xl border bg-card">
          <FileTreePane
            sandbox={sandbox}
            selected={selected}
            onSelect={setSelected}
            leave={leave}
          />
        </div>
        <div className="h-[50vh] overflow-hidden rounded-xl border bg-card">
          <FilePreviewPane
            sandbox={sandbox}
            selected={selected}
            onClear={() => setSelected(null)}
            onDirtyChange={setDirty}
          />
        </div>
        <div className="h-[50vh] overflow-hidden rounded-xl border bg-card">
          <TerminalPane sandbox={sandbox} />
        </div>
        <div className="overflow-hidden rounded-xl border bg-card">
          <MonitorRail sandbox={sandbox} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-3 p-4">
      {header}
      {silentNote}
      {restore}
      {unsavedDialog}
      <ResizablePanelGroup
        orientation="horizontal"
        className="min-h-0 flex-1 overflow-hidden rounded-xl border bg-card"
      >
        <ResizablePanel defaultSize={17} minSize={12}>
          <FileTreePane
            sandbox={sandbox}
            selected={selected}
            onSelect={setSelected}
            leave={leave}
          />
        </ResizablePanel>
        <ResizableHandle />
        <ResizablePanel defaultSize={56} minSize={30}>
          <ResizablePanelGroup orientation="vertical">
            <ResizablePanel defaultSize={56} minSize={20}>
              <FilePreviewPane
                sandbox={sandbox}
                selected={selected}
                onClear={() => setSelected(null)}
                onDirtyChange={setDirty}
              />
            </ResizablePanel>
            <ResizableHandle />
            <ResizablePanel defaultSize={44} minSize={20}>
              <TerminalPane sandbox={sandbox} />
            </ResizablePanel>
          </ResizablePanelGroup>
        </ResizablePanel>
        <ResizableHandle />
        <ResizablePanel defaultSize={27} minSize={20}>
          <MonitorRail sandbox={sandbox} />
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}
