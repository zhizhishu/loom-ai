# Wave 3 R: remote-runtime interfaces and staged integration

Status: implementation in progress; this document is not evidence of working remote Pi/DSH execution.
All changes belong to the designated `w3-r` worktree. Local Windows builds and service launches are prohibited; Rust checks run on the supervisor's Colab checkout.

## Design constraints

- Reuse `RuntimeProcess`, `RemoteRuntimeLaunch`, ProcessPipe, native Pi RPC/DSH ACP, Workspace RPC and `ActionSafetyService`.
- No new service, transport protocol, scheduler database, generic plugin loader or OS-level sandbox.
- A remote failure must never silently execute on Core (A).
- Node (B) owns native paths, prepared workspaces, runtime credentials and private runtime materialization. A must not stat/read a B session path as a local path.
- Claude remains explicitly enabled on B; expanding adapter recognition must not enable it automatically.
- A process exit is not proof of process-tree cleanup. Unknown input delivery is not permission to resend a business prompt.

## Ownership

| Owner | Exclusive area |
| --- | --- |
| Worker A | Core remote admission/frozen source/bundle; protocol run bundle; Node bundle/admission/catalog/MCP mapping; required Windows entrypoint support; third-party notices |
| Worker B | Pi Host, ACP/DSH Host and their narrowly required runtime helpers; authorized root application remote integration; four-runtime E2E scripts |
| Worker C | Managed tool exposure/guard, Action/Workspace RPC permission integration, Single Chat, Node workspace execution and matching tests |
| Lead | This interface document; cross-owner decisions and staged report |

`pi.rs` belongs to B. During the Pi activation increment, `pi/managed-host.ts` is transferred exclusively from C to B for existing native-status receipts; C must not edit it concurrently. Subsequent tool-exposure changes are handed back explicitly. No worker edits cospan dispatch statements.

The supervisor subsequently lifted the C-line ordering gate (C has not started): B may now edit only the necessary remote portions of `application.rs`, originally Pi dispatch 18396–18426, ACP dispatch 18480–18493, `launch_pi_agent_run` 18928–19033 and `launch_acp_agent_run` 20687–20795. Final reports must cite actual changed lines. Existing cospan statements remain out of scope.

## R1 -> R3: initial checkpoint contract (superseded for MCP by checkpoint r2 below)

This contract is deliberately usable for pure bundle tests before production launch gates open.

- Canonical names: `pi`, `deepseek-harness`; no new aliases.
- Reuse the existing `RunBundleV1` envelope, digest algorithm, deterministic ordering, path and size limits. No new envelope version.
- Supported artifacts in this increment:
  - `BootstrapPrompt`, label `bootstrap`, path `bootstrap.txt` (required).
  - `SkillFile`, label `<skill>/<relative>`, path `skills/<skill>/<relative>`.
- Bootstrap, rules and selected skills use the existing builder and selection consistency checks.
- Pi/DSH MCP and runtime settings are rejected, not silently discarded, until their native materialization contract is implemented. Nonempty MCP/hooks requests must fail explicitly.
- In phase one the frozen-source and remote admission gates remain closed. Node `admit_internal` must explicitly refuse Pi/DSH before filesystem work, on both legacy and ProcessPipe paths; widening shared canonical recognition must not fall through to Codex materialization.
- Old Codex/Claude behavior remains unchanged.

Producer: `build_remote_run_bundle`. Consumer: protocol `canonical_adapter_kind`/`validate`; Node launch is a later increment.

### Full-goal integration still required

Before opening launch admission, freeze the native Pi MCP/DSH ACP structures, permission/persona settings, model selection and B-local credential mapping. Node must use the existing controlled extension sources, not arbitrary caller-supplied code. Windows `.cmd` must resolve a verified interpreter and package entrypoint with installation identity binding, not execute arbitrary batch text.

## R3 -> R2: approved transport boundary

- Hosts use the existing `RuntimeProcess` IO/lifecycle abstraction. Phase one migrates Pi's local Host to that abstraction without changing local behavior or claiming remote activation works.
- The existing `RemoteRuntimeLaunch::spawn(arguments, environment)` and ProcessPipe framing are unchanged.
- Remote Hosts need not be warm-reused across different Runs. Same-Run reconnect and exact native session resume remain requirements.
- Session storage must outlive ephemeral process materials and remain scoped to member/conversation/workspace.
- Prefer immutable per-Run materialization on B and existing native status/RPC readback. Do not introduce a `/loom-host` JSON control channel and control nonce merely to imitate remote filesystem writes.
- Pi binding/grant/Purge/session checks and DSH readiness/hooks/bootstrap observations still require a concrete B-side integration. Native facts must come from the controlled runtime extension, not model prose.
- A proposed DSH `config.stream`/ACP `_meta` bridge is not yet frozen or implemented. Review its actual native seam before use; do not add a second ACP method family.

## R4: permission and execution contract

User decisions: includes Single Chat's Pi primary assistant; directory permission constrains **cwd only**, not every file a command may access; poll/cancel check ownership without asking again.

1. Keep `git.status` compatible. New command input uses the existing workspace Run operation with `toolId: "shell.command"`, one command-text argument, optional relative cwd and bounded timeout. The model cannot supply executable, environment or authorization fields.
2. Node chooses a trusted native shell and uses the existing process boundary; no fallback execution on A.
3. Reuse Action records and approval resolution. The canonical action binds the full request, owner Node and workspace policy revision. Stable request/action identities make retries conflict on changed input rather than launch twice.
4. Extend existing owner permissions with `workspace_run: ask|deny`; missing means ask. Do not inherit unconditional allow from legacy Bot-full permission.
5. User approval offers once-only execution or a fixed 15-minute grant for the approved cwd subtree. Store the approved scope/expiry using existing approval data, not a new grant service/table. The model cannot select the TTL or grant itself.
6. Reuse of a scoped grant must match approving user, assistant, workspace, owner and policy revision and still satisfy cwd/expiry; deny wins.
7. Before approval return the stable request ID and awaiting-approval state. Do not dispatch to B. Poll the same request using a new CLI call identity; approval resumes the saved canonical request and concurrent polls may claim it only once.
8. Carry optional execution authorization in the existing `WorkspaceDispatch`: action ID/digest, approved cwd prefix and expiry. Bind it to dispatch integrity. This is an extension of Workspace RPC, not a new transport.
9. B validates authorization for shell execution, prepared workspace/owner/revision, canonical cwd containment and expiry immediately before new launch.
10. Expiry forbids new launch; it does not kill a process already running. Polling/retrying cannot extend the original deadline.
11. Pending cancel closes the action/approval; a late approval cannot launch it. Running cancel uses existing Node cancellation and waits for real stop evidence. Unknown outcomes remain unknown, never automatically relaunched.
12. Single Chat still requires real member/Run/workspace authority and a selected ready B workspace. Exposing the tool must not bypass those checks.

Phase one adds only permission/action/dispatch data validation and tests. It must not expose or enable shell execution until the approval and Node consumers are wired together.

## Ordered verification

Early Colab checkpoint, from the synchronized worktree root:

```sh
cargo test -p loom-protocol --lib
cargo test -p loom-core --lib
cargo test -p loom-core --lib --features extended-tests pi::host::tests
cargo test -p loom-core --bin loom-core
cargo test -p loom-node --lib
cargo check -p loom-core -p loom-node -p loom-protocol --all-targets
node --test --test-force-exit --test-timeout=120000 scripts/loom-v2-workflow-tool.test.mjs
```

Supervisor-reported r1 results (not locally executed): protocol lib 51 passed/RC0; Pi Host extended tests 19 passed/RC0; core bin RC0; workflow Node tests 24 passed/0 failed. Core lib reported 897 passed/1 known environment failure (`lease_rotates_fences_and_replays_exact_request`, Colab overlay mount check); supervisor is rerunning that case with TMPDIR=/dev/shm. Node lib and all-targets check reported E0432 for ADAPTER_PI/ADAPTER_DEEPSEEK_HARNESS, although constants were present in the reported source. The latest cumulative r1b is running; its outcome is not yet known. Implementation continues as explicitly authorized.

E0432 local source inspection: constants are unconditional public items at protocol run_bundle.rs:132-133; lib.rs:7 exposes the module unconditionally; core and node Cargo manifests both use ../loom-protocol; workspace includes that directory; lockfile has one path-sourced loom-protocol; no crate/module alias or local .cargo override was found. No source fix is justified by these observations alone. If r1b reproduces it, obtain cargo metadata and verbose rustc --extern/source invocation from that exact Colab checkout before attributing it to a stale artifact. Do not replace constants with duplicated literals as a workaround.

Rust commands above have not been run locally. The lightweight Node command was run on Windows at the first checkpoint: 25 tests, 24 passed, 0 failed, 1 skipped (explicit installed Pi SDK module path required). `git diff --check` produced no diagnostics. Different-model static review found one implicit Node-admission regression; the explicit Node gate and legacy/ProcessPipe regression tests address it in code. Rust compilation and those regressions remain unexecuted pending Colab results. Linux checks do not validate Windows `.cmd` behavior.

The native write/read/reply E2E script now exists: `scripts/acceptance/wave3/r-four-runtimes.mjs`, with `r-four-runtimes.test.mjs`. It uses the supervisor's pre-provisioned isolated A/B topology, actual remote-target/thread/workspace APIs, and an environment-only `LOOM_ACCEPTANCE_ADMIN_TOKEN`. Default selection requires all four runtimes; `--runtimes codex,claude` is only a clearly scoped subset. It checks exact `deepseek-v4.1-flash` identity, exact marker reply and exact B file bytes. It refuses B workspace paths visible on A. It does not start services or simulate B. Cancellation, reconnect and native resume remain explicitly `notRun`; R4 approval E2E also remains outstanding.

Example (run on A, paths inside checkout and evidence parent already present):

```sh
node scripts/acceptance/wave3/r-four-runtimes.mjs --endpoint http://A:PORT --fixture scripts/acceptance/wave3/fixture.json --evidence _artifacts/wave3-r/evidence.json
```

The operator supplies the fixture described in the script header; no credential belongs in it. A missing runtime is failure, not a skipped success.

## Checkpoint r2 additions and remaining work

- Native MCP: Pi reuses `managed_mcp_document` and exact pretty-JSON/newline serialization; DSH reuses `external_acp_server` arrays. Pure bundle/source capture supports only credential-free declarations. Nonempty env/header, references, explicit cwd, path-shaped commands and unsupported hooks/settings are refused. Node launch admission remains closed.
- Credential sequencing decision: do not equate injection of a referenced environment variable with native interpolation. Pi/DSH consumers accept literal values. B-owned settings/bindings must land first, then Pi resolves a private B MCP document/digest and DSH consumes secrets in B-native MCP preparation. Never send resolved secrets back to A. Full credential support is deferred, not removed from the goal.
- ACP Host now uses existing `RuntimeProcess` IO/lifecycle while retaining local `spawn_owned` and failed-start cleanup. No remote activation is claimed.
- R4 now has workspace-owned preparation, pending approval polling/cancellation and fixed deadlines using existing Action records. A retry checks canonical input and Run/epoch before the command gateway can replay. Late expired approval remains expired. Approved requests still report `awaitingExecution`: exactly-once dispatch, scoped-grant reuse, Node shell execution, result settlement, Single Chat and public tool exposure are not yet connected.
- Root `application.rs` remains unchanged despite the lifted gate; cospan is untouched.
- Local script checks: 6/6 E2E-contract tests pass; managed workflow tests 24 pass, 0 fail, 1 SDK-path skip. These are not live A/B execution evidence.

Additional Colab checks beyond r1 (or use cumulative full suites):

```sh
cargo test -p loom-core --lib --features extended-tests acp::
cargo test -p loom-core --lib workspace_approval_defaults_to_ask_denies_full_bypass_and_checks_ownership
cargo test -p loom-core --lib remote_run_bundle
cargo test -p loom-protocol --lib run_bundle
cargo test -p loom-node --lib mcp_environment
node --test scripts/acceptance/wave3/r-four-runtimes.test.mjs
```

Next implementation dependencies remain B settings/binding/persona/session materialization, native readiness/observation readback and dynamic claim-grant refresh, Windows interpreter/script identity, production target/launch wiring, and the rest of R4/E2E. Nothing in r2 is a four-runtime completion claim.

## Subsequent implementation checkpoint (after r2 lane started)

The supervisor is running the earlier complete diff in the R lane (14 checks). No result for the additions below is claimed. The reported ACP non-Send compiler failure was corrected by synchronously extracting the local ManagedProcess reference or owned remote cleanup future before constructing the async future; no Sync/unsafe/shared-IO workaround was added.

Implemented, statically reviewed increments:

- Windows Pi/DSH official npm/pnpm shims resolve to Node plus a fixed package script without batch execution. Composite identities cover interpreter/script/package/shim; spawn retains member locks. Real pnpm store-layout and live-child lock fixtures were added. Linux and Windows execution remain unverified locally.
- Pi remote settings/materialization and Core activation use existing ProcessPipe and native status. Exact first-line session headers, JS-safe counters and private persistent session containment are checked. New builtin authority is revoked on preparation failure; same-model resume avoids resetting thinking.
- DSH typed settings, Node private patch/materializer and Core remote ACP path exist. The patch disables the original ACP entry without destroying its configuration, then inserts one controlled `remote-acp.mjs`. The wrapper uses official config.stream, preserved disabled-entry context interpolation and official schema validation; no new ACP methods. Installed SDK/Loader compatibility still needs a real runner. Nonempty MCP/hooks are explicitly refused in this increment.
- R4 backend now journals authorized shell execution, validates it before Node spawn, and settles Action in the durable receipt transaction independently of polling. Expired/denied pending actions close durably and unblock the Run only when other blockers permit.
- Scoped grants reuse the exact saved original approval, not whichever overlapping grant is newest. Managed tool operations are now 17; run/poll/cancel are exposed, pre-aborted execution cannot spawn, paged output is retained within a bound with explicit recovery cursor on overflow.
- Single Chat keeps policy v2. Additional workspace commands require the frozen Pi workflow mode of the builtin primary assistant, real membership/Run/epoch and remote workspace/request authority. Existing startup workflow injection is reused; arbitrary Pi file-access modes are not silently upgraded.

Current root `application.rs` change ranges (read from actual zero-context diff): Pi 18945–19129; ACP 20737–21068. ACP changes wrap the existing local compatibility path with a remote branch; local cospan selection/relay implementation was not rewritten. Helper call sites inside the same ACP launch function gained the optional remote argument.

Local checks at this checkpoint: workflow 26 pass/0 fail/1 SDK-path skip; DSH wrapper 6 pass/0 fail; E2E-contract 6 pass/0 fail. Wrapper tests include a fake official apply/config seam, not installed Loader integration. Rust/Windows/live A/B were not run locally.

New runner commands (in addition to prior cumulative checks):

```sh
cargo check -p loom-node -p loom-process-boundary -p loom-runtime-entrypoint --all-targets
cargo test -p loom-protocol --lib dsh_settings_attach
cargo test -p loom-node --lib dsh_materializer
cargo test -p loom-node --lib dsh_modules_resolve
cargo test -p loom-core --lib single_chat
cargo test -p loom-core --lib workspace_rpc
cargo test -p loom-core --lib action::tests
node --test crates/loom-core/src/dsh/remote-acp.test.mjs
```

Separate isolated Windows runner (not local Win11):

```sh
cargo test -p loom-runtime-entrypoint --lib pnpm_global_pi_dsh_shims_resolve_store_package_entrypoints
cargo test -p loom-process-boundary --lib node_script_identity_binds_all_members_and_refuses_script_mutation_before_spawn
cargo test -p loom-node --lib node_script_catalog_generation
```

Still incomplete: Core Pi/DSH selection/freeze admission is deliberately closed; B credential-bearing MCP/provider mapping, Pi Purge, dynamic claim/grant refresh and guarded remote workflow support remain partial/refused. Full four-runtime end-to-end cancellation/reconnect/resume and R4 user approval evidence are outstanding. Do not read the existence of the new native paths as completed four-runtime enablement.

## Local reference provenance (design reading; no upstream code copied here)

- Mikka `packages/daemon/src/main.ts:1637-1724`: deduplication and post-claim identity checks.
- Mikka `runs/supervisor.ts:7-27`, `device-gateway.ts:1-59`, `outbox.ts:1-15`: cancellation, connection lifecycle and ordered replay; reuse the existing LOOM equivalents.
- PiBot `host-core/runtime.js:800-918`, `bot-prompt.js:29-48`: Host-owned runtime/persona and local execution semantics.
- Pi-agent `packages/coding-agent/src/modes/rpc/rpc-mode.ts:1-12`: existing native JSONL correlation/events.

Actual upstream copying in later increments requires the original copyright and MIT text plus a precise entry in `THIRD_PARTY_NOTICES.md`.
