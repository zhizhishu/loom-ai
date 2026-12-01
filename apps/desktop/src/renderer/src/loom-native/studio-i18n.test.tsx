import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { describe, expect, it } from 'vitest'
import english from '../locales/en.json'
import { translateUi } from '../interface-language'

const han = /[\u3000-\u303f\uff00-\uffef\u3400-\u9fff]/u
const componentFiles = ['AssistantStudio.tsx', 'AssistantCreateWizard.tsx', 'AssistantAvatarPicker.tsx'] as const
const keyFiles = ['assistant-onboarding.ts', 'assistant-avatar.ts', 'assistant-starters.ts'] as const
const sourceText = (file: string): string => readFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), 'utf8')

function inside(outer: ts.Node, node: ts.Node): boolean {
  return node.getStart() >= outer.getStart() && node.end <= outer.end
}

function localizedAncestor(node: ts.Node, source: ts.SourceFile): boolean {
  let current = node.parent
  while (current) {
    if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && current.expression.text === 'uiAttribute') {
      const key = current.arguments[0]
      if (key && inside(key, node)) return true
    }
    if ((ts.isJsxSelfClosingElement(current) || ts.isJsxOpeningElement(current)) && current.tagName.getText(source) === 'UiText') {
      const zh = current.attributes.properties.find(property => ts.isJsxAttribute(property) && property.name.getText(source) === 'zh')
      if (zh && ts.isJsxAttribute(zh) && zh.initializer && inside(zh.initializer, node)) return true
    }
    current = current.parent
  }
  return false
}

function wizardStepKey(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (ts.isVariableDeclaration(current) && current.name.getText() === 'STEPS') return true
    current = current.parent
  }
  return false
}

function unlocalizedCopy(file: string): string[] {
  const text = sourceText(file)
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && han.test(node.text) && !localizedAncestor(node, source) && !wizardStepKey(node)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1
      violations.push(`${file}:${line} string ${JSON.stringify(node.text)}`)
    }
    if (ts.isJsxText(node) && han.test(node.text) && node.text.trim()) {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1
      violations.push(`${file}:${line} JSX text ${JSON.stringify(node.text.trim())}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return violations
}

function starterDisplayKeys(): string[] {
  const file = 'assistant-starters.ts'
  const source = ts.createSourceFile(file, sourceText(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const keys: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'name' && ts.isStringLiteralLike(node.initializer)) keys.push(node.initializer.text)
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'style' && ts.isArrayLiteralExpression(node.initializer)) {
      for (const item of node.initializer.elements) if (ts.isStringLiteralLike(item)) keys.push(item.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return keys
}

function chineseKeysInFile(file: string): string[] {
  const source = ts.createSourceFile(file, sourceText(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const keys: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && han.test(node.text)) keys.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...new Set(keys)]
}

function placeholders(value: string): string {
  return [...value.matchAll(/\{\d+\}/gu)].map(([match]) => match).sort().join('|')
}

function wizardStepKeys(): string[] {
  const file = 'AssistantCreateWizard.tsx'
  const source = ts.createSourceFile(file, sourceText(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const keys: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'STEPS' && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      for (const item of node.initializer.elements) if (ts.isStringLiteralLike(item)) keys.push(item.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return keys
}

describe('assistant studio localization gate', () => {
  it('has no unlocalized hard-coded CJK copy in the Studio, wizard, or avatar picker', () => {
    expect(componentFiles.flatMap(unlocalizedCopy)).toEqual([])
  })

  it('keeps helper and starter Chinese keys complete in the English catalog', () => {
    const entries: Record<string, string> = english
    const keys = [...new Set([...keyFiles.flatMap(chineseKeysInFile), ...wizardStepKeys()])]
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.filter(key => key !== key.trim())).toEqual([])
    expect(keys.filter(key => !Object.hasOwn(entries, key))).toEqual([])
    expect(keys.filter(key => han.test(entries[key] ?? ''))).toEqual([])
    expect(keys.filter(key => placeholders(key) !== placeholders(entries[key] ?? ''))).toEqual([])
    expect(starterDisplayKeys().length).toBeGreaterThan(0)
  })

  it('keeps starter and helper keys exact in Chinese and localized in English', () => {
    const keys = keyFiles.flatMap(chineseKeysInFile).filter(key => !/\{\d+\}/u.test(key))
    expect(keys.map(key => translateUi('zh-CN', key))).toEqual(keys)
    expect(keys.filter(key => translateUi('en', key) === key)).toEqual([])
    expect(keys.filter(key => han.test(translateUi('en', key)))).toEqual([])
  })

  it('translates starter display and form writes at the wizard and Studio render sites', () => {
    const wizard = sourceText('AssistantCreateWizard.tsx')
    const studio = sourceText('AssistantStudio.tsx')
    for (const source of [wizard, studio]) {
      expect(source).toMatch(/\.style\.map\(value\s*=>\s*uiAttribute\(value\)\)/u)
    }
    expect(wizard).toMatch(/uiAttribute\(\s*item\.name\s*\)/u)
    expect(wizard).toMatch(/role\s*:\s*uiAttribute\(\s*item\.role\s*\)/u)
    expect(wizard).toMatch(/purpose\s*:\s*uiAttribute\(\s*item\.purpose\s*\)/u)
    expect(studio).toMatch(/uiAttribute\(\s*template\.label\s*\)/u)
    expect(studio).toMatch(/template\.description\s*\?\s*uiAttribute\(\s*template\.description\s*\)/u)
    expect(studio).toMatch(/role\s*:\s*uiAttribute\(\s*template\.role\s*\)/u)
    expect(studio).toMatch(/purpose\s*:\s*uiAttribute\(\s*template\.purpose\s*\)/u)
  })

  it('translates setup and avatar error keys where they are displayed', () => {
    const wizard = sourceText('AssistantCreateWizard.tsx')
    const picker = sourceText('AssistantAvatarPicker.tsx')
    expect(wizard).toContain('assistantSetupErrorParts(cause)')
    expect(wizard).toMatch(/uiAttribute\(\s*part\.key\s*,\s*\.\.\.part\.params\s*\)/u)
    expect(wizard).toMatch(/uiAttribute\(\s*issue\.message\s*\)/u)
    expect(picker).toContain('assistantAvatarErrorKey(cause)')
    expect(picker).toMatch(/uiAttribute\(\s*key\s*\)/u)
  })
})
