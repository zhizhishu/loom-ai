# Disposable Colab mail acceptance (A2)

**Colab/Linux only. No cargo, installs or services on the owner's Windows machine.**
The sink never relays. SMTP uses existing pinned `aiosmtpd==1.4.6`; HTTP uses Python stdlib.
Both protocols share a 100-message memory-only inbox at `http://127.0.0.1:8025/`.
Use dummy accounts only. The inbox intentionally displays mail contents; never expose it publicly.

## Run the complete sequence

From the root of the Colab copy of this worktree:

```sh
bash scripts/acceptance/wave3/mail-sink/run-colab.sh
```

Prerequisites: Linux, Bash, Python 3 with venv/pip support, Cargo and the project's Rust toolchain,
a working native Rust build environment, OpenSSL CLI, `mktemp`, `setsid`, `sha256sum`, and access
to dependency registries. The script does not install system packages or change the Rust toolchain.
Ports **1587, 1465 and 8025 must be free**; it never kills a process to free them.
Concurrent runs on the same machine are not supported. Host HTTP uses a separately selected
loopback port; a bind race fails the run rather than attaching to another Host.

The script creates a unique private `.runtime/run-*` directory with umask 077. It:

1. Creates a venv, installs `requirements.txt`, and generates a one-day CA and localhost-only
   server certificate. TLS verification stays enabled. Keys are disposable and never checked in.
2. Runs these commands from the repository root, stopping on any nonzero exit:
   ```sh
   cargo test -p loom-web --locked
   cargo test -p loom-web --lib --locked --no-run --message-format=json
   cargo build -p loom-host --bin loom-host --locked --message-format=json
   ```
   It discovers the actual library-test and Host executable paths from Cargo compiler-artifact
   JSON, requiring exactly one match for each. It never guesses a hashed executable name.
3. Runs `test_acceptance.py Acceptance`, which owns and closes its own sink. This calls the
   actual Rust `mail::tests::acceptance_transport` ignored test in separate processes and rejects
   a zero-test executable. Coverage includes STARTTLS, implicit TLS, HTTP, SMTP preference,
   fallback, explicit-mode isolation, failure/redirect/timeout/invalid ID, injection and hostname
   rejection, plus the shared escaped inbox page.
4. Only after transport teardown, runs `test_acceptance.py HostAcceptance`. This class owns a
   fresh sink and sequential disposable Host instances for **SMTP STARTTLS and HTTP**.
   Each round completes the real HTTP invite/account, verification and password-reset lifecycle.

Progress includes named stages and actual exit codes, not mail contents or exception values.
Build/setup output stays in private stage logs; Host stdout is consumed as protocol frames and
Host stderr is discarded (startup can print a one-time claim secret). Python failure reports
withhold traceback/exception values to prevent accidental token disclosure. A missing message,
wrong transport, deadline, unexpected status or rejected startup fails the suite. Generic
`accepted/unconfirmed` responses alone never count as delivery.

Timeout fixtures deliberately **succeed after 11 seconds** (SMTP 250 plus inbox delivery;
HTTP 200 plus a nonempty ID). Without the mailer's 10-second deadline, explicit-mode tests
therefore see unexpected success, and SMTP auto mode fails to produce the required HTTP fallback.
After every Rust transport invocation, the suite waits at most 20 seconds for tracked slow
handlers to finish or cancel, even when the subprocess fails. It also requires each slow test to
have exercised exactly one delayed handler. Only then does it inspect and clear the inbox.
HTTP may accept after client disconnect and must leave one late HTTP message; SMTP DATA may be
cancelled on disconnect or leave one late SMTP message. Auto must still leave exactly one HTTP
fallback message. These late side effects are intentional, drained before subsequent tests,
and are not reported as successful client delivery. No elapsed-time pass threshold is used.

EXIT/INT/TERM cleanup targets only runner-created process groups. Python also closes its own Host
and sink. Runtime directories are retained, never automatically removed; there is no recursive
cleanup of external paths. Treat retained fixture databases, TLS keys and logs as private and do
not upload them wholesale. No production environment files, OAuth credentials or accounts are used.

## Exact fixture boundary (approved option A)

This is **API-only personal Desktop-adapter acceptance**, not Server OAuth/bootstrap acceptance
and not browser/UI acceptance. The HTML entry is explicitly a minimal API fixture, not the built
frontend. Screenshots, real GitHub/Google login and the full A01–A15 matrix remain separate.

The existing compatibility entry is launched with a leading `--data-dir`, **not** the `run`
subcommand:

```text
loom-host --data-dir <round>/core --skill-library-root <round>/skills
  --runtime-camp-files-root <round>/runtime-files --mcp-config-path <round>/mcp.json
```

All paths are fresh absolute paths under this invocation's `.runtime/run-*`. HOME and TMPDIR are
isolated too. MCP is an empty schema-v2 config. The Host receives a small environment allowlist,
`LOOM_DEPLOYMENT_MODE=personal` and only the selected dummy mail transport. Leading path flags
select the existing Desktop pipe adapter; it provides the Desktop channels required for personal
mode. In contrast, `loom-host run` remains Server-mode even with the personal environment marker.
The tests wait for `core_startup: ready`, then call existing `host.web.start` over stdin/stdout with
loopback listen, explicit matching `publicOrigin`, and the API fixture UI directory. Readiness and
mail polling are bounded. HTTP clients disable proxies and automatic redirects.

Before launch, the test creates only a **NEW** private `core/web-identities.json` sidecar:
version 1, `allowMemberLogin=true`, empty users/credentials, no owner GitHub binding, and one
unrestricted unused invite. The invite has a random token, one-hour expiry, fixture creator label
and only its domain-separated SHA-256 digest on disk. This deliberately seeds test policy/invite
state; it is not an Owner-issued production invite or a production bootstrap recipe. No OAuth
identity, password credential, verified email, session or application SQLite data is fabricated.
Rust initializes the fresh Core database and creates the actual member/hash through
`POST /api/v1/auth/invite/redeem`.

Each transport round requires:

- Redeem the invite and login ticket; observe the email initially unverified.
- Receive the actual verification email from `/messages`, verify transport, recipient and fixed
  same-origin link shape, then POST its proof to `/auth/email/verify`; re-read verified state.
- Log in twice in total, keeping two distinct old bearer sessions; prove both work before reset.
- Request `/auth/password/request`, actually receive its reset email using the selected transport,
  then POST the proof and new password to `/auth/password/reset` without restarting the Host.
- Require both old sessions to return 401, the old password to fail, the new password to create a
  usable session for the same identity, and replay of the reset proof to return the invalid-link
  error. No mocked mailer or intercepted auth response is used.

Reuse: existing `MailSink` and Rust transport test; Host pipe launch/readiness/request semantics
from `scripts/lib/host-test-client.mjs` and `cloud-member-lifecycle.test.mjs` (but **not** that test's
OAuth provider/profile mocks); schema from `identity_store.rs`, empty MCP shape from `mcp.rs`.
The local MIT Mikka `lib/auth-email.ts` and `lib/mail-delivery.ts` are the account/mail reference;
this harness adds only Python stdlib orchestration of LOOM's existing APIs, not another auth system.
No additional helper module or dependency is introduced.

## Lock and evidence status

The user reported **Colab `cargo check -p loom-web` RC0** and returned the real generated
`Cargo.lock`; that lock is present. This is user-provided build evidence, **not** a claim that this
runner or the live E2E has run. Never regenerate the lock locally or handwrite checksums.
All runner Cargo commands use `--locked`; its exit trap checks the lock hash and fails if it changed,
without restoring or rewriting it. Root manifests/product Rust/frontend are outside this task.
The Colab user must return the actual stage exit codes before runtime acceptance is recorded.

Optional separate Colab inspection: `cargo tree -p loom-web --locked -e features` for the rustls-only
TLS graph. This runner does not claim that inspection, MSRV qualification, screenshots or browser
acceptance. Out-of-scope centralized notice/inventory changes belong to the supervisor.

Accepted implementation limits for handoff:

- Mail proof digests and rate windows are memory-only; restarting Host invalidates outstanding
  verification/reset links and clears those windows. No persistence is implied by this harness.
- An administrator changing a member's email does **not** automatically schedule verification
  mail. Self-service verification/resend is separate; this harness tests actual invite verification.

## Mail configuration and manual inbox

`MailError::{Unavailable, Failed}` expose fixed codes only. No addresses, credentials, links,
message bodies or provider errors should be logged. Configuration is environment-only:

- `LOOM_MAIL_FROM` plus `LOOM_MAIL_TRANSPORT=smtp|http|auto` (default auto). Explicit modes do
  not fall back; auto tries configured SMTP first, then HTTP on failure.
- SMTP: `LOOM_SMTP_HOST`, `LOOM_SMTP_PORT`, `LOOM_SMTP_SECURITY=starttls|ssl` (defaults 587/465),
  optional paired `LOOM_SMTP_USER`/`LOOM_SMTP_PASSWORD`. Verified TLS is mandatory.
- HTTP: complete Resend-compatible `LOOM_MAIL_API_URL`, `LOOM_MAIL_API_KEY`. HTTPS except
  loopback HTTP. No redirects; success requires a nonempty string `id`; attempts time out at 10s.
- `SSL_CERT_FILE` adds a public PEM CA to trust roots; it never disables verification. Auto can
  take two attempts; ambiguous SMTP acceptance followed by fallback can duplicate mail.

For a manual inbox after automated processes have stopped, select the exact retained run directory:

```sh
RUN=/absolute/Colab/checkout/scripts/acceptance/wave3/mail-sink/.runtime/run-XXXXXXXX
"$RUN/venv/bin/python" scripts/acceptance/wave3/mail-sink/sink.py \
  --cert "$RUN/sink.pem" --key "$RUN/sink.key"
```

The restarted inbox is empty; stopped Host memory-only links are no longer redeemable. Manual
screenshots need a separately running isolated Host and fresh mail. Use `SSL_CERT_FILE=$RUN/ca.pem`,
`LOOM_MAIL_FROM=sender@example.test`, SMTP localhost:1587 STARTTLS, or
`LOOM_MAIL_API_URL=http://127.0.0.1:8025/emails` with `LOOM_MAIL_API_KEY=disposable-test-key`.
The sink requires no SMTP authentication. `/emails` accepts HTTP mail normally; `/reject`,
`/redirect` and `/bad-id` are failure fixtures. `/slow` and SMTP subjects starting `slow:`
accept after 11 seconds to exercise client deadlines; SMTP subjects starting `reject:` reject.
Refresh `/` for the escaped inbox page; `/messages` returns the same inbox as JSON.
