import type { NodeView } from '@dormice/shared';
import { Badge } from '@/components/ui/badge';
import { ago } from '@/features/sandboxes/format';
import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages';

/**
 * 维护窗口的三态,从 NodeView 派生(网关不存「已静止」):读数
 * active+frozen+restoring === 0 就是静止。离线优先 — 重启窗口里节点
 * 本来就读不到,这时不该说「排空」;没有读数同样不敢说静止。
 */
export type DrainState = 'draining' | 'quiesced' | 'offline';

export function drainStateOf(node: NodeView): DrainState | null {
  if (!node.draining) return null;
  if (!node.reachable || node.reading === null) return 'offline';
  return drainingCount(node) === 0 ? 'quiesced' : 'draining';
}

/** 还在壳里的沙箱数:active + frozen + restoring — 维护窗口要它们归零。 */
export function drainingCount(node: NodeView): number {
  const byState = node.reading?.sandboxes.byState;
  if (byState === undefined) return 0;
  return byState.active + byState.frozen + byState.restoring;
}

/**
 * 维护窗口徽章:排空(琥珀,带还剩几台)/ 已静止(绿,可以动手)/
 * 节点离线(灰,重启窗口里)。不维护时什么都不显示。
 */
export function MaintenanceBadge({ node }: { node: NodeView }) {
  const state = drainStateOf(node);
  if (state === null) return null;
  if (state === 'offline') {
    return (
      <Badge variant="secondary" title={m.nodes_maintenance_offline_hint()}>
        {m.nodes_maintenance_offline()}
      </Badge>
    );
  }
  if (state === 'quiesced') {
    return (
      <Badge
        variant="outline"
        className="border-transparent bg-emerald-500/10 font-medium text-emerald-600 dark:text-emerald-400"
        title={m.nodes_maintenance_quiesced_hint()}
      >
        {m.nodes_maintenance_quiesced()}
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      className="border-transparent bg-amber-500/10 font-medium text-amber-600 dark:text-amber-400"
    >
      {m.nodes_maintenance_draining({ n: drainingCount(node) })}
    </Badge>
  );
}

/** /var/run/reboot-required 在:系统等一次重启完成更新(如 libc6);维护窗口里由操作者安排。 */
export function RebootRequiredBadge({ node }: { node: NodeView }) {
  if (node.reading?.host.rebootRequired !== true) return null;
  return (
    <Badge
      variant="outline"
      className="border-transparent bg-amber-500/10 font-medium text-amber-600 dark:text-amber-400"
      title={m.nodes_reboot_required_hint()}
    >
      {m.nodes_reboot_required()}
    </Badge>
  );
}

/**
 * 可达/不可达:网关的裁决(两个自报间隔内报到过),这里只显示。点的
 * 颜色与沙箱五态的点同一套语言;最后报到时刻挂在 title 里。
 */
export function ReachableBadge({ node }: { node: NodeView }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-sm"
      title={
        node.lastCheckInAt === null
          ? m.nodes_never_checked_in()
          : m.nodes_last_check_in({ ago: ago(node.lastCheckInAt) })
      }
    >
      <span
        className={cn(
          'size-2 rounded-full',
          node.reachable ? 'bg-emerald-500' : 'bg-red-500',
        )}
      />
      {node.reachable ? m.nodes_reachable() : m.nodes_unreachable()}
    </span>
  );
}

/**
 * 配置漂移标记:节点报的版本对网关当前版本(getConfig.configVersion)。
 * 相等=已同步;落后=琥珀,并说落后几版(下一拍就拉齐,一直落后是那台
 * 应用不上);null=还没有副本,节点在拿到第一份之前不开门。网关版本还
 * 没读到时只显示节点自报的数字,不猜。
 */
export function ConfigBadge({
  version,
  current,
}: {
  version: number | null;
  current: number | undefined;
}) {
  if (version === null) {
    return (
      <Badge variant="secondary" title={m.nodes_config_none_hint()}>
        {m.nodes_config_none()}
      </Badge>
    );
  }
  if (current === undefined || version > current) {
    return <span className="tabular-nums">v{version}</span>;
  }
  if (version === current) {
    return (
      <Badge variant="outline" className="font-normal">
        {m.nodes_config_synced()}
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      className="border-transparent bg-amber-500/10 font-medium text-amber-600 dark:text-amber-400"
      title={`v${version} → v${current}`}
    >
      {m.nodes_config_behind({ n: current - version })}
    </Badge>
  );
}
