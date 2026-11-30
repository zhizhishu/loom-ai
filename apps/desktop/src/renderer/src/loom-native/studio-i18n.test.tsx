import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { describe, expect, it } from 'vitest'
import english from '../locales/en.json'

const han = /[\u3400-\u9fff]/u
const componentFiles = ['AssistantStudio.tsx', 'AssistantCreateWizard.tsx', 'AssistantAvatarPicker.tsx'] as const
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

  it('keeps starter names and styles as Chinese keys with English catalog entries', () => {
    const entries: Record<string, string> = english
    const keys = [...new Set(starterDisplayKeys())]
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.filter(key => key !== key.trim())).toEqual([])
    expect(keys.filter(key => !Object.hasOwn(entries, key))).toEqual([])
    expect(keys.filter(key => han.test(entries[key] ?? ''))).toEqual([])
    const stepKeys = wizardStepKeys()
    expect(stepKeys.filter(key => !Object.hasOwn(entries, key))).toEqual([])
    expect(stepKeys.filter(key => han.test(entries[key] ?? ''))).toEqual([])
  })

  it('translates starter display at the wizard and Studio render sites', () => {
    const wizard = sourceText('AssistantCreateWizard.tsx')
    const studio = sourceText('AssistantStudio.tsx')
    expect(wizard).toMatch(/uiAttribute\(\s*item\.name\s*\)/u)
    expect(wizard).toMatch(/item\.style\.map\(value\s*=>\s*uiAttribute\(value\)\)/u)
    expect(studio).toMatch(/uiAttribute\(\s*template\.label\s*\)/u)
    expect(studio).toMatch(/template\.description\s*\?\s*uiAttribute\(\s*template\.description\s*\)/u)
  })
})
