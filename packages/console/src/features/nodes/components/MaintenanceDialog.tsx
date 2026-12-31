import type { NodeView } from '@dormice/shared';
import { toast } from 'sonner';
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
import { m } from '@/paraglide/messages';
import { useSetNodeMaintenance } from '../hooks/useNodes';

/**
 * 维护窗口的开关确认。进入:网关不再落位、节点把 active/frozen 全部
 * 停壳(盘保留)、新建与唤醒 503;等节点页变成「已静止」后操作者 ssh
 * 动手(reboot、升级 docker 等)。退出:节点恢复接收,沙箱按需冷唤醒。
 * 宿主动作本身不在控制台里做(拍板点 ⑦)。
 */
export function MaintenanceDialog({
  node,
  open,
  onOpenChange,
}: {
  node: NodeView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const mutation = useSetNodeMaintenance();
  const draining = !node.draining;
  const submit = () =>
    mutation.mutate(
      { id: node.id, draining },
      {
        onSuccess: () =>
          toast.success(
            draining
              ? m.nodes_maintenance_entered({ id: node.id })
              : m.nodes_maintenance_left({ id: node.id }),
          ),
        onError: (error) => toast.error(error.message),
      },
    );

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {draining
              ? m.nodes_maintenance_enter_title({ id: node.id })
              : m.nodes_maintenance_exit_title({ id: node.id })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {draining
              ? m.nodes_maintenance_enter_desc()
              : m.nodes_maintenance_exit_desc()}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{m.common_cancel()}</AlertDialogCancel>
          <AlertDialogAction
            variant={draining ? 'destructive' : 'default'}
            onClick={submit}
          >
            {draining
              ? m.nodes_menu_maintenance_enter()
              : m.nodes_menu_maintenance_exit()}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
