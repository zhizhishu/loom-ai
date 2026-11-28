// 「待查看」只存在本机：键＝candidateId。旧版的键曾是 agentId，但值一直是 candidateId，
// 所以读取时把前缀下所有条目的值并入同一个集合即可兼容，写入只用新键。
type SeenStorage = Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>
const prefix = 'loom.board.seen.v1:'

/** 已查看的 candidateId 集合；旧条目（agentId 键）的值天然是同一种 id。 */
export function readSeenIds(storage: SeenStorage = window.localStorage): ReadonlySet<string> {
  const ids = new Set<string>()
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (!key || !key.startsWith(prefix)) continue
    const id = storage.getItem(key)
    if (id) ids.add(id)
  }
  return ids
}

export function readSeen(candidateId: string, storage: SeenStorage = window.localStorage): string | undefined {
  const id = storage.getItem(prefix + candidateId)
  return id || undefined
}

export function markViewed(candidateId: string, storage: SeenStorage = window.localStorage): void {
  storage.setItem(prefix + candidateId, candidateId)
  if (storage.getItem(prefix + candidateId) !== candidateId) throw new Error('查看标记未能保存。')
}
