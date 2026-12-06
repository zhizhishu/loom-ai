# Wave3 S/W evidence runner

Run only on the isolated Linux/Colab acceptance machine, never the daily Windows Host or browser profile. No business code changes, fake response interception, substituted product HTML, or invented passes. OAuth GitHub/Google is a loopback **simulation**, enforcing real S256 PKCE; the packaged Host makes all authentication/business decisions.

## Sequential Colab commands

1. Provision the already-authorized Linux users `loom-a`, `loom-b1`, `loom-b2` and isolated directories outside this runner. Install Node >=22 (global WebSocket), Chromium, ffmpeg/ffprobe (H.264), `asciinema` **2.4.0 / asciicast v2**, jq, unzip, sha256sum and runuser through the Colab environment workflow. Runner never installs tools, compiles, creates users or changes system permissions.
2. Check out the final candidate **cleanly** at `$REPO`. Provide final packaged `$HOST` and `$WEB_UI` and four server binaries plus Linux installer with independently supplied hashes. Output must be a fresh empty directory; keep LOOM artifacts under loom, for example `$REPO/../../_artifacts/acceptance-wave3-YYYYMMDD` (resolve the actual loom path first).
3. Run pure tests (no browser, server, network or external commands):

   ```sh
   cd "$REPO"
   node --test scripts/acceptance/wave3/evidence/*.test.mjs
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
6. Inspect the real exit code, `INDEX.html`, `manifest.json`, `receipts/*`, screenshots, continuous MP4/chapters and terminal casts/logs. A report is evidence for supervisor review, not approval. Any fail/unsupported/unrun result makes the runner nonzero. Cleanup failures remain failures. Secret-pattern scans are advisory for local evidence and never delete recordings or reject a receipt merely for containing a marker; review exact-value redaction before publication.

`--cases` accepts segments or exact IDs, e.g. `S,W`, `S03`, `W09`, `X01`. S01 always runs first. Single W IDs require earlier in-run business state; missing prerequisites are `unrun` (blocked), not pass. Selecting the entire W segment is the reproducible workflow. X/A/M/L/C/U/R/G have named implementations with explicit prerequisite gates; `unrun`/`unsupported` is not success. No alternate runner path is created.

## Evidence and API contracts

- `recordTerminal({out,caseId,command,args,cwd,...})` returns `{exitCode,castPath,logPath,evidenceStatus,...}`. It runs standard `asciinema rec --quiet --command <cmd> --env '' -`, **never `--return`** (asciinema 2.4.0 rejects it). A `/bin/sh` wrapper writes the real child exit status to an exclusive random `0600` file under `os.tmpdir()`; the file is read and immediately removed in `finally`, never added to evidence. Missing/empty/invalid/non-integer/out-of-range status or recorder error fails closed as `command-completion-unproven` with `exitCode:null`. Neither command nor arguments are echoed. Command success and recording validity are checked separately. Input events/raw recorder headers are never saved. Actual command output, recorder stderr, errors and exit status are retained; only exact known credential values are replaced. Marker strings alone never discard evidence.
- `createBrowser({out,executable,maskSelectors})`: `send/evaluate/wait/click/setFiles/key/navigate/waitForStable/on/close`; `on(method, listener)` returns unsubscribe for passive CDP observation; `screenshot({caseId,description,viewport}) -> absolute PNG`; `startRecording({name,caseId,fps,maxDurationMs})`, `setCaseLabel(caseId)`, `stopRecording() -> {videoPath,chaptersPath,...}`. Automatic owned profiles are removed by close. Before product navigation the runner sets CDP locale `zh-CN` and a new-document/current-document navigator language override, keeping Chinese selectors and token masks deterministic. Screenshot viewports: desktop 1440x900; mobile 390x844 DPR3.
- `generateManifest({out,commit,computer,results})`, results `{caseId,status,summary,files,simulated}`; valid statuses `pass/fail/unsupported/unrun`. Final scan covers all remaining artifacts; Git scan stores counts/status only, never matching lines. Manifest/index are generated after browser/Host teardown.
- S screenshots render **sanitized actual terminal command transcripts**, clearly headed TERMINAL TRANSCRIPT, not product UI. Actual logs are wrapped to 120 display columns and paginated at 38 lines in fixed-height desktop captures, with page numbers; full logs/casts remain linked. No tail is clipped from long S02/S05 transcripts. This technique is never used for W. S01 is first; lack of Chromium/recorder prevents that evidence, not a substitute screenshot. Canonical case IDs, including `A04b`/`A04c`, are preserved in receipts/index/manifest.
- `W_full-flow.mp4`: one recording of the same browser from W01 through W15, chapter per case, H.264 >=10fps, <=5min. B signup/list/negative request happens in that same page; an extra real A device keeps A's ticket live for the B 403 check. W14 uses a second admin page for disabling and saves `W14_supplement-admin-disabled-member_desktop.png` from that actual admin context after confirmation. The admin click is not itself visible in the continuous main-page recording; the supplementary screenshot provides its resulting UI state, without splicing/compositing. Mobile screenshots are separate captures, not a second recording. Never splice, accelerate or fabricate frames. Recorder overrun invalidates video.
- Upload progress is observed and recorded in video; screenshots are taken after completion/stability. Failed assertions request real-page failure screenshots; these may themselves fail if the page never stabilizes.

## Fixture and safety boundaries

Packaged Host/home/data/runtime/temp/download work lives in `<out>/repo`, removed before manifest; browser worker owns its temporary profile/frame directories under out and removes them before manifest. No daily data directories or external fixture service. Source reuse: `scripts/lib/cloud-member-lifecycle.test.mjs` provider paths, S256 exchange, Host env/start and permission-safe cleanup; `host-test-client.mjs` and `runtime-camp-files-root.mjs` are imported. External E appendix snapshots were read locally for viewport/evidence ideas only; no copied external code or new dependency requiring root notices.

Passwords/claim codes/invite tokens stay in memory. DOM masks are installed before any recording/navigation, including one-time invitation `<pre>`. Host stdout/stderr and failure diagnostics are retained in local evidence; exact credential values are replaced without swallowing messages or breaking JSON. BASE_URL settings are not credentials. Login fields are no longer covered by black screenshot rectangles. Passive `Network.requestWillBeSent` observation retains actual download source/ticket in memory; application fetch is never patched, and there is no fabricated network response. Final marker scan is not OCR: reviewer must also inspect redaction visually. Imported W09-before must already be sanitized and have actual pre-fix commit provenance; no generated failure/baseline edits. Only last eight Colab ID characters are recorded. Cleanup fails closed: leftover fixture root prevents manifest generation.

## Strict checks and present limitations

Every W01-W18 function attempts real operations/assertions against the supplied build; no hardcoded failure based on today's source. Business fixes in a subsequent packaged build are retested. Current checkout observations (not test verdicts):

- W02 server exposes no legacy-token form; actual HTTP 404 plus unchanged login page does **not** satisfy required visible page error. Runner records the 404 and unchanged page, then reports explicit `missing-product-ui-legacy-token-login` failure. If the control exists in a later build, runner expands its real details/form, submits the legacy token through UI and requires actual page error/no authenticated shell; it never manufactures an error from Node fetch.
- W06 Web client account/invite field names differ from strict Host request schemas. A failed registration blocks downstream member work; runner never rewrites requests to hide the defect.
- W09 native composer currently handles pasted files, not long-text conversion. Genuine supplied before image plus actual post-fix UI card are both required; absent before provenance blocks. Input uses actual DOM paste event, not a generated attachment file.
- W12 client discards returned business tables; real `camp.title` UI assertion remains required.
- W13/X02 accept production `.export.json.gz` (gzip JSON), or ZIP when supplied. Gzip uses real `gzip -t`, `gunzip -c | jq -e` terminal evidence and a strict built-in jq schema assertion. ZIP uses `unzip -l/-t/-Z1/-p` and supplied `zipInspection`. Both still require exactly `camp-files` + `attachments` file roots, exactly nine business tables, the actual `camp.title`, and zero credential matches; gzip inline base64 file content is decoded and scanned too. SQLite-gzip is not a JSON business bundle and is rejected. X02 verifies cloud ownership via production envelope `userId` and any row `userId/user_id` (assistant `member_id` is not a cloud user id).
- W14 uploads the supplied >=200MiB file through real UI; current 30MiB member upload limit may reject it. No direct filesystem insertion bypass. For accepted upload, requires observed nonzero partial browser file before admin disable, login redirect, partial removed without a completed file, actual old ticket 401, audit. Harness never aborts to manufacture interruption. Current Host stream has no revocation watch. Admin disable uses a second real browser: the continuous MP4 shows A's interruption/redirect, while a supplementary W14 screenshot shows the administrator's confirmed disabled-member state. It does not claim the admin click appears in the main recording; no compositor or synthetic replacement is used. No misleading green for missing assertions.
- W15 expands actual business-table disclosure elements before checking retained title and capturing the UI. W16 reads actual first/second browser paired IDs, revokes extra owner devices through real device API as explicit setup, verifies only those two active IDs remain, then uses the unique non-current active UI row; second-token 401 proves the exact second device was revoked. W17 explicitly re-enables disabled A as labelled setup **after W15** and checks real offline/reconnect plus unchanged messages. No hidden product recovery.
- W18 checks real UI categories and timestamp ordering; S/W alone does not produce self-export/share/password-recovery events. Default action names for new features may need alignment with merged business contracts; `auditActions` is a mapping for `claim/invite/disable/export/selfExport/share/passwordRecovery`; it may supply exact action identifiers, not omit required categories. No audit row seeding. There is no claimed passing global audit page.

No live acceptance, browser, service, build or network run is performed by pure tests. Runner/recorder integration and the exact UI selectors still need a Colab run. The supervisor must independently review all acceptance outcomes; this implementation does not claim W passes.

## Wave3 evidence segments: status, contracts and Colab runs

**This README does not claim that everything is implemented.** Actual status:

- **S/W**: implemented (unchanged baseline; 61 pure tests kept).
- **R (R01-R12)**: implemented. Real evidence requires the externally provisioned A/B
  topology; missing pieces are unrun, never fabricated.
- **C (C01-C12)**: C01 uses direct Node argv; spec capture awaits baseline and stops/settles on failure; four-way binding fields are mandatory. C06 changes a discovered mock executable before dispatch and requires the exact `frozen executable has changed` refusal with no started marker; the catalog identity is **not** claimed as managed-spec freeze proof. A build that starts the tampered CLI cannot pass this case. C10 records the approved exact Rust slot-retention test with a positive pass count, rather than inferring slot release from file deletion. C06-C08 are simulated mock negatives. Real C/R recordings are collected only on Colab; incomplete recordings fail explicitly.
- **M/L**: named M01-M12/L01-L13 modules replace the interrupted-worker stubs. Real services, legacy fixtures, owner sessions and gateway prerequisites are mandatory; missing inputs remain unrun, never pass. See the input contracts below.
- **G/X/A/U**: owned by their own workers (modules present in this tree); their input
  contracts are documented below so the runs can be assembled without private chats.
- Simulated markers in the manifest: W/A/M (loopback OAuth / mail sink), X and fixture-backed L01-L03/L07-L09/L11-L13 (W or own loopback OAuth fixture), C06-C08 (mock negatives), U03 (A/W involvement). M model replies still must be real. U02/U04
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
4. `inputs-c.json` — `c: {hostBinary, uiDirectory, cospanDispatch: "1", cospanTransport, cospanNode, cospanEntry, cospanToolDirs, codexCli?, dshCli?, envPassthrough?, piReferenceCommit, managedResultSuite: {command, args, cwd, passCountPattern, testName}, slotSuite: {command, args, cwd?}}`. C10's exact required test is `cospan_adapter::tests::uncertain_launch_retains_slot_until_late_receipt_proves_cleanup`; output must contain the whole `test <exact name> ... ok` line and `test result: ok. N passed` with N > 0. Example Colab-only `slotSuite`: `{"command":"cargo","args":["test","-p","loom-core","--lib","-j","16","cospan_adapter::tests::uncertain_launch_retains_slot_until_late_receipt_proves_cleanup","--","--exact"],"cwd":"<checkout>"}`. Run the evidence process under the approved cargo slot lock when it executes this command.
5. `inputs-x.json` — `export: {zipInspection?: {entry, jqFilter}, requestMatch?: {method, pathIncludes}}`; ZIP inspection is needed only for ZIP, not production gzip JSON.
6. `inputs-a.json` — `auth: {mailSink: {origin, smtpPort?, security?, sslCertFile?}, resetTtl: {env, value}}` with `resetTtl.value` in milliseconds 1000..120000 (A07 expiry hook)
7. `inputs-u.json` — `copy: {pages: [{name, path, expect, expectEn, role?}] (all seven page names REQUIRE expectEn), bilingualTest: {command, args, cwd?, passCountPattern, testName}}`, plus `u02BeforeCommit` (full 40/64-hex hash of the pre-change build) and the CLI flag `--u02-before-dir` (config key `u02BeforeDir` also accepted)

Secrets (passwords, session tokens, gateway keys, claim codes) live ONLY in environment
variables named by these configs; `c.sessionFromEnv`-style reads push them into
`c.secrets` in memory and they are never persisted, printed or passed as arguments.

### M/L inputs and Colab runs

- `m`: `{provider?:{baseUrl:"https://oct.agent-ai.vip/v1",modelId:"deepseek-v4.1-flash",api:"openai-completions"}, gatewayEnv:"OCT_API_KEY", piRuntimeRoot?, runTimeoutSeconds?, legacy?:{dataDir,assign:{question,expect}}, tidyHook?:{command,args,cwd?,expect?,dataDir?}}`. `legacy.dataDir` must be a genuine closed/checkpointed pre-M Core directory, never newly seeded shared memories. The runner copies the DB to its disposable fixture; M09 uses the real `memory.assign` UI. M12 requires a reviewed tidy/rollback hook and a genuine assignment snapshot; it cannot claim rollback from an absent hook. `tidyHook.dataDir` is mandatory, e.g. `{root}/restored`; `{root}`, `{data}`, `{backup}` placeholders are substituted in args/dataDir/cwd, and restore data must stay inside the disposable fixture root. Upgrade counts, immediate pre/post-assignment counts, later pre/post-hook no-loss checks and restored-vs-snapshot counts are separate proofs (later model turns may legitimately add memories). Gateway keys remain environment-only. M uses its own Host and loopback OAuth claim fixture; no forged session.
- L01-L03/L07-L09/L11-L12 use W's actual member/attachment state (`--pdf`/`--image`, W05-W08/W11 prerequisites); guest browsers always use fresh owned profiles. Select `W,L` in one run. L08 requires explicit `l.expiry.approved:true` and only changes the copied fixture DB's share expiry.
- L04/L05/L06/L10 require an externally prepared loopback `l.endpoint`. `l.ownerSessionEnv` names an existing real session JSON environment variable `{token,ownerId}` for that exact Host. L04 supplies its own HTML fixture through the real Host registration/share path, independently of L10; the legacy `l.pageShare` input remains usable. See the L04 implementation for fixture inputs. `l.artifact` provides `{missionId,artifactId,relativePath,workspaceRoot,contentType?}`; `l.copy` provides `{threadId,rawReference,workspaceRoot,originalFile,frozenFile?}`; these must be disposable acceptance workspaces, as L05/L06 intentionally modify their original files. `l.pi` provides `{threadId,roomTitle,model?:"deepseek-v4.1-flash"}` for real generation + user confirmation.
- L13 uses top-level `l13`: `{wave2DataDir,ownerGithubId?,ownerGithubLogin?}`, plus `--host`, `--ui` and a real `--pdf` attachment. The closed 187/188 Wave2 directory is copied into an isolated fixture: the current Host must explicitly refuse it with nonzero exit, unchanged database SHA-256 and no upgrade backup. A separate empty directory initializes directly at projection 189 / single receipt 245 with the share table. Real loopback OAuth Owner login, room/attachment UI, public Share dialog, guest `.public-share-content`, anonymous metadata 200 and restart with the same data/share are mandatory. There is no migration or rollback command.
- Screenshots/receipts mask `/s/` tokens while recording necessary path shape and SHA-256-derived evidence; plaintext links only remain in memory.

Run sequentially after supplying reviewed inputs (fresh outputs for each):

```sh
node --test scripts/acceptance/wave3/evidence/*.test.mjs
git -C "$REPO" diff --check
node scripts/acceptance/wave3/evidence/run-all.mjs --out "$OUT_GM" --cases G,M \
  --config "$INPUTS_GM" --expected-commit "$FINAL_COMMIT" --host "$HOST" --ui "$WEB_UI" --browser "$CHROMIUM"
node scripts/acceptance/wave3/evidence/run-all.mjs --out "$OUT_GWL" --cases G,W,L \
  --config "$INPUTS_GWL" --expected-commit "$FINAL_COMMIT" --host "$HOST" --ui "$WEB_UI" --browser "$CHROMIUM" \
  --pdf "$PDF_FIXTURE" --image "$PNG_FIXTURE" --large-file "$LARGE_FIXTURE" --w09-before "$GENUINE_BEFORE_PNG"
flock /tmp/loom-cargo.lock node scripts/acceptance/wave3/evidence/run-all.mjs --out "$OUT_GC" --cases G,C \
  --config "$INPUTS_GC" --expected-commit "$FINAL_COMMIT" --host "$HOST" --ui "$WEB_UI" --browser "$CHROMIUM"
```

The C run invokes the configured exact Rust test via `slotSuite` while holding the existing cargo-slot lock; do not run cargo on Windows. Real asciinema 2.4.0, Chromium/ffmpeg, gzip/gunzip/jq/unzip/sqlite3/python3 and the integrated business build are required on Colab. Pure tests do not prove any live acceptance result.

### Evidence collection status (requires Colab runner)

- **S/W**: implemented (unchanged baseline; the original 61 pure tests kept).
- **R (R01-R12)**: implemented. Real evidence needs the externally provisioned A/B
  topology; missing pieces are unrun, never fabricated.
- **C/M/L**: implementation is present; no live acceptance is claimed. C10 requires `c.slotSuite` below. C06 still requires a merged build applying the exact frozen-executable boundary. M recording runs M01 → M02 → M05 → M06 → M07 before M03/M04, without editing or accelerating frames; M07 closes the video and the runner links it to all five chapter cases. M/L missing real input surfaces are blocked.
- **G/X/A/U**: owned by their workers (modules present here); contracts above so runs
  can be assembled without private chats. Worker-side fixes land in their files.
- Simulated markers: W/A/M (loopback OAuth / mail sink), X and fixture-backed L01-L03/L07-L09/L11-L13, C06-C08 (mock negatives), U03 (A/W involvement). U02/U04 depend on external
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
