---
document_type: contract
contract: runtime-platform-admission-v1
status: accepted
source_version: v1.28
last_updated: 2026-08-24
---

# Runtime Platform Admission v1

本合同拥有 Product Runtime 在精确主机平台上的产品级准入字段、错误和消费规则。准入理由见
ADR-0210；本机 discovery、Installation、Probe 与
Ready 仍由 [Runtime Launch and Verification v7](runtime-launch-and-verification-v7.md)拥有。

## 1. Closed types

```ts
export type HostPlatformKey =
  | 'macos-arm64'
  | 'macos-x64'
  | 'windows-x64'

export type RuntimePlatformAdmissionStatus =
  | 'qualified'
  | 'not_qualified'
  | 'unsupported'
  | 'disabled'

export type RuntimePlatformAdmissionReasonCode =
  | 'runtime_platform.qualification_evidence_missing'
  | 'runtime_platform.adapter_not_implemented'
  | 'runtime_platform.upstream_unsupported'
  | 'runtime_platform.authentication_unqualified'
  | 'runtime_platform.session_unqualified'
  | 'runtime_platform.builtin_transport_unqualified'
  | 'runtime_platform.lifecycle_unqualified'
  | 'runtime_platform.filesystem_semantics_unqualified'

export interface RuntimePlatformAdmission {
  runtimeKind: AdapterKind
  platform: HostPlatformKey
  status: RuntimePlatformAdmissionStatus
  reasonCode: RuntimePlatformAdmissionReasonCode | null
  evidenceRevision: string | null
}
```

`evidenceRevision` 是不可变、digest-bound 的资格证据标识，不是自由文本、构建时间或“最近测试”标签。
`qualified` 要求 `reasonCode = null` 且 `evidenceRevision != null`；其他状态要求稳定 `reasonCode` 且
`evidenceRevision = null`。未知枚举值 fail closed。

`HostPlatformKey` 不拥有最低 OS 版本、WSL、文件系统或存储位置。Windows 10 22H2+/Windows 11、native x64 与
local NTFS 由 Host/Storage Admission 独立检查；通过它们仍不能替代某一 Adapter 的 Runtime Platform Admission。

## 2. Authority and projection

Rust `AgentRuntimeAdapter` Registry 为唯一真源，并必须为 Product Runtime Catalog 中每个
`AdapterKind × shipped HostPlatformKey` 返回一行。Core Snapshot 投影完整矩阵；TypeScript、Renderer、Migration
和测试不得维护第二份 allowlist 或从 `process.platform` 推断状态。

## 3. Admission effects

| Consumer | `qualified` | `not_qualified` | `unsupported` | `disabled` |
| --- | --- | --- | --- | --- |
| automatic discovery / availability check | allowed | omitted | omitted | omitted（只识别） |
| managed Installation create/relocate | allowed | denied | denied | denied |
| Onboarding / Member selection | enabled | disabled: `Windows 尚未验证` | disabled: `此平台不支持` | disabled: `已禁用` |
| diagnostics | platform row + machine facts | platform row only | platform row only | platform row only |
| AgentRun preflight | continue | `runtime_platform_not_qualified` | `runtime_platform_unsupported` | `runtime_disabled_by_policy` |
| migration/default materialization | allowed | forbidden | forbidden | forbidden |

`disabled` 是 LOOM 自有决定（Claude 禁用，2026-11-18）：`claude-code-cli` 在所有平台的准入都是
`disabled`（`reasonCode = runtime_platform.upstream_unsupported`，`evidenceRevision = null`），
只识别（PATH/文件存在仍可被发现），不启动任何进程——所有 launch purpose 都被拒绝。它与
`unsupported`（上游/平台不支持）和 `not_qualified`（缺资格证据）是三种不同的结论；Windows 本地
资格覆盖也不得把它翻回 `qualified`。

Machine states such as `not_installed`, `needs_login`, `probe_failed`, `light_ready` or `ready` are unreachable until
platform admission is `qualified` and cannot encode either denied state.

## 4. Existing configuration preservation

An existing Member Runtime Configuration that becomes unqualified remains readable. A version-checked update may preserve
its Runtime subobject exactly while changing unrelated profile fields. It may not change any Runtime/model/permission
field, re-materialize defaults, create an Installation, or execute. A caller attempting such a Runtime change receives
`runtime_platform_not_qualified` or `runtime_platform_unsupported`; the error points to the Runtime field rather than
rejecting unrelated profile edits.

## 5. Qualification evidence

An Adapter becomes `qualified` only after its own reproducible evidence covers discovery, executable identity,
authentication, first run, Session continuation, Built-in Tool v14, approval, cancellation, final boundary, process-tree
cleanup and planned shutdown. Infrastructure tests for ACP, stdio or one-shot shapes are necessary but do not qualify
other Adapter identities.

Grok Build 使用独立的 `macos-arm64-grok-build-v2`、`macos-x64-grok-build-v1` 与
`windows-x64-grok-build-v1` digest-bound evidence；macOS arm64 v1 保留为历史 artifact。每份当前证据分别且
仅可使其精确的 `grok-build × HostPlatformKey` 行为 `qualified`，三个宿主平台不得互相继承 evidence digest；
其他 Adapter 的任意平台行同样不能继承 Grok 证据。

## References

- ADR-0210
- [Runtime Catalog Boundaries](../architecture/runtime-catalog-boundaries.md)
- [Runtime compatibility register](../runtime-compatibility.md)

> 历史来源说明：本文引用的版本决定、实施计划与验收证据原属已退役的 docs/versions 目录，当前文档树不再提供，只能从 Git 历史取得；这些历史标签与结论不代表当前实现、验收或资格状态。
