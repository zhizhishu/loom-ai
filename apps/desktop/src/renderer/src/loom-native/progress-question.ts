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

export type DualBrainInterjectionKind = 'sidecar_status' | 'sidecar_chat' | 'abort' | 'steer' | 'queue'

// Pure short stop commands only; anchored so trailing tasks/instructions are never swallowed.
const dualBrainAbort = /^(?:(?:请|先)?(?:停(?:一下|下|止|了吧)?|暂停(?:一下)?|别(?:跑|做|干)了|取消)|算了[，,]? *别做了|(?:please )?(?:stop|cancel|abort)(?: please)?)$/i

// 0ms status/ETA fast path; extends isProgressQuestion with the dual-brain wording without changing it.
const dualBrainStatusZh =
  /^(?:请问 *)?[你您]?(?:(?:目前|现在|当前) *)?(?:你|您|任务|测试)? *(?:(?:进度|进展|状态)(?: *(?:呢|如何了?|怎么样了?|咋样了?))?|(?:进度|进展|做|跑|进行)?到(?:哪(?:里|儿|一步)?|第几步)(?:了|啦)?|(?:还要|还有)多久(?:能(?:做完|完成|跑完))?|还在(?:做|跑|忙|处理|运行)着?吗|(?:做完|做好|好|完成|搞定|跑完|弄完|卡住|卡)了吗|(?:正在|在)(?:干嘛|干什么|做什么|忙什么)|怎么样了)(?:呢|啊|呀)?$/
const progressRequestZh = /^(?:帮我)?(?:说|报|看|查)(?:一下|下|说)?(?:当前|现在|目前)?(?:进度|进展|状态)(?:吧|呢)?$/
const dualBrainStatusEn =
  /^(?:please )?(?:status|progress|update|any updates?|status update|how(?:'s|’s| is) it going|how are things(?: going)?|how far along(?: are you)?|are you (?:done|stuck)|done yet|(?:are you )?still (?:working|running)|how much longer|eta|what step(?: are (?:you|we) (?:on|at))?|what(?:'s|’s| is) the (?:current )?(?:status|progress|step)|what are you (?:doing|working on))(?: please)?$/i

// Explicit casual/identity/explanation chat phrases; generic short questions are gated separately.
const dualBrainChatZh =
  /^(?:(?:你|您)(?:是|叫)(?:谁|什么(?:名字)?)(?:啊|呀|呢|嘛)?|(?:那)?我(?:是|叫)(?:谁|什么(?:名字)?)(?:啊|呀|呢)?|(?:这|那)?(?:是)?什么(?:意思|情况)(?:啊|呀|呢)?|啥意思(?:啊|呀|呢)?|解释(?:一下|下).*|今天(?:是)?(?:几号|几月几(?:号|日)|星期几|周几)|(?:现在)?(?:是)?几点(?:了|钟)?|(?:谢谢|多谢)(?:你|您|啦|了)?|辛苦(?:了|啦)|(?:你|您)好(?:啊|呀|哇)?|嗨|嘿|哈喽|在吗|在不在)$/
const dualBrainChatEn =
  /^(?:who are you|who am i|what(?:'s|’s| is) (?:your|my) name|hi there|hey there|hello there)$/i

// Task-append markers always belong to the running task, never to the chat sidecar.
const dualBrainAppendStart =
  /(?:^|[，,] *)(?:顺便|顺带|另外|把那个|帮我把|记得|别忘|补充|追加|还要|还得|加一点|还有一点|再(?:加|补|改|跑|帮|做|修|写|建|删|更新|调整|优化)|(?:also|and also|plus|by the way|btw|remember|one more thing|to add|adding|additional(?:ly)?|in addition|supplement)\b)/i

// Commands stay on the task path even when phrased as polite questions.
const taskActions = [
  /改(?!天|日|善|观|变|动|进|版|口|编|装|造|良)|调整|优化|修复|调试|重构|实现|更新|替换|换(?:一个|个|成)|清理|格式化|新建|创建|编写|生成|保存|删|移除|去掉|添加|增加|加(?:上|入|一个|个|一下|注释)/,
  /安装|卸载|部署|发布|提交|推送|合并|回滚|运行|执行|编译|构建|打包|启动|重启|停止|暂停|停一下|取消|打开|关闭|下载|上传|登录|点击|截[图屏]|配置|设置|调用|访问|复制|移动|重命名/,
  /(?:能不能|能|可以|请|帮我|麻烦|先|快|别|不要|去|怎么)(?:停|写|画|做|弄|搞|看|处理|跑|改|查|修|测|删|加)|(?:写|读|跑|查|搜|测|测试|修|注释|看)(?:一下|下|一个|个|入|取|文件|日志|代码|测试|注释|脚本|组件|页面|文档|一遍|一次)|搜索|查看|发送|发给/,
  /\b(?:modify|edit|debug|refactor|implement|create|write|delete|remove|add|insert|replace|execute|compile|install|uninstall|deploy|download|upload|configure|generate|annotate|change|fix|update|commit|push|merge|revert|run|test|build|stop|cancel|abort|start|restart|open|close|read|send|check|find|search|save|clean|format|copy|move|rename|release|patch|apply|set up|look up)\b/i
]

const dualBrainQuestionZh =
  /(?:什么|为啥|怎么|怎样|如何|哪|谁|几(?:号|点|个|天|岁|时|分钟|秒|月|年|楼|$)|多少|多大|多久|多长|多远|是不是|能不能|可不可以|会不会|有没有|要不要|好不好|对不对|行不行|[吗呢么嘛]$)/
const dualBrainQuestionEn =
  /^(?:who|what|why|how|where|when|which|whose|whom|is|are|am|was|were|do|does|did|can|could|will|would|should|may|might|have|has|had)\b/i

// An explanation may quote an action verb; a second imperative is not a quote.
const explanation = /^(?:请)?(?:解释(?:一下|下)|什么是|(?:please )?explain\b|what (?:is|does)\b)/i
const extraInstruction =
  /(?:顺便|记得|帮我|然后|接着|并且|同时|再|并|[，,]) *(?:把|帮|改|写|建|删|跑|查|修|做|弄|加|打开|关闭|安装|部署|提交|推送|执行|运行|顺便|另外|再)|\b(?:and|then|also|please) (?:run|write|change|fix|update|create|add|delete|edit|build|deploy)\b/i

/**
 * 0ms local dual-brain interjection routing: pure stop → abort, status → sidecar_status,
 * casual/explanation questions → sidecar_chat, everything actionable/append/mixed → steer or queue.
 */
export function classifyDualBrainInterjection(raw: string, canSteer: boolean): DualBrainInterjectionKind {
  const task = canSteer ? 'steer' : 'queue'
  if (typeof raw !== 'string' || /[\r\n\u0085\u2028\u2029]/.test(raw)) return task
  const text = raw.trim().replace(/[ \t]+/g, ' ')
  if (!text || text.length > 120 || (text.length > 60 && [...text].length > 60)) return task
  const bare = text.replace(/[?？!！.。~～]+$/, '').trimEnd()
  if (!bare || /[。！？!?；;]/.test(bare)) return task
  if (dualBrainAbort.test(bare)) return 'abort'
  if (isProgressQuestion(text) || dualBrainStatusZh.test(bare) || progressRequestZh.test(bare) || dualBrainStatusEn.test(bare)) return 'sidecar_status'
  if (dualBrainAppendStart.test(bare) || extraInstruction.test(bare)) return task
  if (explanation.test(bare)) return 'sidecar_chat'
  if (taskActions.some(action => action.test(bare))) return task
  if (chatZh.test(bare) || chatEn.test(bare) || dualBrainChatZh.test(bare) || dualBrainChatEn.test(bare)) return 'sidecar_chat'
  return /[?？]$/.test(text) || dualBrainQuestionZh.test(bare) || dualBrainQuestionEn.test(bare) ? 'sidecar_chat' : task
}
