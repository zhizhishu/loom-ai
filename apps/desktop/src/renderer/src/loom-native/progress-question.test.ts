import { describe, expect, it } from 'vitest'
import { isProgressQuestion } from './progress-question'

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
