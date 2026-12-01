import assert from 'node:assert/strict'
import { pause } from './host-web-browser.mjs'

const one = selector => `document.querySelector(${JSON.stringify(selector)})`
const testId = value => `[data-testid="${value}"]`
const enabled = selector => `Boolean(${one(selector)} && !${one(selector)}.disabled)`

// Actual production loom-native UI setup. The injected HTTP reader observes
// durable Core results; it never creates profiles, writes Runtime permissions
// or creates the work thread directly.
export async function configureBrowserCamp({ browser, read, workspace, name }) {
  const profiles = await read('members.list')
  const member = profiles.find(profile => profile.presence === 'present')
  assert.ok(member)
  assert.ok(!member.runtimeConfiguration, 'fresh Host must begin without a configured member')

  await browser.evaluate(`location.href='/?section=runtime'`)
  await browser.wait(`${enabled(testId('runtime-check-codex-cli'))}`, 30_000)
  await browser.click(one(testId('runtime-check-codex-cli')))
  await browser.wait(`${enabled(testId('runtime-check-start'))}`)
  await browser.click(one(testId('runtime-check-start')))

  let installation
  for (let attempt = 0; attempt < 1250; attempt++) {
    installation = (await read('runtime.installations.list')).find(item => item.adapterKind === 'codex-cli' && item.memberRuntimeDefaults)
    if (installation) break
    await pause(100)
  }
  assert.ok(installation, 'UI Runtime check did not produce usable Codex defaults')
  await browser.wait(`!${one(testId('runtime-check-start'))}`, 125_000)

  await browser.evaluate(`location.href='/'`)
  await browser.wait(`${one('button[data-icon="people"]')}!==null`, 30_000)
  await browser.click(one('button[data-icon="people"]'))
  await browser.wait(`${one(testId(`assistant-person-${member.agentId}`))}!==null`)
  await browser.click(one(testId(`assistant-person-${member.agentId}`)))
  await browser.wait(`${enabled(testId('assistant-tab-runtime'))}`)
  await browser.click(one(testId('assistant-tab-runtime')))
  await browser.wait(`${enabled(testId('assistant-runtime-codex-cli'))}`, 30_000)
  await browser.click(one(testId('assistant-runtime-codex-cli')))

  for (const [key, value] of [['sandbox_mode', 'workspace-write'], ['approval_policy', 'on-request']]) {
    const trigger = one(testId(`permission-${key}`))
    await browser.wait(`Boolean(${trigger} && !${trigger}.disabled)`)
    await browser.click(trigger)
    const option = `[...document.querySelectorAll('[role=menuitemradio]')].find(e=>e.textContent.trim().startsWith(${JSON.stringify(value)}))`
    await browser.wait(`Boolean(${option})`)
    await browser.click(option)
  }

  await browser.wait(`${enabled(testId('assistant-save-runtime'))}`)
  await browser.click(one(testId('assistant-save-runtime')))
  if (await browser.evaluate(`Boolean(${one(testId('assistant-confirm-save'))})`)) {
    await browser.click(one(testId('assistant-confirm-save')))
  }

  let configured
  for (let attempt = 0; attempt < 100; attempt++) {
    configured = (await read('members.list')).find(profile => profile.agentId === member.agentId)
    if (configured?.runtimeConfiguration?.adapterKind === 'codex-cli') break
    await pause(100)
  }
  assert.equal(configured?.runtimeConfiguration?.adapterKind, 'codex-cli')
  assert.equal(configured.runtimeConfiguration.permissions.values.sandbox_mode, 'workspace-write')
  assert.equal(configured.runtimeConfiguration.permissions.values.approval_policy, 'on-request')
  await browser.wait(`${one(testId('assistant-save-runtime'))}?.disabled`)
  await browser.click(one(testId('surface-dialog-back')))

  await browser.wait(`${one('button[data-icon="plus"]')}!==null`)
  await browser.click(one('button[data-icon="plus"]'))
  await browser.wait(`${enabled(testId('room-mode-work'))}`)
  await browser.click(one(testId('room-mode-work')))
  await browser.click(one(testId('room-work-name')))
  await browser.send('Input.insertText', { text: name })
  await browser.click(one(testId('room-work-goal')))
  await browser.send('Input.insertText', { text: `${name}：真实 Host Web 验收工作区与运行证据。` })

  await browser.click(one(testId('room-browse-workspace')))
  await browser.wait(`${enabled(testId('host-workspace-enter-path'))}`)
  await browser.click(one(testId('host-workspace-enter-path')))
  await browser.wait(`${enabled(testId('host-workspace-path-input'))}`)
  await browser.click(one(testId('host-workspace-path-input')))
  await browser.evaluate(`${one(testId('host-workspace-path-input'))}.select()`)
  await browser.send('Input.insertText', { text: workspace })
  await browser.click(one(testId('host-workspace-path-go')))
  await browser.wait(`${enabled(testId('host-workspace-use-current'))} && ${one('.ln-workspace-current-path')}?.textContent===${JSON.stringify(workspace)}`)
  await browser.click(one(testId('host-workspace-use-current')))
  await browser.wait(`!${one(testId('host-workspace-use-current'))}`)
  await browser.wait(`document.body.innerText.includes(${JSON.stringify(workspace)})`)
  await browser.wait(`${enabled(testId('room-submit'))}`)
  await browser.click(one(testId('room-submit')))
  await browser.wait(`${one('[contenteditable=true]')}!==null`, 30_000)

  let mission
  for (let attempt = 0; attempt < 100; attempt++) {
    mission = (await read('missions.list')).find(item => item.title === name)
    if (mission) break
    await pause(100)
  }
  assert.ok(mission, 'UI-created work was absent from the Core mission projection')
  assert.equal(mission.projectPath, workspace)
  assert.equal(mission.title, name)
  return { threadId: mission.threadId, member: configured }
}
