/** Gives each file in a group a reference of its own.
 *
 * Adapted for LOOM from rakazo@c9baf18b `apps/mobile/plugins/pbx-group.js` (MIT; see
 * `../THIRD_PARTY_NOTICES.md` §4). The xcode library reuses an existing reference with
 * the same path, so a second extension's `Info.plist` would also join the first
 * extension's group. Xcode refuses to open a project where one reference "is a member
 * of more than one group".
 *
 * Plain CommonJS with no package dependency, so `plugins.test.mjs` can exercise it
 * under bare `node --test` with no installed `node_modules`.
 */

/** The `PBXGroup` section, or an empty one for a project that has none yet. */
function groupsSection(project) {
  return project?.hash?.project?.objects?.PBXGroup ?? {}
}

/** A group's children, or an empty list: a project being built may lack either. */
function groupChildren(group) {
  const children = group?.children
  return Array.isArray(children) ? children : []
}

/**
 * Gives every child of `groupUuid` that another group also lists a reference of its
 * own. Returns the ids it created, so a caller (and a test) can see what changed.
 *
 * Left alone: children no other group lists, children that are themselves groups, and
 * children whose file reference is missing. None of those can be cloned into a file
 * reference without inventing one.
 */
function giveGroupOwnFiles(project, groupUuid) {
  const groups = groupsSection(project)
  const group = groups[groupUuid]
  const children = groupChildren(group)
  if (!group || children.length === 0) return []

  const references = project.pbxFileReferenceSection()
  const shared = new Set()
  for (const [key, other] of Object.entries(groups)) {
    if (key === groupUuid || !other || typeof other !== 'object') continue
    for (const entry of groupChildren(other)) shared.add(entry?.value)
  }

  const created = []
  for (const child of children) {
    if (!child || typeof child !== 'object') continue
    if (!shared.has(child.value)) continue
    if (!references[child.value]) continue
    const uuid = project.generateUuid()
    references[uuid] = { ...references[child.value] }
    const comment = references[`${child.value}_comment`]
    if (comment !== undefined) references[`${uuid}_comment`] = comment
    child.value = uuid
    created.push(uuid)
  }
  return created
}

/** Adds a group like `project.addPbxGroup`, but gives each of its files a reference of its own. */
function addPbxGroupWithOwnFiles(project, files, name, groupPath) {
  const group = project.addPbxGroup(files, name, groupPath)
  giveGroupOwnFiles(project, group.uuid)
  return group
}

module.exports = { addPbxGroupWithOwnFiles, giveGroupOwnFiles }
