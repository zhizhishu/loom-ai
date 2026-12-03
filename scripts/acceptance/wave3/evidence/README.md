# Wave3 S/W evidence runner

Run only on the isolated Linux/Colab acceptance machine, never the daily Windows Host or browser profile. No business code changes, fake response interception, substituted product HTML, or invented passes. OAuth GitHub/Google is a loopback **simulation**, enforcing real S256 PKCE; the packaged Host makes all authentication/business decisions.

## Sequential Colab commands

1. Provision the already-authorized Linux users `loom-a`, `loom-b1`, `loom-b2` and isolated directories outside this runner. Install Node >=22 (global WebSocket), Chromium, ffmpeg/ffprobe (H.264), `asciinema` **v2 with `rec --return`**, jq, unzip, sha256sum and runuser through the Colab environment workflow. Runner never installs tools, compiles, creates users or changes system permissions.
2. Check out the final candidate **cleanly** at `$REPO`. Provide final packaged `$HOST` and `$WEB_UI` and four server binaries plus Linux installer with independently supplied hashes. Output must be a fresh empty directory; keep LOOM artifacts under loom, for example `$REPO/../../_artifacts/acceptance-wave3-YYYYMMDD` (resolve the actual loom path first).
3. Run pure tests (no browser, server, network or external commands):

   ```sh
   cd "$REPO"
   node --test scripts/acceptance/wave3/evidence/run-all.test.mjs scripts/acceptance/wave3/evidence/cases-s.test.mjs scripts/acceptance/wave3/evidence/cases-w.test.mjs scripts/acceptance/wave3/evidence/cloud-fixture.test.mjs
   ```
4. Prepare a non-secret JSON inputs file under the authorized artifact directory. Never include credentials, environment dumps or command arguments containing secrets. Example schema (replace placeholders; incomplete inputs block):

   ```json
   {
     "assets": [
       {"kind":"binary","path":"/pkg/loom-host","sha256":"<64 hex>"},
       {"kind":"binary","path":"/pkg/loom-server","sha256":"<64 hex>"},
       {"kind":"binary","path":"/pkg/loom-core","sha256":"<64 hex>"},
       {"kind":"binary","path":"/pkg/loom-node","sha256":"<64 hex>"},
       {"kind":"linux-package","path":"/pkg/linux-installer","sha256":"<64 hex>"}
     ],
     "isolation":{"a":"loom-a","b1":"loom-b1","b2":"loom-b2","aData":"/home/loom-a/data","bWork":"/home/loom-b1/work"},
     "suites":[
       {"name":"cospan","command":"<approved test executable>","args":[],"cwd":"<checkout>","passCountPattern":"<regex with positive pass-count capture>"}
     ],
     "w09BeforeCommit":"<pre-fix commit>",
     "zipInspection":{"entry":"<business JSON entry in actual ZIP>","jqFilter":"<strict jq assertion on that schema>"},
     "auditTimePattern":"<regex capturing the rendered parseable timestamp>"
   }
   ```

   S05 requires **all seven** command entries: `cospan`, `detached`, `loom-web` (full suite), `r-new`, `cospan-node-1`, `cospan-node-2`, `cloud-member-lifecycle`. Commands run sequentially through asciinema v2; nonzero exits and absent/zero pass counts fail. These commands are supplied/reviewed, never guessed or silently replaced by a cheaper suite. Preserve any required packaged-asset environment in the isolated runner environment; no secret values in args or output.
5. Run once, after the final commit:

   ```sh
   node scripts/acceptance/wave3/evidence/run-all.mjs \
     --out "$OUT" --cases S,W --config "$INPUTS" \
     --expected-commit "$FINAL_COMMIT" --computer loom-a --colab-id "$COLAB_ID" \
     --host "$HOST" --ui "$WEB_UI" --browser "$CHROMIUM" \
     --pdf "$PDF_FIXTURE" --image "$PNG_FIXTURE" --large-file "$LARGE_FIXTURE" \
     --w09-before "$GENUINE_BEFORE_PNG"
   ```
6. Inspect the real exit code, `INDEX.html`, `manifest.json`, `receipts/*`, screenshots, continuous MP4/chapters and terminal casts/logs. A report is evidence for supervisor review, not approval. Any fail/unsupported/unrun result makes the runner nonzero. Never publish while cleanup or secret scan failed.

`--cases` accepts segments or exact IDs, e.g. `S,W`, `S03`, `W09`, `X01`. S01 always runs first. Single W IDs require earlier in-run business state; missing prerequisites are `unrun` (blocked), not pass. Selecting the entire W segment is the reproducible workflow. Other segments X/A/M/L/C/U/R/G have explicit named per-case not-implemented hooks; `unsupported` is not success. No alternate runner path is created.

## Evidence and API contracts

- `recordTerminal({out,caseId,command,args,cwd,...})` returns `{exitCode,castPath,logPath,evidenceStatus,...}`. Command success and recording validity are checked separately. Input events/raw recorder headers are never saved. Command output containing known markers or runtime sensitive values is refused.
- `createBrowser({out,executable,maskSelectors})`: `send/evaluate/wait/click/setFiles/key/navigate/waitForStable/on/close`; `on(method, listener)` returns unsubscribe for passive CDP observation; `screenshot({caseId,description,viewport}) -> absolute PNG`; `startRecording({name,caseId,fps,maxDurationMs})`, `setCaseLabel(caseId)`, `stopRecording() -> {videoPath,chaptersPath,...}`. Automatic owned profiles are removed by close. Before product navigation the runner sets CDP locale `zh-CN` and a new-document/current-document navigator language override, keeping Chinese selectors and token masks deterministic. Screenshot viewports: desktop 1440x900; mobile 390x844 DPR3.
- `generateManifest({out,commit,computer,results})`, results `{caseId,status,summary,files,simulated}`; valid statuses `pass/fail/unsupported/unrun`. Final scan covers all remaining artifacts; Git scan stores counts/status only, never matching lines. Manifest/index are generated after browser/Host teardown.
- S screenshots render **sanitized actual terminal command transcripts**, clearly headed TERMINAL TRANSCRIPT, not product UI. Actual logs are wrapped to 120 display columns and paginated at 38 lines in fixed-height desktop captures, with page numbers; full logs/casts remain linked. No tail is clipped from long S02/S05 transcripts. This technique is never used for W. S01 is first; lack of Chromium/recorder prevents that evidence, not a substitute screenshot. Canonical case IDs, including `A04b`/`A04c`, are preserved in receipts/index/manifest.
- `W_full-flow.mp4`: one recording of the same browser from W01 through W15, chapter per case, H.264 >=10fps, <=5min. B signup/list/negative request happens in that same page; an extra real A device keeps A's ticket live for the B 403 check. W14 uses a second admin page for disabling and saves `W14_supplement-admin-disabled-member_desktop.png` from that actual admin context after confirmation. The admin click is not itself visible in the continuous main-page recording; the supplementary screenshot provides its resulting UI state, without splicing/compositing. Mobile screenshots are separate captures, not a second recording. Never splice, accelerate or fabricate frames. Recorder overrun invalidates video.
- Upload progress is observed and recorded in video; screenshots are taken after completion/stability. Failed assertions request real-page failure screenshots; these may themselves fail if the page never stabilizes.

## Fixture and safety boundaries

Packaged Host/home/data/runtime/temp/download work lives in `<out>/repo`, removed before manifest; browser worker owns its temporary profile/frame directories under out and removes them before manifest. No daily data directories or external fixture service. Source reuse: `scripts/lib/cloud-member-lifecycle.test.mjs` provider paths, S256 exchange, Host env/start and permission-safe cleanup; `host-test-client.mjs` and `runtime-camp-files-root.mjs` are imported. External E appendix snapshots were read locally for viewport/evidence ideas only; no copied external code or new dependency requiring root notices.

Passwords/claim codes/invite tokens stay in memory. DOM masks are installed before any recording/navigation, including one-time invitation `<pre>`. No raw Host stderr, network request bodies, session tokens or OAuth cookies in receipts/logs. Passive `Network.requestWillBeSent` observation retains actual download source/ticket in memory; application fetch is never patched, and there is no fabricated network response. Final marker scan is not OCR: reviewer must also inspect redaction visually. Imported W09-before must already be sanitized and have actual pre-fix commit provenance; no generated failure/baseline edits. Only last eight Colab ID characters are recorded. Cleanup fails closed: leftover fixture root prevents manifest generation.

## Strict checks and present limitations

Every W01-W18 function attempts real operations/assertions against the supplied build; no hardcoded failure based on today's source. Business fixes in a subsequent packaged build are retested. Current checkout observations (not test verdicts):

- W02 server exposes no legacy-token form; actual HTTP 404 plus unchanged login page does **not** satisfy required visible page error. Runner records the 404 and unchanged page, then reports explicit `missing-product-ui-legacy-token-login` failure. If the control exists in a later build, runner expands its real details/form, submits the legacy token through UI and requires actual page error/no authenticated shell; it never manufactures an error from Node fetch.
- W06 Web client account/invite field names differ from strict Host request schemas. A failed registration blocks downstream member work; runner never rewrites requests to hide the defect.
- W09 native composer currently handles pasted files, not long-text conversion. Genuine supplied before image plus actual post-fix UI card are both required; absent before provenance blocks. Input uses actual DOM paste event, not a generated attachment file.
- W12 client discards returned business tables; real `camp.title` UI assertion remains required.
- W13 actual JSON-gzip/SQLite-gzip downloads get separately named **gzip diagnostic**, never ZIP pass. Strict ZIP listing/integrity, two roots, exact nine tables, room title, jq schema check and in-memory credential scan are required. ZIP entry/filter inputs describe the actual format; they do not relax exact nine-table/title checks. Unrecognized schema blocks.
- W14 uploads the supplied >=200MiB file through real UI; current 30MiB member upload limit may reject it. No direct filesystem insertion bypass. For accepted upload, requires observed nonzero partial browser file before admin disable, login redirect, partial removed without a completed file, actual old ticket 401, audit. Harness never aborts to manufacture interruption. Current Host stream has no revocation watch. Admin disable uses a second real browser: the continuous MP4 shows A's interruption/redirect, while a supplementary W14 screenshot shows the administrator's confirmed disabled-member state. It does not claim the admin click appears in the main recording; no compositor or synthetic replacement is used. No misleading green for missing assertions.
- W15 expands actual business-table disclosure elements before checking retained title and capturing the UI. W16 reads actual first/second browser paired IDs, revokes extra owner devices through real device API as explicit setup, verifies only those two active IDs remain, then uses the unique non-current active UI row; second-token 401 proves the exact second device was revoked. W17 explicitly re-enables disabled A as labelled setup **after W15** and checks real offline/reconnect plus unchanged messages. No hidden product recovery.
- W18 checks real UI categories and timestamp ordering; S/W alone does not produce self-export/share/password-recovery events. Default action names for new features may need alignment with merged business contracts; `auditActions` is a mapping for `claim/invite/disable/export/selfExport/share/passwordRecovery`; it may supply exact action identifiers, not omit required categories. No audit row seeding. There is no claimed passing global audit page.

No live acceptance, browser, service, build or network run is performed by pure tests. Runner/recorder integration and the exact UI selectors still need a Colab run. The supervisor must independently review all acceptance outcomes; this implementation does not claim W passes.

## Wave3 evidence segments: status, contracts and Colab runs

**This README does not claim that everything is implemented.** Actual status:

- **S/W**: implemented (unchanged baseline; 61 pure tests kept).
- **R (R01-R12)**: implemented. Real evidence requires the externally provisioned A/B
  topology; missing pieces are unrun, never fabricated.
- **C (C01-C12)**: implemented with honest exceptions. **C06 and C10 stay unrun in
  this delivery.** C06: the packaged Core runs the frozen-executable check inside
  dispatch between the spec write and the spawn (cospan.rs:1560-1604) with no externally
  reachable synchronous barrier, so the refusal cannot be evidenced - it is never
  simulated as a pass. C10: the Core exposes **no observable slot interface**; a
  disappearing receipt/spec file is NOT evidence of an OS-level slot release (deleting a
  log file is not resource release), so the "slot retained -> cleanup proof -> release"
  chain cannot be fully observed - C10 stays unrun rather than passing on file deletion.
  C07/C08 prove "the CLI really started" with a mock started-marker and bind their
  receipts to the run's launchId (never a global latest receipt). The R video is
  likewise NOT claimed complete here: it exists only when the full R01-R10 window runs
  and all chapters verify; otherwise the affected cases fail with an explicit
  R-RECORDING/C-RECORDING entry. **Overall this delivery is PARTIAL, not complete.**
- **M/L**: the worker was interrupted upstream mid-stream; the on-disk cases-m.mjs draft
  is untested and known false-pass - **do not use it**. M01-M12/L01-L13 are named stubs
  reporting `unfinished-ML-worker-interrupted` (unrun) until real modules land.
- **G/X/A/U**: owned by their own workers (modules present in this tree); their input
  contracts are documented below so the runs can be assembled without private chats.
- Simulated markers in the manifest: W and A (loopback OAuth / mail sink), X (same W
  fixture), C06-C08 (mock negatives, but C06 is unrun), U03 (A/W involvement). U02/U04
  depend on external services whose simulation status is unknown to the runner: they are
  conservatively `simulated: false` and flagged here for supervisor judgement.

### Sequential Colab runs (each with its OWN fresh output directory)

```sh
node --test scripts/acceptance/wave3/evidence/*.test.mjs   # pure tests, no browser/network/server

node scripts/acceptance/wave3/evidence/run-all.mjs --out "$OUT_SWR" --cases S,G,R \
  --config "$INPUTS_SWR" --expected-commit "$FINAL_COMMIT" --host "$HOST" --ui "$WEB_UI" --browser "$CHROMIUM"
node scripts/acceptance/wave3/evidence/run-all.mjs --out "$OUT_GC" --cases G,C \
  --config "$INPUTS_GC" --expected-commit "$FINAL_COMMIT" --host "$HOST" --ui "$WEB_UI" --browser "$CHROMIUM"
node scripts/acceptance/wave3/evidence/run-all.mjs --out "$OUT_SWX" --cases S,W,X \
  --config "$INPUTS_SWX" --expected-commit "$FINAL_COMMIT" --host "$HOST" --ui "$WEB_UI" --browser "$CHROMIUM"
node scripts/acceptance/wave3/evidence/run-all.mjs --out "$OUT_SAU" --cases S,A,U \
  --config "$INPUTS_SAU" --expected-commit "$FINAL_COMMIT" --host "$HOST" --ui "$WEB_UI" --browser "$CHROMIUM"
```

- **X must run after W** (same run or after a completed W run): X reads the W-run
  business state (registered member A, rooms, downloads); run cold, it is unrun.
- **G runs first** in the R and C runs: G01 probes the four gateway protocols; on any
  failure it sets `c.gatewayFailed = true` and every real-model case (R03-R07, C02-C05,
  C09, C11) reports unrun. Distinct `--out` directories are mandatory (the runner
  refuses a non-fresh evidence directory).
- Config files merge per run, e.g. `jq -s 'add' inputs-common.json inputs-g.json inputs-r.json > inputs-swr.json`.

### Config prerequisite map: seven input files

1. `inputs-common.json` — `expectedCommit`, `host`, `ui`, `browser`, `externalFixture` (non-sensitive facts only)
2. `inputs-g.json` — `gateway: {timeoutMs}`; `OCT_API_KEY` lives in the runner environment only
3. `inputs-r.json` — `r: {endpoint | externalFixture.origin, fixturePath, b1User, b2User, aUser, bWork, claudeRuntimeEnabled, nodeRestart: {command, args}, adminTokenEnv, ownerSessionEnv, runTimeoutSeconds}`
4. `inputs-c.json` — `c: {hostBinary, uiDirectory, cospanDispatch: "1", cospanTransport, cospanNode, cospanEntry, cospanToolDirs, codexCli?, dshCli?, envPassthrough?, piReferenceCommit, managedResultSuite: {command, args, cwd, passCountPattern, testName}}`
5. `inputs-x.json` — `export: {zipInspection: {entry, jqFilter}, requestMatch?: {method, pathIncludes}}`
6. `inputs-a.json` — `auth: {mailSink: {origin, smtpPort?, security?, sslCertFile?}, resetTtl: {env, value}}` with `resetTtl.value` in milliseconds 1000..120000 (A07 expiry hook)
7. `inputs-u.json` — `copy: {pages: [{name, path, expect, expectEn, role?}] (all seven page names REQUIRE expectEn), bilingualTest: {command, args, cwd?, passCountPattern, testName}}`, plus `u02BeforeCommit` (full 40/64-hex hash of the pre-change build) and the CLI flag `--u02-before-dir` (config key `u02BeforeDir` also accepted)

Secrets (passwords, session tokens, gateway keys, claim codes) live ONLY in environment
variables named by these configs; `c.sessionFromEnv`-style reads push them into
`c.secrets` in memory and they are never persisted, printed or passed as arguments.

### Actual delivery status (this delivery is PARTIAL)

- **S/W**: implemented (unchanged baseline; the original 61 pure tests kept).
- **R (R01-R12)**: implemented. Real evidence needs the externally provisioned A/B
  topology; missing pieces are unrun, never fabricated.
- **C**: implemented with permanent honest exceptions in this delivery. **C06 stays
  unrun**: the packaged Core runs the frozen-executable check inside dispatch between
  the spec write and the spawn (cospan.rs:1560-1604) with no externally reachable
  synchronous barrier, so the refusal cannot be evidenced - it is never simulated as a
  pass. **C10 stays unrun**: the Core exposes no observable slot interface; a
  disappearing receipt/spec file is NOT evidence of an OS-level slot release (deleting
  a log file is not resource release), so "slot retained -> cleanup proof -> release"
  cannot be fully observed. The R video is NOT claimed collected here: it exists only
  when the full R01-R10 window runs on the Colab topology and all chapters verify;
  otherwise the affected cases fail with an explicit R-RECORDING/C-RECORDING entry and
  a `recording-failure` receipt.
- **M/L**: the worker was interrupted upstream mid-stream; the on-disk cases-m.mjs
  draft is untested and known false-pass - **do not use it** (it also ships no tests).
  M01-M12/L01-L13 are named stubs reporting `unfinished-ML-worker-interrupted` (unrun).
- **G/X/A/U**: owned by their workers (modules present here); contracts above so runs
  can be assembled without private chats. Worker-side fixes land in their files.
- Simulated markers: W and A (loopback OAuth / mail sink), X (same W fixture), C07/C08
  (mock negatives; C06 is unrun), U03 (A/W involvement). U02/U04 depend on external
  services whose simulation status is unknown to the runner: conservatively
  `simulated: false` and flagged here for supervisor judgement.
- Terminal evidence uses comm-only ps sampling (never argv), parsed per line with the
  real owner column for loom-b1/loom-b2 views; the five-sample orphan watches decide on
  the LAST sample (an in-flight kill may still show the CLI early).
- Runner wiring: `c.cleanups` LIFO before browsers close (module roots `repo-*` removed
  before manifest; leftovers refuse publication), `c.addFile`, `c.sessionFromEnv`,
  `c.newBrowser(name, extraOptions)` (share/reset-link masks on every segment),
  dedicated transcript-render browser (business and recorded pages are never navigated
  away), S01 gates every later segment's captures, and a recording that never reaches
  its own finish produces an `R-RECORDING`/`C-RECORDING` failure plus a
  `recording-failure` receipt.
