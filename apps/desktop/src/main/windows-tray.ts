import { Menu, nativeImage, Tray } from 'electron'
import iconPath from '../../../../build/icon.png?asset'

/** Called only by the Windows main-window owner, after app.ready. */
export function createWindowsTray(open: () => void, quit: () => void, english: boolean): Tray {
  const icon = nativeImage.createFromPath(iconPath)
  if (icon.isEmpty()) throw new Error('LOOM tray icon is unavailable')
  const tray = new Tray(icon.resize({ width: 16, height: 16 }))
  try {
    tray.setToolTip('LOOM')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: english ? 'Open LOOM' : '打开 LOOM', click: open },
      { label: english ? 'Quit LOOM' : '退出 LOOM', click: quit }
    ]))
    tray.on('click', open)
    return tray
  } catch (error) {
    tray.destroy()
    throw error
  }
}
