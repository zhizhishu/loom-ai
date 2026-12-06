# LOOM iOS acceptance evidence (wave3 D2, I01–I09)

One macOS command produces the whole I-segment evidence set — screenshots,
screen recording, receipts — against a **simulated** Host (模拟 Host) on
loopback. Structure and command patterns follow the rakazo iOS screenshot
catalog (`apps/mobile/e2e/ios-screenshots`, MIT). The attribution and the full
upstream MIT text are in the Rakazo section at the bottom of this file.

> Status: **this revision is not captured yet.** The previous macOS capture
> (run 47546484366) did execute and did fail: `01-password` passed, while
> `02-thread` (I05), `02b-resume` (I07), `04-deep-link-valid`, `05-deep-link-invalid`
> and `03-oauth` failed — its logs and lone screenshots are what the flow fixes
> below are based on. Nothing in this revision has been re-run on a simulator;
> the real capture needs a GitHub macOS runner (or a macOS machine with Xcode).
> The Node suites load and pass on this tree — see “Local lightweight tests”.

## Files

| File | Owner | Role |
|---|---|---|
| `run-ios-screenshots.mjs` | D2 worker | Orchestrator: simulator choice, mock Host, recording, flow order, receipts, validation |
| `ios-screenshots.test.mjs` | D2 worker | Install-free unit tests for the orchestrator's pure parts |
| `mock-host.mjs` | mock worker | In-memory loopback Host Web v5 fixture (模拟 Host), port 3110 |
| `mock-host.test.mjs` | mock worker | Mock Host unit tests |
| `flows/*.yaml` | flows worker | Maestro flows; see `flows/README.md` |

## Exact artifact names

| Artifact | Name |
|---|---|
| Simulator app (Release, JS bundled — no Metro) | `LOOM.app` |
| Unsigned IPA | `LOOM-unsigned.ipa` (built by `.github/workflows/loom-mobile-ios-unsigned.yml`, path unchanged) |
| Evidence out dir | `--out` (never cleaned; a non-empty dir makes the run use `<out>-run-<timestamp>`) |
| Recording | `videos/I_flow.mp4` + `videos/I_flow.chapters.txt` |
| Receipts | `receipts/I-sim-runtime.txt`, `I03-oauth-ticket.txt`, `I08-widget-check.txt`, `I09-ipa-check.txt`, `I-run-status.txt` |
| Screenshots | `screens/I01-sign-in.png`, `I02-password-masked.png`, `I02-list.png`, `I04-list-last.png`, `I05-thread-reply.png`, `I07-resume.png`, `I06-valid.png`, `I06-invalid.png`, `I03-oauth-list.png` |

The runner validates that **exactly these nine** PNGs exist and are non-empty;
anything else is not acceptance evidence.

## Screenshot collection (Maestro 2.13.0)

`--test-output-dir` is `<out>/screens/`, so a literal relative
`takeScreenshot: I01-sign-in` normally lands at `<out>/screens/I01-sign-in.png`.
Maestro 2.13.0 is not consistent about that: CI run 47274736677 wrote the
files into `debug/<flow name>/takeScreenshot/`. The runner therefore always
tries to collect a missing required name, and only from this run's own
artifacts:

1. a nested `takeScreenshot/` dir below `<out>/screens/`;
2. a nested `takeScreenshot/` dir below the flow's fresh work dir
   `<out>/work/maestro/<id>/`, plus a direct `<work>/<name>`;
3. `debug/<flow name>/takeScreenshot/<name>` (the Maestro debug fallback);
4. the same layouts below the legacy `<out>/screenshots/` dir.

Every flow spawns Maestro with its own **fresh** work dir as `cwd`, so a
relative artifact can only land in this run's out dir — the repository working
directory is never scanned, and an old screenshot in the checkout can never
become evidence. A candidate is copied (never moved) into `<out>/screens/`, so
the source file stays too. Two candidates for one name are refused instead of
first-picked; a name that is still missing is reported and the run exits 1.

Every flow is attempted: a failing flow is recorded with its collected shots,
the next flow still runs, and a red flow/absent shot/absent video keeps the
run FAILED (exit 1). A missing recording stop or a failed deep link pre-step
does not skip the remaining flows either.

## Local lightweight tests (no macOS, no simulator needed)

Windows/Linux/macOS with Node ≥ 20, from the worktree root — **no install and no
skips**. The flows are checked by the dependency-free strict subset parser
`apps/mobile/e2e/flow-parse.mjs` (no `yaml` package; unsupported syntax fails
closed), so nothing is skipped in a bare checkout:

```sh
node --check apps/mobile/e2e/run-ios-screenshots.mjs
node --check apps/mobile/e2e/mock-host.mjs
node --test apps/mobile/e2e/ios-screenshots.test.mjs   # orchestrator contract
node --test apps/mobile/e2e/flow-parse.test.mjs        # flows: parser + policy
node --test apps/mobile/e2e/mock-host.test.mjs         # mock Host
```

The full mobile suite is `node --test apps/mobile/tests/*.test.mjs
apps/mobile/plugins/*.test.mjs apps/mobile/e2e/*.test.mjs`. `flow-parse.mjs`
accepts only what the six flows use (two documents, a block sequence of
single-key command maps, block maps at 4/6 spaces, plain/quoted/integer/bool
scalars) and refuses tabs, `[] {}`, `& * !`, `| >`, inline comments, duplicate
keys, nested sequences and `...`; `flow-parse.test.mjs` proves both directions.

## Colab (Linux) — what can be verified there

Linux has no `xcrun`/simulator, so only the static layer runs there:

```sh
node --check apps/mobile/e2e/run-ios-screenshots.mjs
node --check apps/mobile/e2e/mock-host.mjs
node --check apps/mobile/e2e/ios-screenshots.test.mjs
```

That proves syntax and the committed contracts; the unit suites need
`apps/mobile/src` + `apps/mobile/app`, and **the actual capture is labelled:
needs a GitHub macOS runner** (only it has `xcrun`, simulator runtimes and
Maestro).

## Real capture — GitHub macOS runner (labelled: actual capture required)

1. Push the branch, then run `.github/workflows/loom-mobile-ios-unsigned.yml`
   via `workflow_dispatch` with `capture_screens: true` (and optionally
   `run_simulator`; the two are independent). Push-triggered runs never
   capture.
2. The workflow builds the unchanged unsigned IPA, then (capture only):
   - runs `node --test apps/mobile/e2e/*.test.mjs`,
   - builds the **Release** simulator product
     (`-derivedDataPath $RUNNER_TEMP/loom-simulator` — a Release build embeds
     the JS bundle, so no Metro server is involved; the optional Debug
     simulator product path is untouched),
   - installs Maestro via the official installer
     (`curl -fsSL https://get.maestro.mobile.dev | bash`) — runner only, never
     a project dependency,
   - runs `node apps/mobile/e2e/run-ios-screenshots.mjs --app
     "$RUNNER_TEMP/loom-simulator/Build/Products/Release-iphonesimulator/LOOM.app"
     --ipa "$RUNNER_TEMP/LOOM-unsigned.ipa" --out "$RUNNER_TEMP/loom-ios-capture"`,
   - uploads `loom-ios-capture-evidence` (artifact) with `always()`, so a
     failed capture still ships receipts, logs, `screens/` and video.
3. The job timeout is 90 minutes for the slower capture path.

## Local capture (macOS machine with Xcode)

```sh
xcodebuild -workspace apps/mobile/ios/LOOM.xcworkspace -scheme LOOM \
  -configuration Release -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath /tmp/loom-simulator CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO DEVELOPMENT_TEAM= build
node apps/mobile/e2e/run-ios-screenshots.mjs \
  --app  /tmp/loom-simulator/Build/Products/Release-iphonesimulator/LOOM.app \
  --ipa  <path to LOOM-unsigned.ipa> \
  --out  <evidence out dir>
```

- `ffmpeg` is optional: when present the simctl recording is remuxed
  (`-c copy`); when absent the raw simctl h264 mp4 is kept as-is and the note
  says so.
- `SIM_UDID=<udid>` forces a specific simulator (still used by exact UDID);
  otherwise iOS 17 is preferred, else the newest runtime ≥ 16.4 — the choice
  and every runtime seen are recorded in `receipts/I-sim-runtime.txt`.
- The runner never shuts down unrelated booted simulators and never erases or
  deletes simulators.

## Known risks (recorded honestly; this revision is not captured yet)

- **The iOS 26 deep-link dialog is a real system step**: an external
  `simctl openurl` answers with `Open in “LOOM”?` (`Cancel` / `Open`), which
  replaces the app's accessibility tree. `04`, `05` and `03` therefore wait for
  the dialog *or* an already-navigated screen, tap the anchored `^Open$`
  button when it is there, and require the dialog to be gone before the
  business assertion. The awaited title is anchored to this app —
  `'Open in [“"]LOOM[”"]\?'` — so another app's confirmation dialog is never
  tapped. A runtime without the dialog skips the tap.
- **I06-invalid is implemented, not out of scope**: `apps/mobile/app/_layout.tsx`
  only returns early for non-`loom://` schemes, so an invalid loom route
  replaces the route with `/`; `apps/mobile/tests/ios-blockers.test.mjs`
  asserts that against the shipped `visit()`. The flow still requires HOME
  (SIGN OUT plus the first fixture row) with no test-side navigation, so a
  regression turns it red.
- **I05/I06-invalid scroll budget**: run 47546484366 spent 19.4s in a single
  scroll attempt — `02-thread/debug/maestro.log:138` swipes at 17:40:28.538,
  `:140` is still waiting for the post-swipe animation at 17:40:36.474, and
  `:141` reports the exhausted budget at 17:40:47.939 with the old 15s timeout.
  `02-thread` and `05-deep-link-invalid` therefore use the same row scroll
  (`timeout: 60000`, `visibilityPercentage: 60`, `centerElement: true`), an
  explicit `waitForAnimationToEnd: 3000`, and only then `assertVisible`; every
  other scroll keeps a 45s floor. `assertVisible` is **not** an exposure
  guarantee — Maestro measures against the screen and stops the scroll at 60% —
  it is the settled, present-row gate before the tap (I05) or the screenshot
  (I06-invalid).
- **I09 MinimumOSVersion is pinned, the artifact gate is still unrun**:
  `apps/mobile/plugins/with-ios-deployment-target.js:27` already pins
  `IPHONEOS_DEPLOYMENT_TARGET = '16.4'` on the application target (its preflight
  refuses to lower a higher existing requirement instead of overwriting it).
  What is not proven yet is the built artifact: the runner records the real
  `MinimumOSVersion` from the IPA into `receipts/I09-ipa-check.txt` **before**
  enforcing, then fails if it is not 16.4/16.1 — the bundle is never altered to
  pass. That check needs a real capture.
- This revision has not been captured; run 47546484366 did execute and fail as
  summarized at the top, so a green local `node --test` proves the flow logic
  and policy, not the iOS runtime behavior.

## Mock Host contract (mock worker ↔ runner)

`apps/mobile/e2e/mock-host.mjs` (mock worker's file, not the runner's) must
export:

- `export const FIXTURE` with `oauthTicket` (64 lowercase hex), `identifier`,
  `password`;
- `export async function startMockHost({ port })` →
  `{ url, oauthCallbackUrl, receipts(): {oauthRedemptions, rejectedTicketAttempts, ...}, close() }`.

The runner builds `OAUTH_CALLBACK_URL = ${HOST_URL}/#login-ticket=<64 hex>`
(fragment, never query — `apps/mobile/src/loom/login-ticket.mjs` refuses
query-string tickets) and cross-checks it against the host's own
`oauthCallbackUrl` (same-origin binding). The replay is runner-side
(`POST /api/v1/login-ticket` with `protocolVersion` imported from
`apps/mobile/src/loom/client.mjs` → 401, `oauthRedemptions` unchanged).

## Rakazo attribution and MIT license (applies to `apps/mobile/e2e/`)

The wave3 D2 iOS evidence lane adapts patterns from the project owner's local
rakazo reference snapshot (`loom/reference/rakazo`, MIT per
that snapshot's root `LICENSES.md`; working copy at commit
`b6b3ec69b6dd5b1711437d86527082353c987982`). Copyright in rakazo remains with
the Rakazo contributors. This file carries the upstream MIT license text in
full, as required for adapted source; no rakazo business domain, database
seeding, Metro/screen-relay server, publish bucket or catalog machinery is
copied.

Adapted upstream file and LOOM landing points (adaptation, not verbatim reuse):

- Upstream `packages/testkit/src/screenshots/ios-app-screenshots.ts` (commit
  `b6b3ec6`) → LOOM `apps/mobile/e2e/run-ios-screenshots.mjs`: simulator
  selection (`simulatorUdid` → `chooseSimulator`/`pickRuntime`, extended with
  an iOS-17 preference and a >= 16.4 floor), safe output-directory validation
  (`assertSafeOutputDirectory` → `validateOutputDirClaim`, with the destructive
  pre-run `rm` removed — a non-empty `--out` is never cleared), the Maestro
  invocation shape (`--udid … test --no-ansi --flatten-debug-output
  --debug-output … --test-output-dir … -e K=V …`), failure description
  (`describeFailure`), and the per-step orchestration/cleanup structure.
- Upstream `apps/mobile/e2e/ios-screenshots/README.md` and
  `flows/auth.yaml` (commit `b6b3ec6`) → LOOM `apps/mobile/e2e/flows/README.md`
  and `apps/mobile/e2e/flows/*.yaml`: `waitForAnimationToEnd` before every
  `takeScreenshot`, `extendedWaitUntil` gating, and staged sign-in-state
  captures. LOOM's flows drive LOOM's own screens with LOOM's fixture threads.
- Upstream `apps/mobile/e2e/ios-screenshots/README.md` (commit `b6b3ec6`) →
  LOOM `apps/mobile/e2e/mock-host.mjs`: the isolated-offline loopback backend
  pattern (one in-process HTTP server bound to 127.0.0.1, started/stopped by
  the capture run); the wire shapes come from LOOM's own
  `apps/mobile/src/loom/*`, not from rakazo.

```text
MIT License

Copyright (c) 2026 Rakazo contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The canonical cross-project notices file (`THIRD_PARTY_NOTICES.md`) is outside
this lane: this section is the license copy that ships with the adapted code
and must stay with `apps/mobile/e2e/` if the directory moves.
