import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { USER_DATA_DIRECTORY_NAME, managedUserDataPath } from './user-data-path'

const temporaryRoots: string[] = []

afterEach(() => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  temporaryRoots.push(root)
  return root
}

type EntrySnapshot = Record<string, string>

function snapshot(root: string): EntrySnapshot {
  const entries: EntrySnapshot = {}
  const walk = (directory: string, prefix: string): void => {
    for (const name of readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${name.name}` : name.name
      const path = join(directory, name.name)
      if (name.isDirectory()) {
        entries[`${relative}/`] = 'dir'
        walk(path, relative)
      } else {
        entries[relative] = `${statSync(path).mtimeMs}:${readFileSync(path, 'utf8')}`
      }
    }
  }
  walk(root, '')
  return entries
}

const moduleSource = readFileSync(new URL('./user-data-path.ts', import.meta.url), 'utf8')

describe('managedUserDataPath', () => {
  it('resolves the single managed LOOM root below appData', () => {
    expect(USER_DATA_DIRECTORY_NAME).toBe('LOOM')
    expect(managedUserDataPath('/application-support', false)).toBe(
      join('/application-support', 'LOOM')
    )
  })

  it('leaves an explicit userData directory untouched', () => {
    expect(managedUserDataPath('/application-support', true)).toBeNull()
    expect(managedUserDataPath('D:\\explicit-fixtures\\case 01', true)).toBeNull()
  })

  it('does not adopt another product directory that already exists', () => {
    const appData = temporaryRoot('loom-user-data-')
    // Generic stand-ins for a foreign install: the resolver must never prefer,
    // merge with, rename, rewrite or delete any of them.
    const foreign = [
      join(appData, 'Legacy Alpha'),
      join(appData, 'Legacy Beta'),
      join(appData, 'Legacy Beta AI')
    ]
    for (const directory of foreign) {
      mkdirSync(join(directory, 'Core'), { recursive: true })
      writeFileSync(join(directory, 'Core', 'workspace.sqlite'), `sentinel:${directory}`)
      writeFileSync(join(directory, 'session.json'), `session:${directory}`)
    }
    const before = snapshot(appData)

    expect(managedUserDataPath(appData, false)).toBe(join(appData, 'LOOM'))
    expect(managedUserDataPath(appData, true)).toBeNull()

    expect(snapshot(appData)).toEqual(before)
    for (const directory of foreign) {
      expect(statSync(directory).isDirectory()).toBe(true)
      expect(readFileSync(join(directory, 'Core', 'workspace.sqlite'), 'utf8')).toBe(
        `sentinel:${directory}`
      )
    }
    expect(readdirSync(appData).includes(USER_DATA_DIRECTORY_NAME)).toBe(false)
  })

  it('never reads the filesystem while resolving, so old directories cannot be probed', () => {
    expect(moduleSource).not.toMatch(/node:fs/)
    expect(moduleSource).not.toMatch(
      /\b(existsSync|readdirSync|readFileSync|statSync|lstatSync|realpathSync|rmSync|rmdirSync|unlinkSync|renameSync|copyFileSync|mkdirSync|accessSync)\b/
    )
  })
})
