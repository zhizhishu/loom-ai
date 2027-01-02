import { describe, expect, it } from 'vitest'
import { classifyDualBrainInterjection, classifyMidturn, isActiveRootRun, isProgressQuestion } from './progress-question'
import type { DualBrainInterjectionKind } from './progress-question'

const progressCases: ReadonlyArray<readonly [string, boolean]> = [
  ['目前进度呢', true], ['做到哪了', true], ['现在做到哪一步了？', true],
  ['还要多久', true], ['还有多久？', true], ['请问目前进展怎么样了？', true],
  ['any updates?', true], ['  ANY\tUPDATES ?  ', true],
  ['status?'.padEnd(48, ' '), true], ['status?'.padEnd(49, ' '), false],
  ['暂停', false], ['直接发', false], ['帮我查下进度表', false],
  ['还有多久？顺便改主题', false], ['Any updates? Send it now.', false],
  ["const s = 'any updates?';", false], ['目前\n进度呢', false],
  ['目前进度呢\r\n', false], ['\u2028any updates?', false],
  ['吃了吗？', false], ['怎么样？', false], ["how's it going?", false], ['', false]
]

describe('isProgressQuestion', () => {
  it.each(progressCases)('matches delivery case %j -> %s', (text, expected) => {
    expect(isProgressQuestion(text)).toBe(expected)
  })

  it.each(['请问目前进展如何了？', '目前 进度 呢？', '目前 进度 呢'])('accepts spaced progress questions: %j', text => {
    expect(isProgressQuestion(text)).toBe(true)
  })

  it.each([
    '现在怎么样了',
    '测试怎么样',
    '如何？',
    '多久？',
    '测试',
    'stuck',
    'how is it going',
    '翻译 any updates?',
    '翻译一下目前进度',
    '暂停一下',
    '还有多久？顺便改主题',
    'Any updates? Send it now.',
    '目前进度呢？顺便把测试也跑了',
    'any updates? and fix the build',
    '目前进度呢？\n再改一下脚本',
    '\u0085status?',
    '\u2029progress',
    `目前进度呢？${'啊'.repeat(43)}`
  ])('rejects ambiguous, translated, multi-intent, paused, newline or over-long text %j', text => {
    expect(isProgressQuestion(text)).toBe(false)
  })
})

describe('isActiveRootRun', () => {
  it('counts only active top-level tasks and excludes a2a children or terminal runs', () => {
    expect(isActiveRootRun({ status: 'running' })).toBe(true)
    expect(isActiveRootRun({ status: 'queued', invocationKind: 'direct' })).toBe(true)
    expect(isActiveRootRun({ status: 'waiting', invocationKind: 'single_chat' })).toBe(true)
    expect(isActiveRootRun({ status: 'running', invocationKind: 'a2a', a2aDepth: 1 })).toBe(false)
    expect(isActiveRootRun({ status: 'running', invocationKind: 'gather_completion', a2aDepth: 1 })).toBe(false)
    expect(isActiveRootRun({ status: 'running', invocationKind: 'direct', a2aDepth: 2 })).toBe(false)
    expect(isActiveRootRun({ status: 'running', invocationKind: 'direct', a2aParentAgentRunId: 'parent' })).toBe(false)
    expect(isActiveRootRun({ status: 'running', invocationKind: 'direct', a2aRootAgentRunId: 'root' })).toBe(false)
    expect(isActiveRootRun({ status: 'succeeded', invocationKind: 'direct' })).toBe(false)
    expect(isActiveRootRun({ status: 'failed', invocationKind: 'direct' })).toBe(false)
  })
})

describe('classifyMidturn', () => {
  it.each([
    ['做到哪里了', false, 'progress'], ['目前进度呢？', false, 'progress'], ['any updates?', false, 'progress'],
    ['顺便兼容一下手机', true, 'supplement'], ['补充一下', true, 'supplement'],
    ['补充：先跑测试', true, 'supplement'], ['再补充一点：日志在 tmp', true, 'supplement'],
    ['补充线索：先看 A', true, 'supplement'], ['to add: run tests', true, 'supplement'],
    ['不要用这个方案了，换一个', true, 'redirect'], ['换个方法', true, 'redirect'],
    ['换个方式，先跑测试', true, 'redirect'], ['换个思路', true, 'redirect'], ['换方案', true, 'redirect'],
    ['try another way', true, 'redirect'], ['switch approach', true, 'redirect'],
    ['另外帮我查个东西', false, 'separate'], ['另起一个任务：查天气', false, 'separate'],
    ['新开一个任务', false, 'separate'], ['新任务', false, 'separate'], ['顺便查一下天气', false, 'separate'],
    ['new task: check weather', false, 'separate'],
    ['今天心情不太好', false, 'chat'], ['晚安', false, 'chat'], ['谢谢！', false, 'chat'],
    ['你好', false, 'chat'], ['哈哈', false, 'chat'], ['hi', false, 'chat'], ['thanks', false, 'chat']
  ] as const)('classifies conservative whole sentence %j (exactSteer=%s) as %s', (text, exactSteer, kind) => {
    expect(classifyMidturn(text, exactSteer)).toEqual({ kind })
  })

  it('requires an exact current steer target for supplement and redirect only', () => {
    expect(classifyMidturn('顺便兼容一下手机', false)).toBeNull()
    expect(classifyMidturn('不要用这个方案了，换一个', false)).toBeNull()
    expect(classifyMidturn('改向：先看日志', false)).toBeNull()
    expect(classifyMidturn('改向：先看日志', true)).toEqual({ kind: 'redirect' })
    expect(classifyMidturn('做到哪里了', false)).toEqual({ kind: 'progress' })
    expect(classifyMidturn('另外帮我查个东西', false)).toEqual({ kind: 'separate' })
    expect(classifyMidturn('今天心情不太好', false)).toEqual({ kind: 'chat' })
  })

  it.each([
    '', '暂停', '停止', '取消', 'stop', 'cancel', '暂停一下', '停一下，改成查 B', '同意授权',
    '不同意改向：先查日志', '补充：  ', '补充：@小林 帮忙', '补充：第一项\n第二项',
    '新任务清单：不要发送', '检查进度脚本', `补充：${'字'.repeat(512)}`,
    '目前进度呢？顺便改主题', '帮我查下进度表', 'Any updates? Send it now.',
    '翻译 any updates?', '还有多久？顺便改主题', '怎么样？', 'stuck',
    '目前\n进度呢', '换个方法\r\n', `换个方法${'啊'.repeat(45)}`
  ])('rejects ambiguous, stop-only, multi-intent, mention, newline or over-long text %j', text => {
    expect(classifyMidturn(text, true)).toBeNull()
  })

  it('returns data only, with no callbacks or side effects', () => {
    expect(classifyMidturn('做到哪里了', false)).toEqual({ kind: 'progress' })
    expect(classifyMidturn('顺便兼容一下手机', true)).toEqual({ kind: 'supplement' })
    expect(classifyMidturn('不要用这个方案了，换一个', true)).toEqual({ kind: 'redirect' })
    expect(classifyMidturn('另外帮我查个东西', false)).toEqual({ kind: 'separate' })
    expect(classifyMidturn('今天心情不太好', false)).toEqual({ kind: 'chat' })
    expect(Object.keys(classifyMidturn('做到哪里了', false) ?? {})).toEqual(['kind'])
  })
})

const dualBrainAbortCases: ReadonlyArray<readonly [string, boolean, DualBrainInterjectionKind]> = [
  ['停', false, 'abort'], ['停', true, 'abort'], ['停！', true, 'abort'],
  ['停一下', true, 'abort'], ['停一下。', false, 'abort'],
  ['别跑了', true, 'abort'], ['取消', true, 'abort'], ['取消。', false, 'abort'],
  ['停止', true, 'abort'], ['算了别做了', true, 'abort'], ['算了，别做了！', false, 'abort'],
  ['stop', true, 'abort'], ['STOP?', false, 'abort'], ['cancel', true, 'abort'], ['abort', false, 'abort'],
  // Long instructions that merely start with a stop word must never be swallowed as abort.
  ['停一下，改成查 B', true, 'steer'], ['停一下，改成查 B', false, 'queue'],
  ['停止当前任务', true, 'steer'], ['停止，然后帮我新建一个文件', true, 'steer'],
  ['取消订单', true, 'steer'], ['停止测试', false, 'queue'],
  ['stop the build', true, 'steer'], ['abort the build', true, 'steer'], ['stop and fix the build', true, 'steer']
]

const dualBrainStatusCases: ReadonlyArray<readonly [string, boolean, DualBrainInterjectionKind]> = [
  ['到哪了', false, 'sidecar_status'], ['到哪了？', true, 'sidecar_status'],
  ['现在到哪一步了', false, 'sidecar_status'], ['进度怎么样？', true, 'sidecar_status'],
  ['任务进行到第几步了？', false, 'sidecar_status'], ['到哪一步啦', true, 'sidecar_status'],
  ['还有多久能完成', false, 'sidecar_status'], ['还在跑着吗？', true, 'sidecar_status'],
  ['现在进展到哪了', false, 'sidecar_status'], ['现在进展到哪了？', true, 'sidecar_status'],
  ['进展', false, 'sidecar_status'], ['进展如何', true, 'sidecar_status'],
  ['做好了吗', false, 'sidecar_status'], ['还在跑吗', true, 'sidecar_status'],
  ['卡住了吗', false, 'sidecar_status'], ['在干嘛', true, 'sidecar_status'],
  ['在干嘛呢', false, 'sidecar_status'], ['你在干嘛？', true, 'sidecar_status'],
  ['还要多久', false, 'sidecar_status'], ['跑完了吗', true, 'sidecar_status'],
  ['测试跑完了吗？', false, 'sidecar_status'], ['测试还在跑吗', true, 'sidecar_status'],
  ['你现在在干嘛', false, 'sidecar_status'], ['好了吗？', true, 'sidecar_status'],
  ['帮我看下进度', true, 'sidecar_status'], ['are you stuck?', false, 'sidecar_status'],
  ['status', false, 'sidecar_status'], ['status?', true, 'sidecar_status'], ['status please', false, 'sidecar_status'],
  ["how's it going", false, 'sidecar_status'], ["how's it going?", true, 'sidecar_status'],
  ['how is it going?', false, 'sidecar_status'],
  ['what step', false, 'sidecar_status'], ['what step are you on?', true, 'sidecar_status'],
  ["what's the status?", false, 'sidecar_status'], ['what are you doing?', true, 'sidecar_status'],
  ['目前进度呢？', false, 'sidecar_status'], ['any updates?', true, 'sidecar_status'],
  // Mixed status + task intents stay on the task path.
  ['到哪了？顺便把测试跑了', true, 'steer'], ['到哪了？顺便把测试跑了', false, 'queue'],
  ['进展如何，顺便改主题', true, 'steer'], ['进展如何，顺便改主题', false, 'queue'],
  ['到哪了，记得用中文注释', false, 'queue'], ['进展如何，还要兼容 Safari', true, 'steer'],
  ['现在进展到哪了？帮我新建一个文件', true, 'steer'],
  ['还在跑吗？记得用中文注释', false, 'queue'],
  ['现在到第几步了，顺便把测试跑了', true, 'steer'], ['还有多久能完成？再改一下', false, 'queue'],
  ['测试跑完了吗？顺便改主题', true, 'steer'],
  ['status and fix the build', true, 'steer'],
  ['what step are you on? also change theme', true, 'steer'],
  ['目前\n进度呢', true, 'steer'], ['目前\n进度呢', false, 'queue']
]

const dualBrainChatCases: ReadonlyArray<readonly [string, boolean, DualBrainInterjectionKind]> = [
  ['你是谁', false, 'sidecar_chat'], ['你是谁？', true, 'sidecar_chat'],
  ['那我是谁', true, 'sidecar_chat'], ['我是谁', false, 'sidecar_chat'],
  ['你叫什么', true, 'sidecar_chat'], ['你叫什么名字？', false, 'sidecar_chat'],
  ['你好', true, 'sidecar_chat'], ['你好呀', false, 'sidecar_chat'],
  ['在吗', true, 'sidecar_chat'], ['谢谢', false, 'sidecar_chat'],
  ['辛苦了', true, 'sidecar_chat'], ['哈哈', false, 'sidecar_chat'],
  ['什么意思', true, 'sidecar_chat'], ['这是什么意思？', false, 'sidecar_chat'],
  ['解释一下', true, 'sidecar_chat'], ['解释一下这段代码', false, 'sidecar_chat'],
  ['解释一下什么是闭包？', true, 'sidecar_chat'], ['解释一下为什么报错', false, 'sidecar_chat'],
  ['解释一下怎么改这个文件', true, 'sidecar_chat'],
  ['今天几号', false, 'sidecar_chat'], ['今天星期几？', true, 'sidecar_chat'],
  ['几点了', false, 'sidecar_chat'], ['现在几点？', true, 'sidecar_chat'],
  ['who are you', false, 'sidecar_chat'], ['who are you?', true, 'sidecar_chat'],
  ['who am i', false, 'sidecar_chat'], ['Who am I?', true, 'sidecar_chat'],
  ['hi', false, 'sidecar_chat'], ['thanks!', true, 'sidecar_chat'],
  // Generic <=60-character short questions without execution/file-modification verbs.
  ['为什么天空是蓝色的？', false, 'sidecar_chat'], ['什么是闭包？', true, 'sidecar_chat'],
  ['今天天气怎么样？', false, 'sidecar_chat'], ['1+1等于几？', true, 'sidecar_chat'],
  ['你觉得呢？', false, 'sidecar_chat'], ['你多大了？', true, 'sidecar_chat'],
  ['测试是什么？', false, 'sidecar_chat'], ['这个改动是什么意思？', true, 'sidecar_chat'],
  ['改天一起吃饭吗？', false, 'sidecar_chat'],
  ['what is 1+1?', true, 'sidecar_chat'], ['why is the sky blue?', false, 'sidecar_chat'],
  ['how are you?', true, 'sidecar_chat'], ['can you explain this?', false, 'sidecar_chat'],
  ['what does this mean?', true, 'sidecar_chat'],
  ['explain how a build works', false, 'sidecar_chat'], ['什么是 HTTP 请求', true, 'sidecar_chat'],
  ['can you run npm test?', false, 'queue'], ['please create a file', true, 'steer'],
  ['explain this and fix the bug', true, 'steer'], ['解释一下再运行命令', false, 'queue'],
  ['为'.repeat(57) + '什么？', true, 'sidecar_chat'],
  // Append markers, concrete actions, mixed questions, newlines and over-long text stay on task path.
  ['顺便改', true, 'steer'], ['顺便改', false, 'queue'],
  ['再加', true, 'steer'], ['把那个', false, 'queue'],
  ['帮我把', true, 'steer'], ['记得要', false, 'queue'], ['补充', true, 'steer'],
  ['顺便把测试也跑一下', true, 'steer'], ['顺便把测试也跑一下', false, 'queue'],
  ['记得用中文注释', true, 'steer'], ['还要兼容 Safari', true, 'steer'], ['还要兼容 Safari', false, 'queue'],
  ['帮我新建一个文件', true, 'steer'], ['帮我新建一个文件', false, 'queue'],
  ['顺便把按钮改成黑色', true, 'steer'], ['顺便把按钮改成黑色', false, 'queue'],
  ['为什么测试失败了，帮我修一下', true, 'steer'],
  ['你是谁，能帮我改文件吗？', true, 'steer'], ['你是谁？顺便改主题', false, 'queue'],
  ['解释一下然后帮我改文件', true, 'steer'], ['解释一下，顺便把文件改了', false, 'queue'],
  ['解释一下并把文件改了', true, 'steer'],
  ['这个怎么改？', true, 'steer'], ['怎么修？', false, 'queue'],
  ['能帮我测试吗', true, 'steer'], ['能帮我写吗', false, 'queue'],
  ['为什么\n天空是蓝色', true, 'steer'], ['为什么\n天空是蓝色', false, 'queue'],
  ['为'.repeat(58) + '什么？', true, 'steer'],
  ['', true, 'steer'], ['', false, 'queue'], ['   ', false, 'queue']
]

describe('classifyDualBrainInterjection', () => {
  it.each(dualBrainAbortCases)('routes abort/stop boundary %j (canSteer=%s) -> %s', (text, canSteer, kind) => {
    expect(classifyDualBrainInterjection(text, canSteer)).toBe(kind)
  })

  it.each(dualBrainStatusCases)('routes status boundary %j (canSteer=%s) -> %s', (text, canSteer, kind) => {
    expect(classifyDualBrainInterjection(text, canSteer)).toBe(kind)
  })

  it.each(dualBrainChatCases)('routes chat/action boundary %j (canSteer=%s) -> %s', (text, canSteer, kind) => {
    expect(classifyDualBrainInterjection(text, canSteer)).toBe(kind)
  })

  it('uses canSteer only for the actionable fallback path', () => {
    expect(classifyDualBrainInterjection('顺便改', true)).toBe('steer')
    expect(classifyDualBrainInterjection('顺便改', false)).toBe('queue')
    expect(classifyDualBrainInterjection('停', true)).toBe('abort')
    expect(classifyDualBrainInterjection('停', false)).toBe('abort')
    expect(classifyDualBrainInterjection('到哪了', true)).toBe('sidecar_status')
    expect(classifyDualBrainInterjection('到哪了', false)).toBe('sidecar_status')
    expect(classifyDualBrainInterjection('你是谁', true)).toBe('sidecar_chat')
    expect(classifyDualBrainInterjection('你是谁', false)).toBe('sidecar_chat')
  })
})
