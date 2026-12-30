// SPDX-License-Identifier: MIT
// Copyright (c) 2026 rokbot contributors
// Adapted from reference/rokbot packages/host/src/kernel/engine/turn-steer.ts:491-535
// (SHA 018a21838cb50f0ce02c289e1071efd7a2dca676); shortened to conservative whole-sentence classification.
// Redirect phrases deliberately exclude pure stop/cancel phrases so suggestions use steer, not cancel.

const progressZh =
  /^(?:请问 *)?(?:(?:目前|现在|当前) *)?(?:(?:任务|测试)?(?:进度|进展) *(?:呢|如何了?|怎么样了?|咋样了?)?|(?:做|跑)到哪(?:里|儿)?(?:了|一步了)|(?:还要|还有)多久|还在(?:做|跑)吗|(?:做完|完成|搞定)了吗|卡住了吗)$/

const progressEn =
  /^(?:status|progress|update|any updates?|status update|how far along(?: are you)?|are you done|done yet|still (?:working|running)|how much longer|eta)$/i

/** 纯进度短问：先验原长度与原始换行，再 trim/收尾标点；整句匹配，不解析指令。 */
export function isProgressQuestion(text: string): boolean {
  if (text.length > 48 || /[\r\n\u0085\u2028\u2029]/.test(text)) return false
  const s = text.trim().replace(/[ \t]+/g, ' ').replace(/[?？!！.。]+$/g, '').trimEnd()
  return progressZh.test(s) || progressEn.test(s)
}

export type RootRunLike = {
  status: string
  invocationKind?: string | null
  a2aDepth?: number | null
  a2aParentAgentRunId?: string | null
  a2aRootAgentRunId?: string | null
}

/** Only the active top-level user tasks count; A2A children keep their own ownership. */
export function isActiveRootRun(run: RootRunLike): boolean {
  if (run.status !== 'queued' && run.status !== 'running' && run.status !== 'waiting') return false
  if (run.invocationKind === 'a2a' || run.invocationKind === 'gather_completion') return false
  if ((run.a2aDepth ?? 0) > 0 || run.a2aParentAgentRunId || run.a2aRootAgentRunId) return false
  return true
}

export type MidturnKind = 'progress' | 'supplement' | 'redirect' | 'separate' | 'chat'

/** Pure data result: callers bind the explicit action for each kind; no callbacks live in classification. */
export type MidturnClassification = { kind: MidturnKind }

function shortWholeSentence(text: string): string | null {
  if (typeof text !== 'string' || text.length > 48 || /[\r\n\u0085\u2028\u2029@＠]/u.test(text)) return null
  const s = text.trim().replace(/[ \t]+/g, ' ')
  return s || null
}

// Optional trailing clause must start with a real non-space token; a bare colon/space never matches.
const trailingZh = '(?:[:：，,、。.!！?？\\s]+(?=\\S).*)?$'

// Redirect/switch-approach phrases adapted from turn-steer.ts CANCEL_OR_REDIRECT_* but without
// any pure stop/cancel phrases: these suggestions must route through existing steer capability.
const redirectZh = new RegExp(
  '^(?:换个方法|换个方向|换个方式|换方式|换个思路|换个快办法|换个方案|换方案|换一种方式|换一种方法|换条路|改向|改为|'
  + '不要用(?:这个|那个|这|那)?(?:方案|方法|方式|思路)了?[，,]\\s*(?:换|改)(?:一个|个|一种)?|'
  + '直接测|直接发|直接回复|跳过这步|跳过)' + trailingZh
)
const redirectEn =
  /^(?:try (?:another|a different|a faster) (?:way|approach|method)|switch (?:approach|method)|change (?:approach|method|of plan)|use another (?:approach|method)|skip this step|just (?:test|send) it)(?:[,.:;!?\s-]+(?=\S).*)?$/i

// Conservative explicit supplement markers or short "顺便…" additions; never inferred from arbitrary text.
const supplementZh = new RegExp(
  '^(?:补充(?:一下|一点|一句|说明|线索|背景|要求|信息)?|再补充(?:一下|一点|一句)?|另外补充(?:一下|一点)?|'
  + '顺便补充(?:一下|一点)?|顺便(?:兼容|加|补|支持|适配|处理)(?:一下|下|一点)?[^，。,.!?！？\\s]{1,24}|'
  + '追加(?:一下|一点|要求|说明|线索)?|增加约束|再加一点|加一点|还有一点|另外一点)' + trailingZh
)
const supplementEn =
  /^(?:to add|adding (?:context|this|a note)|one more thing|additional (?:context|note|info|constraint)|more context|supplement(?:ing)?|addendum|also note|plus)(?:[\s:,.!?;-]+(?=\S).*)?$/i

// Conservative new-task markers plus short unrelated lookup phrases.
const newTaskZh = new RegExp(
  '^(?:(?:另起|另开|新开|新建|新起|独立|单独)(?:一个|一项|个|项)?(?:任务|对话|会话|工作)|'
  + '(?:新任务|另起任务|独立任务|另一个任务)|'
  + '(?:顺便|顺带|另外)(?:帮我)?(?:查|看|搜|问|找)(?:一下)?[^，。,.!?！？\\s]{1,24})' + trailingZh
)
const newTaskEn =
  /^(?:new task|new thread|separate task|another task|by the way,? (?:check|look up|search|find)|also,? (?:check|look up|search|find))\b.*$/i

// Short whole-sentence casual chat only; task words always disqualify it.
const chatZh =
  /^(?:你好|您好|嗨|嘿|哈喽|早上好|上午好|中午好|下午好|晚上好|早安|晚安|午安|在吗|在不在|谢谢|谢谢你|多谢|辛苦了|哈哈+|呵呵+|嘿嘿+|好的|收到|嗯+|明白|懂了|赞|厉害|吃了吗|吃饭了吗|睡了吗|讲个笑话|无聊|陪我聊聊|今天心情不太好|心情不太好|心情不好|今天心情不好|不开心|有点难过)$/
const chatEn =
  /^(?:hi|hello|hey|good morning|good afternoon|good evening|good night|thanks|thank you|thx|haha+|lol|ok|okay|got it|cool|nice|great|you there|are you there|tell me a joke|what'?s the weather)$/i

/**
 * Single conservative whole-sentence classifier for running-turn hints.
 * Progress/separate/chat are safe without steer; supplement/redirect require an exact current steer target.
 */
export function classifyMidturn(text: string, exactSteer: boolean): MidturnClassification | null {
  const normalized = shortWholeSentence(text)
  if (!normalized) return null
  if (isProgressQuestion(normalized)) return { kind: 'progress' }
  const bare = normalized.replace(/[?？!！.。~～]+$/g, '').trimEnd()
  if (newTaskZh.test(bare) || newTaskEn.test(bare)) return { kind: 'separate' }
  if (chatZh.test(bare) || chatEn.test(bare)) return { kind: 'chat' }
  if (!exactSteer) return null
  if (redirectZh.test(bare) || redirectEn.test(bare)) return { kind: 'redirect' }
  if (supplementZh.test(bare) || supplementEn.test(bare)) return { kind: 'supplement' }
  return null
}
