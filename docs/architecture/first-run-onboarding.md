---
document_type: architecture
authority: desktop-first-run-component-boundary
status: accepted
last_updated: 2026-11-30
---

# First-run Onboarding

## Component authority

| Component | Responsibility |
| --- | --- |
| Electron Main | Owns the private onboarding state file, validates closed snapshots, serializes atomic writes and initializes only from an admitted Full Core authority origin. |
| Preload bridge | Exposes typed onboarding reads/transitions and restorable-location commit; it does not expose direct file access. |
| Renderer onboarding gate | Replaces the normal App shell while the snapshot is incomplete, renders the four-page flow, saves Pi connection choices and sends the user's explicit first message. |
| Pi model-provider service | Owns the managed `loom` provider settings, five protocol values, encrypted Key reference and `/v1`/model defaults used by first-run and Settings. |
| Provisioning saga | Converts the durable runtime selection into existing Core commands, records every checkpoint and completes only after the real Camp restore target exists. |
| Core member/thread services | Retain the seeded built-in Pi primary member, apply versioned runtime configuration and create the Active Quick Chat. |

## Startup and state flow

```text
Electron ready
  -> show startup shell while Core authority and local onboarding state load
  -> authority initialized: initialize in_progress(welcome)
  -> authority existing/migrated: initialize completed(existing_installation)
  -> authority blocked: keep startup shell; do not initialize onboarding
  -> Renderer gate
     -> welcome
     -> connect model (Pi gateway/model/API protocol/API Key)
     -> confirm built-in Pi primary assistant
     -> first message
        -> persist runtime selection and normalized permissions
        -> bind the existing built-in member through members.runtime.set
        -> create Active Quick Chat "初次集结"
        -> commit Camp restorable location
        -> send the user's first message through the normal send path
        -> completed(onboarding)
```

The state file intentionally stays outside Core. It is Desktop admission, progress and replay metadata; every product object is produced through Core authority. `completed(existing_installation)` and completed onboarding never reopen for configuration backfill.

## Current provisioning boundary

A fresh library seeds exactly one built-in Pi primary member. The saga attaches the selected Pi runtime and explicit model to that existing member only. It does not create replacement members, does not copy a preset team and persists an empty runtime-copy plan before completion. The empty plan is still durable so a restart never replays an unknown copy stage.

The default facts shared by first-run provisioning, seeded Pi binding and activation fallback live in Core `pi_provider_settings`: managed provider `loom`, base URL `https://oct.agent-ai.vip/v1`, model `deepseek-v4.1-flash` and explicit identity `pi://model?provider=loom&id=deepseek-v4.1-flash`. UI placeholders may present the same user-facing defaults, but Core fallback behavior must not carry a second hard-coded model identity.

`members.runtime.set` uses the member version captured before the first effect. Recovery replays the same command ID and payload after an unknown outcome; it must not refresh the expected version and overwrite a later user edit. A known version conflict or missing/removed member is a settled skip, not a reason to write another member.

## Pi connection boundary

The managed Pi endpoint editor owns exactly one provider section. The five supported protocol strings are:

- `openai-completions`
- `openai-responses`
- `openai-codex-responses`
- `anthropic-messages`
- `google-generative-ai`

First-run currently exposes only the OpenAI-compatible and Anthropic choices needed for its guided path; Settings exposes the complete five-protocol editor. Saving without an explicit `api` preserves the currently effective protocol. Unknown saved protocols are not rewritten, but new explicit values are limited to the five supported strings. A model-level `api` override takes precedence when present; saving a different provider-level protocol clears stale model-level overrides.

Only `openai-completions` owns the DSH compatibility patch and its credential. Non-chat protocols leave DSH configuration and credentials untouched. API Key material is referenced through `OCT_API_KEY` and encrypted local storage; it is never written inline in `models.json`, repository files, logs or documentation.

## Recovery boundary

The saga has one durable checkpoint after each effect. Runtime selection, normalized permissions, member versions, command IDs, Thread ID and restorable location are frozen before use. A crash between a Core commit and the following Desktop checkpoint is resolved by the existing command replay contract without payload drift. A crash after a checkpoint skips that stage.

The first message is sent only through the normal user-send path after the real Camp exists. Completion is recorded after the restore target is committed; therefore a completed onboarding state cannot lack a durable destination. An incomplete send leaves the ordinary conversation/send error surface to the user and must not fabricate a second assistant or Camp.

## Invariants

- First-run admission uses Full Core's ticketed `authorityState.current.origin`; Desktop never infers it from a filename.
- A corrupt or unreadable onboarding file is preserved while the user sees a recoverable local state.
- An unfinished mandatory page is never represented only in React or browser storage.
- Completed installations never receive a synthetic onboarding Camp or identity backfill.
- First-run provisioning uses `firstPresentMember`: the first present member whose presence is not `removed` and whose `removedAt` is null; it does not re-resolve the built-in Pi primary by slug or runtime kind at this stage.
- Onboarding never creates additional preset members and never overwrites customized, configured or removed profiles.
- The first Camp contains exactly that first present member and makes that member Default Lead.
- API Key ciphertext/storage ownership stays in the existing encrypted local channel; plaintext keys never enter Core documents or git-tracked fixtures.
- User-entered text, saved names, messages, Runtime output and persisted Camp titles are user data and are not rewritten by interface-language changes.

## References

- [First-run Onboarding v7](../contracts/first-run-onboarding-v7.md)
- [First-run UI](../ui/components/first-run-onboarding.md)
- [Interface Language v2](../contracts/interface-language-v2.md)
- [Runtime Catalog Boundaries](runtime-catalog-boundaries.md)
- [Camp 资源不变量](foundational-invariants.md#camp-resources)
