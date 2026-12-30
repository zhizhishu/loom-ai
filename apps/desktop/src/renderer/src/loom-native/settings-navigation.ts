import type { BusinessEnvironment } from '../business-environment'

/** Only the Web identity adapter supplies the signed-in owner's administration port. */
export function ownerAdminPort(port: BusinessEnvironment['admin']) {
  const viewer = port?.viewer
  return viewer?.role === 'owner' && typeof viewer.userId === 'string' && viewer.userId.trim() ? port : undefined
}

// A Host switch must unmount drafts, pending dialogs and outstanding reads before
// the new Host can render. These opaque keys are local to the renderer.
const clientInstanceKeys = new WeakMap<object, number>()
let nextClientInstanceKey = 0

export function settingsPortKey(client: object): number {
  const existing = clientInstanceKeys.get(client)
  if (existing !== undefined) return existing
  const key = ++nextClientInstanceKey
  clientInstanceKeys.set(client, key)
  return key
}

/** The caller can keep editing instead of running a pending navigation. */
export type SettingsLeaveGuard = (leave: () => void, keep?: () => void) => void

/** Preserve the navigation promise while a dirty-settings decision is pending. */
export function guardedSettingsTask(guard: SettingsLeaveGuard, task: () => Promise<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let decided = false
    guard(() => {
      if (decided) return
      decided = true
      Promise.resolve().then(task).then(resolve, reject)
    }, () => {
      if (decided) return
      decided = true
      resolve()
    })
  })
}
