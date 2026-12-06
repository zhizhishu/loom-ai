/**
 * Flow-file contract for the wave3 D2 iOS acceptance flows.
 *
 * Node only, install-free: `node --test apps/mobile/e2e/flow-parse.test.mjs`.
 *
 * The flows are parsed with the strict, dependency-free subset parser in
 * `flow-parse.mjs` (no `yaml` package, nothing installed), so these checks run
 * in every checkout instead of skipping. Two kinds of test live here:
 * - the parser itself: the six real flows and one refusal case per unsupported
 *   YAML construct, so the subset cannot silently widen;
 * - the flow POLICY the runner depends on: no app restart outside the first
 *   chapter, the iOS system dialog cleared before any business assertion, the
 *   scroll budgets, and the assertions that make I03/I05/I06/I07 real evidence.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseFlow } from './flow-parse.mjs';

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const FLOWS_DIR = path.join(E2E_DIR, 'flows');
const CONTRACT_FLOWS = ['01-password.yaml', '02-thread.yaml', '02b-resume.yaml', '04-deep-link-valid.yaml', '05-deep-link-invalid.yaml', '03-oauth.yaml'];

const raw = (file) => readFile(path.join(FLOWS_DIR, file), 'utf8');
const parsed = async (file) => parseFlow(await raw(file));
const indexOf = (commands, predicate) => commands.findIndex(predicate);
const has = (commands, predicate) => commands.some(predicate);

/**
 * The system deep-link dialog title, byte for byte: `Open in “LOOM”?` with
 * either curly or straight quotes. Anchored to LOOM so another app's
 * confirmation dialog is never tapped by this suite's flows.
 */
const DIALOG = 'Open in [“"]LOOM[”"]\\?';
/** The one row-scroll contract shared by I05 (02) and I06-invalid (05). */
const ROW_SCROLL = {
  element: 'Open Mock Host - Planning',
  direction: 'UP',
  timeout: 60000,
  visibilityPercentage: 60,
  centerElement: true,
};
/** The flow id of a command map, or null when the map is not single-key. */
const keyOf = (command) => (Object.keys(command).length === 1 ? Object.keys(command)[0] : null);

test('every contract flow parses as appId/name + a single-key command sequence', async () => {
  const files = (await readdir(FLOWS_DIR)).filter((file) => file.endsWith('.yaml')).sort();
  assert.deepEqual(files, [...CONTRACT_FLOWS].sort(), 'the flows directory holds exactly the six contract flows');
  for (const file of CONTRACT_FLOWS) {
    const { documents, header, commands } = await parsed(file);
    assert.equal(documents.length, 2, `${file}: two non-empty documents`);
    assert.deepEqual(Object.keys(header).sort(), ['appId', 'name'], `${file}: only appId/name frontmatter`);
    assert.equal(header.appId, '${APP_ID}', `${file}: appId comes from the runner`);
    assert.ok(commands.length >= 5, `${file}: a flow has commands`);
    for (const command of commands) {
      assert.notEqual(keyOf(command), null, `${file}: every command is a single-key map: ${JSON.stringify(command)}`);
    }
  }
});

test('the six flows take exactly the nine acceptance screenshots, in run order', async () => {
  const shots = [];
  for (const file of CONTRACT_FLOWS) {
    const { commands } = await parsed(file);
    const targets = commands.filter((command) => keyOf(command) === 'takeScreenshot').map((command) => command.takeScreenshot);
    assert.ok(targets.length > 0, `${file}: every chapter captures at least one screenshot`);
    assert.equal(new Set(targets).size, targets.length, `${file}: no duplicated screenshot name`);
    shots.push(...targets.map((target) => `${target}.png`));
  }
  assert.deepEqual(shots, [
    'I01-sign-in.png',
    'I02-password-masked.png',
    'I02-list.png',
    'I04-list-last.png',
    'I05-thread-reply.png',
    'I07-resume.png',
    'I06-valid.png',
    'I06-invalid.png',
    'I03-oauth-list.png',
  ], 'the chapters, the runner batch order (01→02→02b→04→05→03) and the evidence names agree');
});

test('the subset parser refuses every YAML construct the flows do not use', () => {
  const header = 'appId: a\nname: n\n---\n';
  const cases = [
    ['tab indentation', `${header}- tapOn:\n\tid: x`],
    ['flow mapping', `${header}- tapOn: {id: x}`],
    ['flow sequence', `${header}- tapOn: [x]`],
    ['anchor', `${header}- tapOn: &a x`],
    ['alias', `${header}- tapOn: *a`],
    ['tag', `${header}- tapOn: !!str x`],
    ['block scalar', `${header}- tapOn: |\n    x`],
    ['folded scalar', `${header}- tapOn: >\n    x`],
    ['inline comment', `${header}- tapOn: x # note`],
    ['nested inline mapping', `${header}- extendedWaitUntil:\n    visible: a: b`],
    ['duplicate key', `${header}- extendedWaitUntil:\n    visible: a\n    visible: b`],
    ['odd indentation', `${header}- extendedWaitUntil:\n   visible: a`],
    ['nested sequence', `${header}- extendedWaitUntil:\n  - visible: a`],
    // A list is allowed ONLY as `runFlow.commands`, never under another key.
    ['list under a non-runFlow key', `${header}- tapOn:\n    commands:\n      - text: x`],
    ['list under runFlow.when', `${header}- runFlow:\n    when:\n      - visible: a`],
    ['list under runFlow without the commands key', `${header}- runFlow:\n    when:\n      visible: a\n    steps:\n      - tapOn: x`],
    ['command item nested too shallowly', `${header}- runFlow:\n    commands:\n      - tapOn:\n        text: x`],
    ['deeper than the supported 10 spaces', `${header}- runFlow:\n    commands:\n      - tapOn:\n          text: x\n            extra: y`],
    ['unterminated quote', `${header}- tapOn: 'x`],
    ['bare sequence item', `${header}- tapOn`],
    ['document end marker', `${header}- tapOn: x\n...`],
    ['one document only', 'appId: a\nname: n\n'],
    ['three documents', `${header}- tapOn: x\n---\n- tapOn: y`],
    ['unknown header key', 'appId: a\nname: n\ntags: x\n---\n- tapOn: x'],
    ['carriage return', 'appId: a\r\nname: n\r\n---\r\n- tapOn: x'],
  ];
  for (const [what, source] of cases) {
    assert.throws(() => parseFlow(source), /unsupported flow YAML/, `${what} must fail closed`);
  }
  // The same shapes ARE accepted when written in the subset grammar.
  const ok = parseFlow(`${header}- extendedWaitUntil:\n    visible: '.*a.*'\n    timeout: 45000\n- tapOn:\n    id: 'x'\n`);
  assert.deepEqual(ok.commands, [
    { extendedWaitUntil: { visible: '.*a.*', timeout: 45000 } },
    { tapOn: { id: 'x' } },
  ]);
  // The one nested list in the subset: `runFlow` → `when` map + `commands` list.
  const conditional = parseFlow(`${header}- runFlow:\n    when:\n      visible: 'Open in [“"]LOOM[”"]\\?'\n    commands:\n      - tapOn:\n          text: '^Open$'\n          retryTapIfNoChange: true\n`);
  assert.deepEqual(conditional.commands, [{
    runFlow: {
      when: { visible: 'Open in [“"]LOOM[”"]\\?' },
      commands: [{ tapOn: { text: '^Open$', retryTapIfNoChange: true } }],
    },
  }]);
});

test('no chapter restarts the app, and only I01 launches it with stopApp:true', async () => {
  for (const file of CONTRACT_FLOWS) {
    const { commands } = await parsed(file);
    const launches = commands.filter((command) => keyOf(command) === 'launchApp');
    const expectStopApp = file === '01-password.yaml' ? true : file === '02b-resume.yaml' ? false : null;
    if (expectStopApp === null) {
      assert.deepEqual(launches, [], `${file}: only the first chapter restarts the app`);
    } else {
      assert.equal(launches.length, 1, `${file}: exactly one launchApp`);
      assert.equal(launches[0].launchApp.stopApp, expectStopApp, `${file}: stopApp is ${expectStopApp}`);
    }
    // clearState would drop the in-memory session the later chapters depend on,
    // and Maestro hideKeyboard does not work on iOS 26 (commands, not comments).
    assert.equal(has(commands, (command) => keyOf(command) === 'hideKeyboard'), false, `${file}: no Maestro hideKeyboard command`);
    for (const command of launches) {
      assert.equal(Object.hasOwn(command.launchApp, 'clearState'), false, `${file}: launchApp never clears state`);
    }
  }
});

test('I07 asserts the reply before backgrounding and again after a non-stopping resume', async () => {
  const { commands } = await parsed('02b-resume.yaml');
  const home = indexOf(commands, (command) => keyOf(command) === 'pressKey' && command.pressKey === 'Home');
  const launch = indexOf(commands, (command) => keyOf(command) === 'launchApp');
  const replyWaits = commands
    .map((command, index) => ({ command, index }))
    .filter(({ command }) => command.extendedWaitUntil?.visible === '.*Mock Host reply: Hello from iOS.*'
      || command.assertVisible === '.*Mock Host reply: Hello from iOS.*');
  assert.ok(replyWaits.length >= 2, 'the reply is asserted before AND after the resume');
  assert.ok(replyWaits[0].index < home && replyWaits[1].index > launch, 'the resume sits between the two reply assertions');
  assert.equal(commands[launch].launchApp.stopApp, false);
  assert.ok(has(commands, (command) => keyOf(command) === 'assertNotVisible' && command.assertNotVisible === 'SERVER ADDRESS'));
  assert.deepEqual(commands.at(-1), { takeScreenshot: 'I07-resume' });
});

test('I05 still sends in the Planning thread and waits for the mock reply', async () => {
  const { commands } = await parsed('02-thread.yaml');
  const scroll = commands.find((command) => keyOf(command) === 'scrollUntilVisible');
  assert.deepEqual(scroll, { scrollUntilVisible: ROW_SCROLL }, 'the row scroll uses the shared 60%/centered/settle-sized contract');
  // scroll → explicit animation settle → present-row gate → the real tap. The
  // gate is not an exposure guarantee (the scroll stops at 60% of the screen).
  const scrollAt = indexOf(commands, (command) => keyOf(command) === 'scrollUntilVisible');
  const settleAt = indexOf(commands, (command) => keyOf(command) === 'waitForAnimationToEnd');
  const assertAt = indexOf(commands, (command) => command.assertVisible === 'Open Mock Host - Planning');
  const tapAt = indexOf(commands, (command) => command.tapOn === 'Open Mock Host - Planning');
  assert.ok(scrollAt < settleAt && settleAt < assertAt && assertAt < tapAt, 'scroll → waitForAnimationToEnd → assertVisible → tapOn');
  assert.deepEqual(commands[settleAt], { waitForAnimationToEnd: { timeout: 3000 } });
  assert.ok(has(commands, (command) => command.assertVisible?.id === 'thread-composer'), 'the detail screen is proven by its composer id');
  assert.ok(has(commands, (command) => command.extendedWaitUntil?.visible === 'Mock Host - Planning'), 'the thread title is read from the projection');
  assert.ok(indexOf(commands, (command) => command.inputText === 'Hello from iOS') > tapAt, 'the message is typed after the thread opened');
  assert.ok(has(commands, (command) => command.tapOn?.id === 'thread-send'), 'the send button is the real one');
  assert.ok(has(commands, (command) => command.extendedWaitUntil?.visible === '.*Mock Host reply: Hello from iOS.*'));
  assert.deepEqual(commands.at(-1), { takeScreenshot: 'I05-thread-reply' });
});

test('the deep-link chapters dismiss the iOS system dialog conditionally, never with a bare optional tap', async () => {
  const targets = {
    '04-deep-link-valid.yaml': (commands) => indexOf(commands, (command) => command.extendedWaitUntil?.visible === 'Mock Host - Notes'),
    '05-deep-link-invalid.yaml': (commands) => indexOf(commands, (command) => command.extendedWaitUntil?.visible === 'SIGN OUT|Sign out'),
    '03-oauth.yaml': (commands) => indexOf(commands, (command) => command.tapOn === 'SIGN OUT|Sign out'),
  };
  // The only activation shape the chapters may use: gated on the dialog itself,
  // and `retryTapIfNoChange` because run 47649793568's single tap on the exact
  // `Open` element (`debug/maestro.log`: bounds [205,450][345,498]) reported
  // COMPLETED and left the dialog up for the whole 15s gate.
  const conditional = {
    runFlow: {
      when: { visible: DIALOG },
      commands: [{ tapOn: { text: '^Open$', retryTapIfNoChange: true } }],
    },
  };
  const preludes = [];
  for (const [file, target] of Object.entries(targets)) {
    const { commands } = await parsed(file);
    // No unguarded `^Open$` tap and no `optional: true` anywhere: both were the
    // original defect (a skipped tap and a tap that did nothing look identical).
    assert.deepEqual(commands.filter((command) => command.tapOn?.text === '^Open$'), [], `${file}: no unconditional ^Open$ tap`);
    assert.equal(has(commands, (command) => command.tapOn?.optional === true), false, `${file}: no bare optional tap`);
    const attempts = commands
      .map((command, index) => ({ command, index }))
      .filter(({ command }) => command.runFlow?.when?.visible === DIALOG);
    assert.equal(attempts.length, 2, `${file}: exactly two bounded conditional attempts (no unbounded retry loop)`);
    for (const { command } of attempts) assert.deepEqual(command, conditional, `${file}: the conditional activation is the shared shape`);
    const wait = indexOf(commands, (command) => [`${DIALOG}|SIGN OUT|Sign out`, `${DIALOG}|Mock Host - Notes`]
      .includes(command.extendedWaitUntil?.visible));
    const gone = indexOf(commands, (command) => command.extendedWaitUntil?.notVisible === DIALOG);
    const business = target(commands);
    assert.ok(wait !== -1 && gone !== -1, `${file}: the dialog is awaited and then proven gone`);
    // Order: wait for dialog-or-destination → settle → tap → settle → tap → gate → business.
    assert.deepEqual(commands[attempts[0].index - 1], { waitForAnimationToEnd: { timeout: 3000 } }, `${file}: the dialog settles before the first attempt`);
    assert.deepEqual(commands[attempts[1].index - 1], { waitForAnimationToEnd: { timeout: 3000 } }, `${file}: and again between the two attempts`);
    assert.ok(wait < attempts[0].index && attempts[1].index < gone && gone < business, `${file}: dialog handling precedes the business assertion`);
    assert.ok(!has(commands, (command) => keyOf(command) === 'openLink'), `${file}: the link still comes from the runner, not the flow`);
    preludes.push(commands.slice(wait + 1, gone + 1));
  }
  // The first wait names each chapter's own destination, so the shared part is
  // everything after it: settle → tap → settle → tap → gate.
  for (const prelude of preludes) assert.deepEqual(prelude, preludes[0], 'the three chapters handle the dialog identically');
  assert.deepEqual(preludes[0].map(keyOf), ['waitForAnimationToEnd', 'runFlow', 'waitForAnimationToEnd', 'runFlow', 'extendedWaitUntil']);
  assert.equal(preludes[0].length, 5, 'the prelude is bounded: no third attempt and no extra action');
});

test('I06-invalid reaches home from the detail screen without test-side navigation', async () => {
  const { commands } = await parsed('05-deep-link-invalid.yaml');
  for (const command of commands) {
    assert.notEqual(keyOf(command), 'openLink', 'no openLink');
    assert.notEqual(keyOf(command), 'launchApp', 'no relaunch');
    assert.notEqual(command.tapOn, 'Back', 'no test-side Back');
    assert.notEqual(command.pressKey, 'Back', 'no hardware back');
  }
  assert.deepEqual(commands[indexOf(commands, (command) => keyOf(command) === 'scrollUntilVisible')], { scrollUntilVisible: ROW_SCROLL },
    'the first fixture row uses the same row-scroll contract as I05');
  const scrollAt = indexOf(commands, (command) => keyOf(command) === 'scrollUntilVisible');
  assert.deepEqual(commands[scrollAt + 1], { waitForAnimationToEnd: { timeout: 3000 } }, 'the scroll settles before the check');
  assert.equal(commands[scrollAt + 2].assertVisible, 'Open Mock Host - Planning', 'the row is asserted present (no tap follows)');
  assert.deepEqual(commands.at(-1), { takeScreenshot: 'I06-invalid' });
});

test('I06-valid proves the Notes detail screen and keeps its screenshot last', async () => {
  const { commands } = await parsed('04-deep-link-valid.yaml');
  assert.ok(has(commands, (command) => command.extendedWaitUntil?.visible === 'Mock Host - Notes'));
  assert.ok(has(commands, (command) => command.assertVisible?.id === 'thread-composer'));
  assert.deepEqual(commands.at(-2), { waitForAnimationToEnd: { timeout: 3000 } });
  assert.deepEqual(commands.at(-1), { takeScreenshot: 'I06-valid' });
});

test('I03 still pastes the same-origin ticket and submits it through the UI', async () => {
  const { commands } = await parsed('03-oauth.yaml');
  const paste = indexOf(commands, (command) => command.inputText === '${OAUTH_CALLBACK_URL}');
  assert.ok(paste !== -1, 'the minted same-origin callback is pasted');
  assert.deepEqual(commands[paste + 1], { pressKey: 'Enter' }, 'LOGIN LINK is dismissed with the app Done, not hideKeyboard');
  assert.deepEqual(commands[paste + 2], { waitForAnimationToEnd: { timeout: 3000 } }, 'the keyboard inset settles first');
  const submit = indexOf(commands, (command) => command.tapOn === 'Sign in with the link');
  assert.deepEqual(commands[submit - 1]?.scrollUntilVisible?.element, 'Sign in with the link', 'the submit button is revealed after the focused field moved the viewport');
});

test('every scrollUntilVisible has a direction and survives one slow iOS settle', async () => {
  let scrolls = 0;
  for (const file of CONTRACT_FLOWS) {
    const { commands } = await parsed(file);
    for (const command of commands) {
      if (keyOf(command) !== 'scrollUntilVisible') continue;
      scrolls += 1;
      const spec = command.scrollUntilVisible;
      assert.ok(['UP', 'DOWN'].includes(spec.direction), `${file}: a scroll direction is declared`);
      assert.ok(Number.isInteger(spec.timeout) && spec.timeout >= 45000, `${file}: timeout ${spec.timeout} must cover one attempt (19.4s measured on the runner)`);
      assert.ok(spec.element !== undefined, `${file}: a scroll needs an element`);
      // Only the two row scrolls (I05 in 02, I06-invalid in 05) relax visibility
      // and center the row; every other scroll keeps the 45s floor and the
      // default 100% contract.
      const rowScroll = spec.element === 'Open Mock Host - Planning';
      assert.equal(spec.timeout, rowScroll ? 60000 : 45000, `${file}: 60s for the centered row scroll, 45s otherwise`);
      assert.equal(spec.visibilityPercentage, rowScroll ? 60 : undefined, `${file}: only the row scroll relaxes visibility`);
      assert.equal(spec.centerElement, rowScroll ? true : undefined, `${file}: only the row scroll centers the row`);
    }
  }
  assert.equal(scrolls, 7, 'six chapters keep seven scrolls (02-thread and 05 keep the row scrolls)');
});
