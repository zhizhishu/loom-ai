import { describe, expect, it } from 'vitest'
import { displayProjectPath, projectDirectoryName } from '../../shared/project-display-name'

describe('project display names', () => {
  it('hides Windows device prefixes without changing the stored project identity', () => {
    const local = '\\\\?\\C:\\Users\\reiam\\Downloads\\temp'
    const network = '\\\\?\\UNC\\server\\share\\project'

    expect(displayProjectPath(local)).toBe('C:\\Users\\reiam\\Downloads\\temp')
    expect(displayProjectPath(network)).toBe('\\\\server\\share\\project')
    expect(displayProjectPath('/Users/reiam/project')).toBe('/Users/reiam/project')
    expect(projectDirectoryName(local)).toBe('temp')
    expect(projectDirectoryName('C:\\work\\frontend')).toBe('frontend')
    expect(local).toBe('\\\\?\\C:\\Users\\reiam\\Downloads\\temp')
  })
})
