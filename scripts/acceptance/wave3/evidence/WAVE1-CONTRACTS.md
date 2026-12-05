# Wave 1 A1 — evidence/Colab handoff

## Ledger and upstream reference map

| Requirement / reference | Acceptance implementation | Integration owner |
|---|---|---|
| Existing run-all R/W/M/C finally | run-all.mjs retains module finalization before cleanup; errors are attached as receipts | S1 |
| Existing G01 four SSE protocols | cases-g.mjs; colab-wave3.py G0 imports the same probe | S1 gateway |
| Mikka AgentMarkdown / AgentMermaid (apps/desktop/src/renderer/src/loom-native) | V01 charts/table/metric, V02 real SVG (fallback shell fails), V03 KaTeX, V04 image response + decoded image | A3 / V1 |
| ArtifactXlsxPreview / ArtifactPptxPreview | V05–V07 fresh DSH output, Chinese preview and mandatory download SHA comparison | A3 / V2 |
| RokBot Canvas target contract (not an imported upstream compiler) | V08 configured offline compiler, .canvas.tsx -> single HTML and actual interaction; V09 public share/revoke HTTP 404 | A3 / V3 |
| ConversationView .ln-run-failure | U21 reason / next action / collapsed diagnostics, then actual expansion | A3 / U2 |
| Product streaming redaction target contract | U20 configured product probe with actual input/output chunks and final flush; missing probe is unrun | A3 / U2 |

No external upstream implementation was copied. These are source/target contract references, not a claim that incoming product work is already merged.

`registry` contains 109 Linux functions, including V01–V09 and U20–U21. The external iOS ledger has 9 items, total 118. `U` selects U01–U04; `U2` selects U20–U21. iOS evidence must come from its own runner; no Linux placeholder passes.

## De-blinding

Before: generic suppressed-error summaries, dropped stderr, marker-triggered blanking/refusal, black login rectangles, and BASE_URL values treated as credentials.
After: structured message/stack/cause/status/exit receipts plus command logs; node restart requires separate stdoutPath/stderrPath and imports their contents/tails; exact known credential values are replaced without destroying JSON or media. Pattern scans are advisory (unsafe/unreadable files still fail). Credential text is transparent in screenshots but form geometry stays visible. Continuous R/W/M/C finalization remains in `finally`.

L04 needs `l.endpoint`, `l.ownerSessionEnv`, `l.l04Fixture:{workspaceRoot,missionId,relativePath?}`. The independent HTML goes through the real Host artifact/register/share API and real product CSP headers, not a self-authored CSP server. Existing `l.pageShare` remains supported.

## Minimal S1 inputs

- Colab/Linux only: `python scripts/acceptance/colab-wave3.py --sha <final SHA> --segments S,W,X,A,L,U,G,R,M,C,V,U2 --out <fresh external directory> --config <inputs.json> --age-minutes <machine age>`.
- `saveHook` is a required JSON argv array (or `--save-hook` JSON). It receives `OUT`, `STATUS_DIR`, `LEVEL`, `AGE_MINUTES`; persists after each segment and at 200m/215m. Verify Drive destination and recovery externally. 215m blocks new segments; current work can finish cleanup.
- `cli.{pi,codex,dsh,claude}:{command,argv}` with `{prompt}` placeholder and noninteractive real-response mode. G0 has a default 120s budget. Four CLIs and gateway credentials must already be installed/configured; no dependency installation by this entry.
- Existing host/ui/browser/runtime/session/workspace/mail fixtures remain required. `LOOM_CLAUDE_RUNTIME_ENABLED=1` is set by the Colab entry and accepted by R alongside `r.claudeRuntimeEnabled`.
- `rust.build` optional argv override; `--timings` enforced, mold/sccache autodetected, `rust.tests:true` selects nextest when installed (cargo test fallback). Set CARGO_TARGET_DIR to the restored cache before launch; saveHook persists cache/timing outputs. No cache backend is invented here.
- N1=W+X; N2=A+L-static+U includes a repeated W fixture bootstrap when L is selected. Fixed mail-port users serialize using the mail lock. All N work settles before model-sensitive T. R09 kills loom-node; C09 scans the whole machine. Use a dedicated isolation machine.
- `r.nodeRestart` must provide absolute `stdoutPath` and `stderrPath`; its external launch command must actually redirect loom-node streams there.

## Minimal A3/product inputs

- `v.{charts,mermaid,math}`: endpoint/sessionEnv/path/message/marker; chart metric selectors and optional expected text. Defaults use current DOM classes; new DOM names must be supplied explicitly.
- `v.image`: endpoint/sessionEnv/path/prompt/marker, optional timeoutMs. Must run against a fresh drawing conversation.
- `v.office.{xlsx,pptx,docx}`: endpoint/sessionEnv/path/fileName/marker/prompt/agentSelector/workspaceRoot/relativePath; fresh filename, selected DSH control, Chinese marker, accessible slide text for PPTX. Optional expected sha256 is additional to workspace-byte comparison.
- `v.canvas`: file/command/args (placeholders `{file}` and `{out}`)/outHtml/interaction:{selector,expect}; real offline compiler required. `v.share`: endpoint/sessionEnv/path/fileName/title. Revoked public URL must return **404**, not 410.
- `u2.redaction`: endpoint/sessionEnv/canaries/prompt/marker and `streamFixture.endpoint`. The probe must call the product redactor, accept POST `{canaries}`, return `{inputChunks:string[],outputChunks:string[],flushed:true}`, split every plain canary across chunks, exercise base64 forms and flush pending tail. Include sk-*, ghp_*, Bearer and JWT canaries. Do not replace this probe with a runner-local sanitizer.
- `u2.error`: endpoint/sessionEnv/path/prompt/agent? targeting a genuinely failing run.

## Verification boundary

Only syntax/import/ledger and repository skill-authoring checks are performed on Windows. No cargo, local services, real browser/model, Office compiler, Colab or iOS acceptance execution is claimed. Incoming DOM/API contracts and save-hook recovery require S1/A3 integration execution.
