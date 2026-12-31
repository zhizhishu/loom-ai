// Must run before the shared renderer evaluates its language and preference defaults.
// The Web client clones data records and arrays, not transferable platform objects.
if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = <T>(value: T): T => {
    const copies = new Map<object, object>()
    function copy(item: unknown): unknown {
      if (typeof item === 'function' || typeof item === 'symbol') throw new DOMException('Unsupported value', 'DataCloneError')
      if (item === null || typeof item !== 'object') return item
      if (copies.has(item)) return copies.get(item)
      const prototype = Object.getPrototypeOf(item)
      if (!Array.isArray(item) && prototype !== null && prototype !== Object.prototype) throw new DOMException('Unsupported object', 'DataCloneError')
      const result = Array.isArray(item) ? new Array(item.length) : {}
      copies.set(item, result)
      for (const [key, child] of Object.entries(item)) {
        Object.defineProperty(result, key, { value: copy(child), enumerable: true, writable: true, configurable: true })
      }
      return result
    }
    return copy(value) as T
  }
}

export {}
