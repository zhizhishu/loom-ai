// SPDX-License-Identifier: MIT
// Copyright (c) 2026 rokbot contributors
// Adapted from reference/rokbot packages/host/src/kernel/engine/turn-steer.ts:491-505
// (SHA 018a21838cb50f0ce02c289e1071efd7a2dca676); shortened to pure whole-sentence matching.

const progressZh =
  /^(?:请问 *)?(?:(?:目前|现在|当前) *)?(?:(?:任务|测试)?(?:进度|进展) *(?:呢|如何了?|怎么样了?|咋样了?)?|(?:做|跑)到哪(?:了|一步了)|(?:还要|还有)多久|还在(?:做|跑)吗|(?:做完|完成|搞定)了吗|卡住了吗)$/

const progressEn =
  /^(?:status|progress|update|any updates?|status update|how far along(?: are you)?|are you done|done yet|still (?:working|running)|how much longer|eta)$/i

/** 纯进度短问：先验原长度与原始换行，再 trim/收尾标点；整句匹配，不解析指令。 */
export function isProgressQuestion(text: string): boolean {
  if (text.length > 48 || /[\r\n\u0085\u2028\u2029]/.test(text)) return false
  const s = text.trim().replace(/[ \t]+/g, ' ').replace(/[?？!！.。]+$/g, '').trimEnd()
  return progressZh.test(s) || progressEn.test(s)
}
