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
