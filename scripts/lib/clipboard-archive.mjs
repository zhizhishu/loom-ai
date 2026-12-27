import { runProcess } from './run-process.mjs'

async function snapshotClipboard() {
  const source = String.raw`
    import AppKit
    import Foundation

    let pasteboard = NSPasteboard.general
    var archive: [[[String: String]]] = []
    for item in pasteboard.pasteboardItems ?? [] {
      var flavors: [[String: String]] = []
      for type in item.types {
        guard let data = item.data(forType: type) else {
          fatalError("Could not read Pasteboard flavor \(type.rawValue)")
        }
        flavors.append(["type": type.rawValue, "data": data.base64EncodedString()])
      }
      archive.append(flavors)
    }
    let encoded = try JSONSerialization.data(withJSONObject: archive)
    FileHandle.standardOutput.write(encoded)
  `
  const raw = await runProcess('/usr/bin/xcrun', ['swift', '-e', source])
  const archive = JSON.parse(raw)
  validateClipboardArchive(archive)
  return normalizeClipboardArchive(archive)
}

async function restoreClipboardWithRetry(archive) {
  let lastError = null
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await restoreClipboard(archive)
      const restored = await snapshotClipboard()
      if (!deepEqual(restored, normalizeClipboardArchive(archive))) {
        throw new Error('Restored Pasteboard bytes do not match the pre-test archive')
      }
      return
    } catch (error) {
      lastError = error
      await wait(100)
    }
  }
  throw new Error(`Could not restore the pre-test Pasteboard after three attempts: ${errorMessage(lastError)}`)
}

async function restoreClipboard(archive) {
  validateClipboardArchive(archive)
  const source = String.raw`
    import AppKit
    import Foundation

    let input = FileHandle.standardInput.readDataToEndOfFile()
    let object = try JSONSerialization.jsonObject(with: input)
    guard let archive = object as? [[[String: String]]] else {
      fatalError("Clipboard archive has an invalid shape")
    }
    var items: [NSPasteboardItem] = []
    for flavors in archive {
      let item = NSPasteboardItem()
      for flavor in flavors {
        guard let typeName = flavor["type"],
              let encoded = flavor["data"],
              let data = Data(base64Encoded: encoded) else {
          fatalError("Clipboard archive contains an invalid flavor")
        }
        guard item.setData(data, forType: NSPasteboard.PasteboardType(typeName)) else {
          fatalError("Could not prepare Pasteboard flavor \(typeName)")
        }
      }
      items.append(item)
    }
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    if !items.isEmpty && !pasteboard.writeObjects(items) {
      fatalError("Could not restore Pasteboard objects")
    }
  `
  await runProcess('/usr/bin/xcrun', ['swift', '-e', source], {
    input: JSON.stringify(archive)
  })
}

function validateClipboardArchive(archive) {
  assert(Array.isArray(archive), 'Pasteboard archive is not an array')
  for (const item of archive) {
    assert(Array.isArray(item), 'Pasteboard item is not an array')
    for (const flavor of item) {
      assert(flavor && typeof flavor === 'object'
        && typeof flavor.type === 'string'
        && typeof flavor.data === 'string', 'Pasteboard flavor is invalid')
    }
  }
}

function normalizeClipboardArchive(archive) {
  return archive.map((item) => item.slice().sort((left, right) =>
    left.type.localeCompare(right.type)))
}

function deepEqual(left, right) {
  return JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right))
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]))
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function wait(milliseconds) {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds))
}

export {
  snapshotClipboard,
  restoreClipboardWithRetry,
  restoreClipboard,
  validateClipboardArchive,
  normalizeClipboardArchive
}
