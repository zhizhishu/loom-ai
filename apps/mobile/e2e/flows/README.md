# LOOM iOS acceptance flows (D2, I01-I07)

Maestro flows for the iOS screenshot acceptance run. Structure and command
patterns follow the rakazo iOS screenshot catalog
(`apps/mobile/e2e/ios-screenshots`, MIT; attribution and the full MIT text are
in `apps/mobile/e2e/README.md`): every
`takeScreenshot` is preceded by `waitForAnimationToEnd`, waits are
`extendedWaitUntil`, and each capture has a deterministic name.

## Run order (all on one booted simulator, one `maestro test` per file)

| # | Flow | Captures | Chapter start |
|---|---|---|---|
| 1 | `01-password.yaml` | I01-sign-in, I02-password-masked, I02-list, I04-list-last | I01 |
| 2 | `02-thread.yaml` | I05-thread-reply | I05 |
| 3 | `02b-resume.yaml` | I07-resume | I07 |
| 4 | runner opens the valid deep link, then `04-deep-link-valid.yaml` (flow stays on the Notes detail screen) | I06-valid | — |
| 5 | runner opens the invalid deep link while the app is on the Notes detail screen left by 04, then `05-deep-link-invalid.yaml` — the flow requires HOME (thread list) as the outcome | I06-invalid | — |
| 6 | `03-oauth.yaml` | I03-oauth-list | — |

Runner pre-steps, between the flows shown:

```sh
# before 04-deep-link-valid.yaml (app signed in, on any screen):
xcrun simctl openurl booted 'loom://thread/ios-acceptance-02'
# before 05-deep-link-invalid.yaml (while the app is on the Notes detail
# screen left by 04 — no test-side navigation in between):
xcrun simctl openurl booted 'loom://thread/not/valid'
```

I06-invalid is the acceptance assertion of the requirement that an invalid
thread id sends the app back to HOME from a detail screen. It can expose an
existing app failure: the current app code returns early on unrecognized
routes (`apps/mobile/app/_layout.tsx`, `visit()`), which would leave the app
parked on the Notes detail screen and fail this flow. That business fix is
deliberately out of scope here (flows and testID props only). These flows
have been validated statically only — nothing has been run or accepted yet.

State carries across the run: the app is installed fresh for `01-password.yaml`
("clean initial state") and every later flow resumes the same app process, so
the session signed in during flow 1 is still alive in flow 6. Do not pass
`clearState` and do not reinstall between flows; `01-password.yaml` restarts
the app itself but deliberately does not clear data, so a debug build keeps its
Metro bundler URL (same reason rakazo's launch subflow avoids it).

## Environment variables (`maestro test -e KEY=VALUE ...`)

| Variable | Value |
|---|---|
| `APP_ID` | `com.loom.mobile` (derived from `apps/mobile/app.json` `ios.bundleIdentifier`; `app.config.ts` uses the same default) |
| `HOST_URL` | `http://127.0.0.1:3110` |
| `FIXTURE_IDENTIFIER` | `ios@example.test` |
| `FIXTURE_PASSWORD` | `ios-screenshot-password` |
| `OAUTH_CALLBACK_URL` | `http://127.0.0.1:3110/#login-ticket=` + 64 lowercase hex chars. Same origin as `HOST_URL`, ticket in the fragment, never in the query (`src/loom/login-ticket.mjs` refuses query-string tickets and binds web links to the selected server). |
| `OUT_DIR` | Absolute output directory; screenshots land in `${OUT_DIR}/screens/`. |

## testID additions the flows rely on

Minimal `testID` props were added to two screens so the flows target inputs
and buttons by a stable identifier instead of placeholder text, which
disappears once a field is filled and is ambiguous next to the screen's
uppercase section labels:

- `apps/mobile/app/sign-in.tsx`: `sign-in-server`, `sign-in-identifier`,
  `sign-in-password`, `sign-in-ticket-link`.
- `apps/mobile/app/thread/[id].tsx`: `thread-composer`, `thread-title`, `thread-send`.

Everything else is addressed by visible text or accessibility labels that the
screens already expose. Thread-list rows carry the accessibility label
`Open <title>` (`apps/mobile/app/index.tsx`), so flows tap rows by that full
label and assert on `.*<title>.*` regexes, which match whether iOS exposes the
row by its label, by its Text child, or both.

## Keyboard dismissal (iOS 26 / Maestro 2.13.0)

Run 47267811399 failed on Maestro `hideKeyboard`; do not use that command.
Sign-in inputs expose Done (`pressKey: Enter`) to blur without authenticating,
including the multiline login-link field. The thread composer keeps Return as
newline, so flow 02 taps its fixed title (`thread-title`) to call
`Keyboard.dismiss` instead. Every text entry is followed by dismissal and an
animation wait; scroll the OAuth input and submit button into view separately.
These contracts are guarded by `e2e/ios-screenshots.test.mjs`; simulator behavior
still needs a macOS capture run. Rakazo supplies keyboard/background-dismissal
source patterns, but its flows also use `hideKeyboard`, not a proven iOS 26 fix.

## Optional future exercise (not part of this acceptance)

The app also accepts a native OS-level ticket callback:
`loom://auth-ticket#` + 64 lowercase hex chars — the native grammar in
`src/loom/login-ticket.mjs` carries the bare ticket in the fragment (no
`login-ticket=` key). Delivering it via Maestro `openLink` (simctl openurl)
after selecting the server on the sign-in screen exercises the app's own
Linking handler; a pasted `http://` callback must NOT be `openLink`ed because
iOS opens http links in Safari, not the app. Exercising that path needs a
second fresh one-time ticket and runner coordination, so it is deliberately
left out of this acceptance; `03-oauth.yaml` covers I03 through the
same-origin paste-and-submit UI instead.
