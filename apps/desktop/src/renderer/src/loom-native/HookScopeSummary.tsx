import { isLocalHookScope, type HookReviewScope } from '../member-catalog-model'
import { uiAttribute } from '../interface-language'

/** Pi freezes one file/task policy (`loom_file_access`) instead of DSH's sandbox pair. */
function piFileAccess(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return (value as { mode?: unknown }).mode
}

/** Display the exact scope supplied by Core; never invent a local device or root. */
export function HookScopeSummary({ scope }: { scope: HookReviewScope }) {
  const local = isLocalHookScope(scope)
  const runtime = scope.adapterKind === 'deepseek-harness' ? 'DSH' : scope.adapterKind
  const labels: Record<string, string> = {
    'read-only': '只读', 'workspace-write': '允许修改工作目录',
    ask: '需要时向你确认', 'on-request': '需要时向你确认', never: '按已授权的权限执行',
    workspace_read_only: uiAttribute('只读工作目录'), workspace_read_write: uiAttribute('读写工作目录'),
    workspace_workflow: uiAttribute('读写文件并处理任务'), native: uiAttribute('使用 Pi 原生权限')
  }
  const show = (value: unknown) => typeof value === 'string' ? labels[value] ?? value : '未提供'
  return <>
    <p>{local ? '本机' : '远程设备'} · {runtime}</p>
    <p>工作目录：{scope.workspaceRoot}</p>
    {local && (scope.adapterKind === 'pi'
      ? <p>{uiAttribute('文件权限：{0}', show(piFileAccess(scope.permissions.values.loom_file_access)))}</p>
      : <><p>文件权限：{show(scope.permissions.values.sandbox_mode)}</p><p>操作确认：{show(scope.permissions.values.approval_policy)}</p></>)}
    <details><summary>绑定的设备和对话</summary><p>设备：{local ? scope.executionHostId : scope.nodeId}</p><p>对话：{scope.campId}</p><p>助手：{scope.memberId}</p></details>
  </>
}
