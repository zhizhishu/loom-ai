import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const packageMetadata = JSON.parse(readFileSync(
  new URL('../../../../package.json', import.meta.url),
  'utf8'
))

describe('desktop package metadata', () => {
  it('keeps the visible brand separate from Electron helper bundle identity', () => {
    expect(packageMetadata.productName).toBe('LOOM')
    expect(packageMetadata.version).toBe('0.1.0')
    expect(packageMetadata.build.productName).toBe('LOOM')
    expect(packageMetadata.build.mac.executableName).toBeUndefined()
    expect(packageMetadata.build.win.executableName).toBe('Loom')
    expect(packageMetadata.build.mac.artifactName).toBe('LOOM-${version}-${arch}.${ext}')
    expect(packageMetadata.build.win.artifactName).toBe('LOOM-${version}-${arch}.${ext}')
    expect(packageMetadata.build.mac.extendInfo.CFBundleDisplayName).toBe('LOOM')
    expect(packageMetadata.build.mac.extendInfo.CFBundleName).toBeUndefined()
  })

  it('packages GitHub update metadata and a macOS zip beside the install DMG', () => {
    expect(packageMetadata.build.publish).toEqual([{
      provider: 'github',
      owner: 'zhizhishu',
      repo: 'loom-ai',
      releaseType: 'release'
    }])
    expect(packageMetadata.build.mac.target).toEqual(['dir', 'dmg', 'zip'])
    expect(packageMetadata.scripts['dist:mac:release:arm64']).toContain('--mac dmg zip')
    expect(packageMetadata.scripts['dist:mac:release:x64']).toContain('--mac dmg zip')
  })

  it('keeps local ad-hoc installation separate from Developer ID releases', () => {
    const localDailyCommand = packageMetadata.scripts['package:mac:daily']
    expect(localDailyCommand).toContain('CSC_IDENTITY_AUTO_DISCOVERY=false')
    expect(localDailyCommand).toContain('identity=-')
    expect(localDailyCommand).not.toContain('LOOM Release Signing')
    expect(localDailyCommand).not.toContain('forceCodeSigning')
    expect(localDailyCommand).toContain('scripts/verify-macos-app.mjs arm64')

    const developerIdReleaseCommands = [
      packageMetadata.scripts['dist:mac:release:arm64'],
      packageMetadata.scripts['dist:mac:release:x64']
    ]
    for (const command of developerIdReleaseCommands) {
      expect(command).toContain('-c.forceCodeSigning=true')
      expect(command).toContain('-c.mac.notarize=true')
      expect(command).not.toContain('LOOM Release Signing')
      expect(command).not.toContain('identity=-')
    }
    expect(packageMetadata.scripts['install:mac:daily']).toContain(
      'scripts/install-macos-daily.mjs'
    )
    expect(packageMetadata.scripts['package:mac:unsigned']).toContain('identity=-')
    expect(packageMetadata.scripts['package:mac']).toContain('identity=-')
  })

  it('does not build or package a native open-panel prewarmer', () => {
    expect(packageMetadata.scripts).not.toHaveProperty('native:build:macos')
    expect(packageMetadata.scripts.dev).not.toContain('native:build:macos')
    expect(packageMetadata.scripts['build:desktop']).not.toContain('native:build:macos')
    expect(packageMetadata.build.mac.extraResources.map(({ to }: { to: string }) => to)).toEqual([
      'bin/loom-core',
      'bin/loom-host',
      'bin/loom',
      'web-ui',
      'skills',
      'scripts',
      'node_modules'
    ])
  })

  it('packages only LOOM-owned target-specific sidecars', () => {
    expect(packageMetadata.build.mac.extraResources).toEqual([
      {
        from: 'resources/bin/macos-${arch}/loom-core',
        to: 'bin/loom-core'
      },
      { from: 'resources/bin/macos-${arch}/loom-host', to: 'bin/loom-host' },
      {
        from: 'resources/bin/macos-${arch}/loom',
        to: 'bin/loom'
      },
      { from: 'out/web', to: 'web-ui' },
      { from: 'skills', to: 'skills' },
      { from: 'out/canvas-runtime/scripts', to: 'scripts' },
      { from: 'out/canvas-runtime/node_modules', to: 'node_modules' }
    ])
    expect(packageMetadata.build.win.extraResources).toEqual([
      {
        from: 'resources/bin/windows-x64/loom-core.exe',
        to: 'bin/loom-core.exe'
      },
      { from: 'resources/bin/windows-x64/loom-host.exe', to: 'bin/loom-host.exe' },
      {
        from: 'resources/bin/windows-x64/loom.exe',
        to: 'bin/loom.exe'
      },
      { from: 'out/web', to: 'web-ui' },
      { from: 'skills', to: 'skills' },
      { from: 'out/canvas-runtime/scripts', to: 'scripts' },
      { from: 'out/canvas-runtime/node_modules', to: 'node_modules' }
    ])
    expect(packageMetadata.build).not.toHaveProperty('extraResources')
    expect(packageMetadata.build.mac.binaries).toEqual([
      'Contents/Resources/bin/loom-core',
      'Contents/Resources/bin/loom-host',
      'Contents/Resources/bin/loom'
    ])
    expect(JSON.stringify(packageMetadata.build)).not.toMatch(/dws/iu)
    expect(Object.keys(packageMetadata.scripts).some((name) => name.startsWith('dws:'))).toBe(false)
    expect(packageMetadata.scripts.dev).not.toContain('dws')
    expect(packageMetadata.scripts.build).not.toContain('dws')
    expect(Object.keys(packageMetadata.scripts).some((name) => name.startsWith('legal:'))).toBe(false)
    expect(packageMetadata.scripts.test).not.toContain('legal:')
    expect(packageMetadata.scripts['package:mac:unsigned']).not.toContain('legal:')
    expect(packageMetadata.scripts['package:mac']).not.toContain('legal:')
    expect(packageMetadata.scripts['dist:mac']).not.toContain('legal:')
    expect(packageMetadata.scripts['dist:mac:release:arm64']).toContain(
      'pnpm build:macos:arm64'
    )
    expect(packageMetadata.scripts['build:macos:arm64']).not.toContain('dws')
    expect(packageMetadata.scripts['dist:mac:release:arm64']).not.toContain('legal:')
    expect(packageMetadata.scripts['dist:mac:release:x64']).toContain(
      'pnpm build:macos:x64'
    )
    expect(packageMetadata.scripts['build:macos:x64']).not.toContain('dws')
    expect(packageMetadata.scripts['dist:mac:release:x64']).not.toContain('legal:')
    expect(packageMetadata.scripts['package:windows:x64']).toContain('pnpm build:windows:x64')
    expect(packageMetadata.scripts['build:windows:x64']).not.toContain('dws')
    expect(packageMetadata.scripts['dist:windows:x64']).toContain('scripts/package-windows.mjs nsis')
    expect(packageMetadata.scripts['dist:windows:release:x64']).toContain('--require-signed')
    expect(packageMetadata.scripts['package:windows:x64']).not.toContain('legal:')
    expect(packageMetadata.scripts['dist:windows:x64']).not.toContain('legal:')
    expect(packageMetadata.scripts['dist:windows:release:x64']).not.toContain('legal:')
  })
})
