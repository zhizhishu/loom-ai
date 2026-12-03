# LOOM iOS acceptance evidence (wave3 D2, I01–I09)

One macOS command produces the whole I-segment evidence set — screenshots,
screen recording, receipts — against a **simulated** Host (模拟 Host) on
loopback. Structure and command patterns follow the rakazo iOS screenshot
catalog (`apps/mobile/e2e/ios-screenshots`, MIT; see root `LICENSES.md` and
root `THIRD_PARTY_NOTICES.md` section 13).

> Status: statically validated only. **No actual capture has been run or
> accepted yet** — the real capture needs a GitHub macOS runner (or any macOS
> machine with Xcode).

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
| Screenshots | `screenshots/I01-sign-in.png`, `I02-password-masked.png`, `I02-list.png`, `I04-list-last.png`, `I05-thread-reply.png`, `I07-resume.png`, `I06-valid.png`, `I06-invalid.png`, `I03-oauth-list.png` |

The runner validates that **exactly these nine** PNGs exist and are non-empty;
anything else is not acceptance evidence.

## Local lightweight tests (no macOS, no simulator needed)

Windows/Linux/macOS with Node ≥ 20, from the worktree root — no install
(`yaml` resolves from the ancestor `node_modules`; when it cannot resolve, the
YAML contract check skips instead of failing):

```sh
node --check apps/mobile/e2e/run-ios-screenshots.mjs
node --check apps/mobile/e2e/mock-host.mjs
node --test apps/mobile/e2e/ios-screenshots.test.mjs
node --test apps/mobile/e2e/mock-host.test.mjs
```

## Colab (Linux) — what can be verified there

Linux has no `xcrun`/simulator, so only the static layer runs there:

```sh
node --check apps/mobile/e2e/run-ios-screenshots.mjs
node --check apps/mobile/e2e/mock-host.mjs
node --test apps/mobile/e2e/ios-screenshots.test.mjs
node --test apps/mobile/e2e/mock-host.test.mjs
```

That proves syntax, the simulator-choice logic, the safe-output (never
destructive) logic, the exact flow-variable and screenshot-name contracts, and
the mock Host behavior. **The actual capture is labelled: needs a GitHub macOS
runner** (only it has `xcrun`, simulator runtimes and Maestro).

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
     failed capture still ships receipts, logs, screenshots and video.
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

## Known risks (recorded honestly, nothing has been executed)

- **I06-invalid may fail against the current app**: the app's
  `apps/mobile/app/_layout.tsx` `visit()` returns early on unrecognized
  routes, so the app may stay parked on the detail screen instead of going
  home. The runner keeps the assertion (05-deep-link-invalid requires HOME) so
  the run honestly catches the current behavior — a red run there is the
  honest result, not a runner bug. The business fix is out of scope.
- **I09 MinimumOSVersion may not be 16.4/16.1**: the root app config does not
  pin it and Expo 58 may emit a different value. The runner records the raw
  value into `receipts/I09-ipa-check.txt` **before** enforcing, then fails if
  it is not 16.4/16.1 — the bundle is never altered to pass.
- Nothing has been executed on macOS yet; a green local `node --test` proves
  the logic, not the capture.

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
