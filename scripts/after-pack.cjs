const { execFileSync } = require('node:child_process')
const { chmodSync } = require('node:fs')
const { join } = require('node:path')

module.exports = async function afterPack(context) {
  if (context.electronPlatformName === 'win32') {
    const { stampWindowsExecutable } = await import('./lib/windows-pe-resources.mjs')
    const appFilename = `${context.packager.appInfo.productFilename}.exe`
    const bundledBin = join(context.appOutDir, 'resources', 'bin')
    const iconPath = await context.packager.getIconPath()
    const version = context.packager.appInfo.version
    await stampWindowsExecutable(join(context.appOutDir, appFilename), {
      version,
      description: 'LOOM Desktop',
      originalFilename: appFilename,
      iconPath
    })
    await stampWindowsExecutable(join(bundledBin, 'loom-core.exe'), {
      version,
      description: 'LOOM Core',
      originalFilename: 'loom-core.exe',
      iconPath
    })
    await stampWindowsExecutable(join(bundledBin, 'loom-host.exe'), {
      version,
      description: 'LOOM Host',
      originalFilename: 'loom-host.exe',
      iconPath
    })
    await stampWindowsExecutable(join(bundledBin, 'loom.exe'), {
      version,
      description: 'LOOM CLI',
      originalFilename: 'loom.exe',
      iconPath
    })
    return
  }
  if (context.electronPlatformName !== 'darwin') return

  const appName = `${context.packager.appInfo.productFilename}.app`
  const infoPlist = join(context.appOutDir, appName, 'Contents', 'Info.plist')
  const bundledBin = join(context.appOutDir, appName, 'Contents', 'Resources', 'bin')
  chmodSync(join(bundledBin, 'loom-core'), 0o755)
  chmodSync(join(bundledBin, 'loom-host'), 0o755)
  chmodSync(join(bundledBin, 'loom'), 0o755)
  execFileSync('/usr/libexec/PlistBuddy', [
    '-c',
    'Set :NSAppTransportSecurity:NSAllowsArbitraryLoads false',
    infoPlist
  ])
}
