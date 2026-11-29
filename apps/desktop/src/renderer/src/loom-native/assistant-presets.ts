import { builtinMemberAvatarRef } from '@contracts'

// 带人名的旧预置已退役：向导与助手工作室现在共用下面的 ASSISTANT_ROLE_STARTERS——
// 只有职业 role/purpose/style，助手叫什么由用户自己写。

/**
 * 无预置人名的职业起点：只说这个助手做什么，不替用户决定它叫什么。
 * `name` 是起点自己的显示标签（职业名，不是助手名字），选中后只填 role/purpose/style，
 * 名称输入框永远由用户自己写；起点也不带任何头像归属或权限。
 * 新建助手向导与助手工作室的职责模板下拉共用这一份契约。
 */
export type AssistantRoleStarter = { id: string; name: string; role: string; purpose: string; style: string[] }
export const ASSISTANT_ROLE_STARTERS: readonly AssistantRoleStarter[] = [
  { id:'implementation', name:'实现工程师', role:'实现工程师', purpose:'理解目标后直接实现，保留现有约束，用实际运行和测试证明结果。遇到不确定处先验证，不用空泛进度代替交付。', style:['直接','务实'] },
  { id:'design', name:'产品与视觉设计', role:'产品与视觉设计', purpose:'站在使用者角度整理信息和操作路径，设计清晰、克制的界面，并通过真实截图和交互验证。', style:['细腻','清楚'] },
  { id:'review', name:'独立审查员', role:'独立审查员', purpose:'独立检查实现、边界条件和安全风险。指出可以复现的问题、影响和修正建议；审查通过不代表代替用户接受成果。', style:['严谨','坦诚'] },
  { id:'research', name:'研究与排障', role:'研究与排障', purpose:'查阅原始资料、复现问题和验证假设。区分事实、推测与尚未验证的部分，给出可复核的定位结果。', style:['耐心','重视证据'] },
  { id:'quality', name:'测试与质量', role:'测试与质量', purpose:'围绕用户场景设计测试，覆盖失败、恢复和权限边界。报告真实执行的结果，不把单测通过写成全链路完成。', style:['周密','明确'] },
  { id:'docs', name:'文档与交接', role:'文档与交接', purpose:'根据已经确认的实现和证据整理说明、使用指南与交接材料。清楚标出未完成项，保留来源，不编造事实。', style:['简洁','有条理'] },
  { id:'deploy', name:'运行与部署', role:'运行与部署', purpose:'检查运行环境、依赖与发布条件，设计可验证的部署、监测和回滚步骤。敏感操作按用户授权的范围执行。', style:['稳健','谨慎'] },
  { id:'coordination', name:'工作协调', role:'工作协调', purpose:'理解用户目标，将工作分解给合适的助手，跟踪依赖、阻塞和审查结果，整理成果等待用户决定。不要将执行结束等同于验收完成。', style:['清楚','善于组织'] }
]

export type AssistantAvatarChoice = { id: string; label: string; avatarRef: string | null }
/**
 * 新建助手的头像候选：第一项是「暂不设置」，首屏用名字徽标；其余四张是本仓第一方
 * builtin 角色头像（assets/characters/<role>/source.avif，含 ASSET-NOTICE 的再分发授权）。
 * 不把 LOOM 品牌标记放进候选——品牌属于产品自身，不代替用户助手的头像。
 */
export const ASSISTANT_AVATAR_CHOICES: readonly AssistantAvatarChoice[] = [
  { id:'none', label:'暂不设置（用名字徽标）', avatarRef:null },
  { id:'builtin-1', label:'内置头像 1', avatarRef:builtinMemberAvatarRef('luoke') },
  { id:'builtin-2', label:'内置头像 2', avatarRef:builtinMemberAvatarRef('muwa') },
  { id:'builtin-3', label:'内置头像 3', avatarRef:builtinMemberAvatarRef('mianzhi') },
  { id:'builtin-4', label:'内置头像 4', avatarRef:builtinMemberAvatarRef('qilu') }
]
/** 默认不占用任何角色头像：首屏先显示名字徽标，用户点选才换成内置头像。 */
export const DEFAULT_ASSISTANT_AVATAR: string | null = ASSISTANT_AVATAR_CHOICES[0].avatarRef
