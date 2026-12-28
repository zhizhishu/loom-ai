import { describe, expect, it } from 'vitest'
import { classifyMidturn, isActiveRootRun, isProgressQuestion } from './progress-question'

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
