// rakazo@51ff52e infra/updater/src/updater-logic.ts:106-119 (default-off interval), structural comparison; PiBot@6741737 web/src/ClientUpdateSection.tsx:105,218 / ClientUpdateProvider.tsx:134,147-155, structural comparison; label 「自动检查更新」: 无参考，按用户定.
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseUpdateInfo } from 'electron-updater/out/providers/Provider'
import { describe, expect, it, vi } from 'vitest'
import {
  AppUpdatesService,
  CHECK_INTERVAL_MS,
  createAppUpdatesServiceFailOpen,
  FIRST_CHECK_DELAY_MS,
  isLegacyProductLineVersion,
  type DesktopAutoUpdater
} from './app-updates'
import { currentReleaseFromBundledSources, type BundledReleaseMetadata } from '../shared/app-current-release'

const NOW = new Date('2026-08-24T08:00:00.000Z')

class FakeUpdater extends EventEmitter {
  autoDownload = true
  autoInstallOnAppQuit = true
  autoRunAppAfterInstall = false
  allowPrerelease = true
  checkForUpdates = vi.fn<() => Promise<unknown>>(async () => ({}))
  downloadUpdate = vi.fn<() => Promise<readonly string[]>>(async () => ['/tmp/update.zip'])
  quitAndInstall = vi.fn<(isSilent?: boolean, isForceRunAfter?: boolean) => void>()
}

function service(
  updater: FakeUpdater | null,
  options: {
    isPackaged?: boolean
    nextPromptId?: () => string
    scheduleTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
    clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
    warn?: (message: string) => void
    bundledReleaseNotes?: string
    bundledReleaseMetadata?: BundledReleaseMetadata
  } = {}
): AppUpdatesService {
  return new AppUpdatesService({
    currentVersion: () => '0.0.2',
    bundledReleaseNotes: options.bundledReleaseNotes ?? '# LOOM v0.0.2\n\n- Installed release',
    bundledReleaseMetadata: options.bundledReleaseMetadata,
    isPackaged: () => options.isPackaged ?? true,
    updater: updater as unknown as DesktopAutoUpdater | null,
    now: () => NOW,
    nextPromptId: options.nextPromptId,
    scheduleTimer: options.scheduleTimer,
    clearTimer: options.clearTimer,
    warn: options.warn
  })
}

function emitAvailable(updater: FakeUpdater, overrides: Record<string, unknown> = {}): void {
  updater.emit('update-available', {
    version: '0.0.3',
    releaseName: 'Calmer updates',
    releaseDate: '2026-08-25T09:30:00Z',
    releaseNotes: '## Fixed\n\n- Reliable download',
    ...overrides
  })
}

describe('AppUpdatesService', () => {
  it('persists opt-in, cancels timers, keeps manual checks and preserves state on failed writes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'update-policy-'))
    const path = join(root, 'update-check.json')
    const updater = new FakeUpdater()
    const scheduleTimer = vi.fn(() => 1 as unknown as ReturnType<typeof setTimeout>)
    const clearTimer = vi.fn()
    const make = (automaticChecksEnabled = true) => new AppUpdatesService({currentVersion:()=> '0.0.2',isPackaged:()=>true,
      updater:updater as unknown as DesktopAutoUpdater,preferencePath:path,automaticChecksEnabled,scheduleTimer,clearTimer})
    try {
      const updates = make()
      expect(updates.get().autoCheck).toBe(false)
      expect(updates.startAutomaticChecks()).toBe(false)
      await updates.check()
      expect(updater.checkForUpdates).toHaveBeenCalledOnce()
      await updates.setAutoCheck(true)
      expect(scheduleTimer).toHaveBeenCalledOnce()
      expect(make().get().autoCheck).toBe(true)
      updater.emit('update-not-available', {version:'0.0.2'})
      expect(updates.get().autoCheck).toBe(true)
      expect(JSON.parse(await readFile(path,'utf8'))).toEqual({autoCheckEnabled:true})
      await updates.setAutoCheck(false)
      expect(clearTimer).toHaveBeenCalledOnce()
      expect(make().get().autoCheck).toBe(false)
      await writeFile(path,'corrupt')
      expect(make().get().autoCheck).toBe(false)
      await writeFile(path,JSON.stringify({autoCheckEnabled:true}))
      const forced = make(false)
      expect(forced.get().autoCheck).toBe(false)
      await expect(forced.setAutoCheck(true)).rejects.toThrow('environment')
      await rm(path)
      await mkdir(path)
      await expect(updates.setAutoCheck(true)).rejects.toThrow()
      expect(updates.get().autoCheck).toBe(false)
      updates.dispose()
    } finally { await rm(root,{recursive:true,force:true}) }
  })
  it('falls back to an unavailable service when updater binding throws', async () => {
    const updater = new FakeUpdater()
    const reportFailure = vi.fn()
    Object.defineProperty(updater, 'autoDownload', {
      configurable: true,
      get: () => true,
      set: () => { throw new Error('native updater binding failed') }
    })

    const updates = createAppUpdatesServiceFailOpen({
      currentVersion: () => '0.0.2',
      isPackaged: () => true,
      updater: updater as unknown as DesktopAutoUpdater,
      now: () => NOW
    }, reportFailure)

    expect(reportFailure).toHaveBeenCalledOnce()
    expect(reportFailure.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      message: 'native updater binding failed'
    }))
    expect(updates.startAutomaticChecks()).toBe(false)
    await expect(updates.check()).resolves.toMatchObject({
      status: 'check_failed',
      failureReason: 'updater_unavailable',
      availableRelease: null
    })
  })

  it('keeps downloading and installation user-controlled', () => {
    const updater = new FakeUpdater()
    const updates = service(updater)

    expect(updates.get()).toEqual({
      autoCheck: false,
      currentVersion: '0.0.2',
      currentRelease: {
        version: '0.0.2',
        releaseName: 'LOOM v0.0.2',
        releaseDate: null,
        releaseNotes: '# LOOM v0.0.2\n\n- Installed release'
      },
      status: 'idle',
      availableRelease: null,
      lastCheckSource: null,
      checkedAt: null,
      lastSuccessfulCheckAt: null,
      downloadPercent: null,
      transferredBytes: null,
      totalBytes: null,
      bytesPerSecond: null,
      failureReason: null,
      pendingPrompt: null
    })
    expect(updater.checkForUpdates).not.toHaveBeenCalled()
    expect(updater.autoDownload).toBe(false)
    expect(updater.autoInstallOnAppQuit).toBe(false)
    expect(updater.autoRunAppAfterInstall).toBe(true)
    expect(updater.allowPrerelease).toBe(false)
  })

  it('shows the matching bundled release date offline and after an up-to-date check', async () => {
    const updater = new FakeUpdater()
    const releaseDate = '2026-08-24T08:00:00.000Z'
    const updates = service(updater, {
      bundledReleaseMetadata: { version: '0.0.2', releaseDate }
    })

    expect(updates.get().currentRelease?.releaseDate).toBe(releaseDate)
    updater.checkForUpdates.mockImplementation(async () => {
      updater.emit('update-not-available', { version: '0.0.2' })
      return {}
    })
    await updates.check()
    expect(updates.get().currentRelease?.releaseDate).toBe(releaseDate)
  })

  it('does not attach a stale or malformed bundled date to another version', () => {
    const notes = '# LOOM v0.0.2\n\n- Installed release'
    expect(currentReleaseFromBundledSources('0.0.2', notes, {
      version: '0.0.1', releaseDate: '2026-08-24T08:00:00.000Z'
    }).releaseDate).toBeNull()
    expect(currentReleaseFromBundledSources('0.0.2', notes, {
      version: '0.0.2', releaseDate: '2026-02-30T08:00:00.000Z'
    }).releaseDate).toBeNull()
  })

  it('keeps manual checks on the page without creating a global prompt', async () => {
    const updater = new FakeUpdater()
    const updates = service(updater)
    updater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(updater)
      return {}
    })

    await expect(updates.check()).resolves.toMatchObject({
      status: 'available',
      lastCheckSource: 'manual',
      availableRelease: {
        version: '0.0.3',
        releaseName: 'Calmer updates',
        releaseDate: '2026-08-25T09:30:00.000Z',
        releaseNotes: '## Fixed\n\n- Reliable download'
      },
      pendingPrompt: null,
      downloadPercent: null
    })
    expect(updater.downloadUpdate).not.toHaveBeenCalled()
  })

  it.each([
    '2026-09-28T17:42:42.751Z',
    "'2026-09-28T17:42:42.751Z'"
  ])('preserves the candidate date parsed from a manifest: %s', async (yamlDate) => {
    const updater = new FakeUpdater()
    const installedDate = '2026-08-24T08:00:00.000Z'
    const updates = service(updater, {
      bundledReleaseMetadata: { version: '0.0.2', releaseDate: installedDate }
    })
    const info = parseUpdateInfo(
      `version: 0.4.1\nreleaseDate: ${yamlDate}\n`,
      'latest-mac.yml',
      new URL('https://example.invalid/latest-mac.yml')
    )
    updater.checkForUpdates.mockImplementation(async () => {
      updater.emit('update-available', info)
      return {}
    })

    await expect(updates.check()).resolves.toMatchObject({
      status: 'available',
      currentRelease: { releaseDate: installedDate },
      availableRelease: { version: '0.4.1', releaseDate: '2026-09-28T17:42:42.751Z' }
    })
  })

  it.each([new Date(NaN), 'invalid date', null, undefined, 123, { releaseDate: NOW }])(
    'keeps invalid candidate dates unavailable: %s',
    (releaseDate) => {
      const updater = new FakeUpdater()
      const updates = service(updater)
      emitAvailable(updater, { releaseDate })

      expect(updates.get()).toMatchObject({
        status: 'available',
        availableRelease: { version: '0.0.3', releaseDate: null }
      })
    }
  )

  it('starts once after the first window load, then reschedules from completion', async () => {
    const updater = new FakeUpdater()
    const timers: Array<{ callback: () => void; delayMs: number }> = []
    const updates = service(updater, {
      nextPromptId: () => 'prompt-startup',
      scheduleTimer: (callback, delayMs) => {
        timers.push({ callback, delayMs })
        return timers.length as unknown as ReturnType<typeof setTimeout>
      }
    })
    updater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(updater)
      return {}
    })

    expect(updates.startAutomaticChecks()).toBe(false)
    await updates.setAutoCheck(true)
    expect(updates.startAutomaticChecks()).toBe(false)
    expect(timers).toHaveLength(1)
    expect(timers[0].delayMs).toBe(FIRST_CHECK_DELAY_MS)

    timers[0].callback()
    await vi.waitFor(() => expect(updater.checkForUpdates).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(timers).toHaveLength(2))
    expect(updates.get()).toMatchObject({
      status: 'available',
      lastCheckSource: 'startup',
      pendingPrompt: { id: 'prompt-startup', version: '0.0.3' }
    })
    expect(timers[1].delayMs).toBe(CHECK_INTERVAL_MS)
  })

  it('coalesces manual and automatic participants without losing prompt semantics', async () => {
    const updater = new FakeUpdater()
    let resolveCheck!: (value: unknown) => void
    updater.checkForUpdates.mockImplementation(() => new Promise((resolve) => {
      resolveCheck = resolve
    }))
    const updates = service(updater, { nextPromptId: () => 'prompt-coalesced' })

    const manual = updates.check('manual')
    const automatic = updates.check('interval')
    expect(manual).toBe(automatic)
    expect(updater.checkForUpdates).toHaveBeenCalledOnce()

    emitAvailable(updater)
    resolveCheck({})
    await expect(manual).resolves.toMatchObject({
      lastCheckSource: 'interval',
      pendingPrompt: { id: 'prompt-coalesced', version: '0.0.3' }
    })
  })

  it('dismisses one exact prompt and creates a new id on the next automatic round', async () => {
    const updater = new FakeUpdater()
    const promptIds = ['prompt-1', 'prompt-2']
    const updates = service(updater, { nextPromptId: () => promptIds.shift() ?? 'unexpected' })
    updater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(updater)
      return {}
    })

    await updates.check('startup')
    expect(updates.dismissPrompt('wrong-id')).toBe(false)
    expect(updates.dismissPrompt('prompt-1')).toBe(true)
    expect(updates.get().pendingPrompt).toBeNull()

    await updates.check('interval')
    expect(updates.get().pendingPrompt).toEqual({ id: 'prompt-2', version: '0.0.3' })
  })

  it('preserves the last valid release when a later check fails', async () => {
    const updater = new FakeUpdater()
    const updates = service(updater)
    updater.checkForUpdates.mockImplementationOnce(async () => {
      emitAvailable(updater)
      return {}
    })
    await updates.check()

    updater.checkForUpdates.mockRejectedValueOnce(new Error('connect ETIMEDOUT'))
    await expect(updates.check()).resolves.toMatchObject({
      status: 'check_failed',
      failureReason: 'network',
      availableRelease: { version: '0.0.3' },
      lastSuccessfulCheckAt: NOW.toISOString()
    })
  })

  it('normalizes bounded release-note arrays without passing unknown values through', async () => {
    const updater = new FakeUpdater()
    const updates = service(updater)
    updater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(updater, {
        releaseNotes: [
          { version: '0.0.3', note: 'First note' },
          { version: '<script>', note: 'Second note' },
          { version: '0.0.1', note: { unsafe: true } },
          'unknown'
        ]
      })
      return {}
    })

    await updates.check()
    expect(updates.get().availableRelease?.releaseNotes).toBe(
      '## v0.0.3\n\nFirst note\n\nSecond note'
    )
  })

  it('coalesces downloads, publishes progress, and waits for explicit install', async () => {
    const updater = new FakeUpdater()
    let resolveDownload!: (value: readonly string[]) => void
    updater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(updater)
      return {}
    })
    updater.downloadUpdate.mockImplementation(() => new Promise((resolve) => {
      resolveDownload = resolve
    }))
    const updates = service(updater)
    await updates.check()

    const first = updates.download()
    const second = updates.download()
    expect(first).toBe(second)
    await vi.waitFor(() => expect(updater.downloadUpdate).toHaveBeenCalledOnce())
    expect(updates.get()).toMatchObject({ status: 'downloading', downloadPercent: 0 })

    updater.emit('download-progress', {
      percent: 42.34,
      transferred: 42_340_000,
      total: 100_000_000,
      bytesPerSecond: 5_000_000
    })
    expect(updates.get()).toMatchObject({
      downloadPercent: 42.3,
      transferredBytes: 42_340_000,
      totalBytes: 100_000_000,
      bytesPerSecond: 5_000_000
    })

    updater.emit('update-downloaded', { version: '0.0.3' })
    resolveDownload(['/tmp/update.zip'])
    await expect(first).resolves.toMatchObject({
      status: 'ready_to_install',
      downloadPercent: 100,
      transferredBytes: 100_000_000
    })
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('settles one download failure once and retries the download directly', async () => {
    const updater = new FakeUpdater()
    const observed: string[] = []
    const updates = service(updater)
    updates.onChanged((snapshot) => observed.push(`${snapshot.status}:${snapshot.failureReason}`))
    updater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(updater)
      return {}
    })
    updater.downloadUpdate
      .mockImplementationOnce(async () => {
        updater.emit('error', new Error('download connection reset'))
        throw new Error('download connection reset')
      })
      .mockImplementationOnce(async () => ['/tmp/update.zip'])
    await updates.check()

    await expect(updates.download()).resolves.toMatchObject({
      status: 'download_failed',
      failureReason: 'download_failed',
      availableRelease: { version: '0.0.3' }
    })
    expect(observed.filter((entry) => entry === 'download_failed:download_failed')).toHaveLength(1)

    await expect(updates.download()).resolves.toMatchObject({ status: 'ready_to_install' })
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2)
    expect(updater.checkForUpdates).toHaveBeenCalledOnce()
  })

  it('clears stale release and prompt facts after an up-to-date result', async () => {
    const updater = new FakeUpdater()
    const updates = service(updater, { nextPromptId: () => 'prompt-1' })
    updater.checkForUpdates.mockImplementationOnce(async () => {
      emitAvailable(updater)
      return {}
    })
    await updates.check('startup')

    updater.checkForUpdates.mockImplementationOnce(async () => {
      updater.emit('update-not-available', { version: '0.0.2' })
      return {}
    })
    await expect(updates.check()).resolves.toMatchObject({
      status: 'up_to_date',
      availableRelease: null,
      currentRelease: { version: '0.0.2', releaseNotes: '# LOOM v0.0.2\n\n- Installed release' },
      pendingPrompt: null,
      lastSuccessfulCheckAt: NOW.toISOString()
    })
  })

  it('rejects only the legacy rovai 0.5.x product line', () => {
    for (const version of ['0.5.0', '0.5.1', '0.5.99']) {
      expect(isLegacyProductLineVersion(version)).toBe(true)
    }
    // The minor part is matched exactly: 0.10.x is LOOM's own numbering, not the legacy line.
    for (const version of ['0.1.0', '0.4.9', '0.6.0', '1.0.0', '0.10.5', 'not-a-version']) {
      expect(isLegacyProductLineVersion(version)).toBe(false)
    }
  })

  it('reads a legacy 0.5.x update-available as no update and still accepts the LOOM line', async () => {
    const updater = new FakeUpdater()
    const updates = service(updater, { nextPromptId: () => 'prompt-line' })
    updater.checkForUpdates.mockImplementationOnce(async () => {
      emitAvailable(updater, { version: '0.5.1' })
      return {}
    })

    await expect(updates.check('startup')).resolves.toMatchObject({
      status: 'up_to_date',
      availableRelease: null,
      pendingPrompt: null,
      failureReason: null
    })

    updater.checkForUpdates.mockImplementationOnce(async () => {
      emitAvailable(updater, { version: '0.2.0' })
      return {}
    })
    await expect(updates.check('startup')).resolves.toMatchObject({
      status: 'available',
      availableRelease: { version: '0.2.0' },
      pendingPrompt: { id: 'prompt-line', version: '0.2.0' }
    })
  })

  it('does not present bundled notes from a different installed version', () => {
    const updates = service(null, { bundledReleaseNotes: '# LOOM v0.0.1\n\n- Older release' })
    expect(updates.get()).toMatchObject({
      currentVersion: '0.0.2',
      currentRelease: { version: '0.0.2', releaseNotes: null },
      availableRelease: null
    })
  })

  it('keeps unavailable and invalid providers recoverable without blocking startup', async () => {
    await expect(service(null).check()).resolves.toMatchObject({
      status: 'check_failed',
      failureReason: 'updater_unavailable'
    })

    const unpackagedUpdater = new FakeUpdater()
    await expect(service(unpackagedUpdater, { isPackaged: false }).check()).resolves.toMatchObject({
      status: 'check_failed',
      failureReason: 'updater_unavailable'
    })
    expect(unpackagedUpdater.checkForUpdates).not.toHaveBeenCalled()

    const invalidUpdater = new FakeUpdater()
    invalidUpdater.checkForUpdates.mockImplementation(async () => {
      invalidUpdater.emit('update-available', { version: '<script>' })
      return {}
    })
    await expect(service(invalidUpdater).check()).resolves.toMatchObject({
      status: 'check_failed',
      failureReason: 'invalid_release'
    })

    const prereleaseUpdater = new FakeUpdater()
    prereleaseUpdater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(prereleaseUpdater, { version: '0.0.3-beta.1' })
      return {}
    })
    await expect(service(prereleaseUpdater).check()).resolves.toMatchObject({
      status: 'check_failed',
      failureReason: 'invalid_release',
      availableRelease: null
    })
  })

  it('triggers installation once and leaves a synchronously failed App retryable', async () => {
    const updater = new FakeUpdater()
    const updates = service(updater)
    updater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(updater)
      return {}
    })
    await updates.check()
    await updates.download()

    expect(updates.install()).toBe(true)
    expect(updates.install()).toBe(true)
    expect(updater.quitAndInstall).toHaveBeenCalledOnce()
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true)

    const failingUpdater = new FakeUpdater()
    const failing = service(failingUpdater)
    failingUpdater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(failingUpdater)
      return {}
    })
    failingUpdater.quitAndInstall.mockImplementation(() => {
      throw new Error('installer unavailable')
    })
    await failing.check()
    await failing.download()

    expect(failing.install()).toBe(false)
    expect(failing.get()).toMatchObject({
      status: 'install_failed',
      failureReason: 'install_failed',
      availableRelease: { version: '0.0.3' }
    })
    expect(failing.install()).toBe(false)
    expect(failingUpdater.quitAndInstall).toHaveBeenCalledTimes(2)
  })

  it('keeps a failed staged install retryable when an interval check fires', async () => {
    const updater = new FakeUpdater()
    const updates = service(updater)
    updater.checkForUpdates.mockImplementation(async () => {
      emitAvailable(updater)
      return {}
    })
    updater.quitAndInstall.mockImplementation(() => {
      throw new Error('installer unavailable')
    })

    await updates.check()
    await updates.download()
    expect(updates.install()).toBe(false)
    expect(updates.get()).toMatchObject({
      status: 'install_failed',
      availableRelease: { version: '0.0.3' }
    })

    await expect(updates.check('interval')).resolves.toMatchObject({
      status: 'install_failed',
      availableRelease: { version: '0.0.3' }
    })
    expect(updater.checkForUpdates).toHaveBeenCalledOnce()
    expect(updates.install()).toBe(false)
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(2)
    expect(updater.downloadUpdate).toHaveBeenCalledOnce()
  })
})
