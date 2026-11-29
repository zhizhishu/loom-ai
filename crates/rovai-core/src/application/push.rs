//! Push surface for the shared notification settings section.
//!
//! Two audiences share one small state. The browser names its own Web Push
//! subscription and the user's Bark server here; the delivery worker
//! (`rovai_core::push_delivery`) owns egress and reads the same state through
//! `bark_link`, `subscriptions`, `vapid_keys`, `vapid_subject` and
//! `take_pending_tests`, and writes every attempt back with `record_delivery`.
//! Neither the Bark device key nor a VAPID private key has a read path: `key` is
//! write-only, `push.status.get` answers `keyConfigured` instead, and no arm below
//! logs a request body.
//!
//! Configuration is ephemeral *and* recoverable. Subscriptions and the delivery
//! ledger stay in this process only — no table, no migration, no plaintext file —
//! so a restart asks the browser to subscribe again (the standard Web Push
//! semantic) and starts an empty ledger. The Bark server plus device key and the
//! VAPID triple the user saves in the section are additionally sealed into the
//! existing encrypted `runtime_common_environment` slots under the internal owner
//! [`persist::SLOT`] (not an Adapter kind, never merged into a CLI launch
//! environment) so a restart without an operator environment still keeps
//! pushing. Saving or clearing a channel rewrites that slot as one
//! purge-and-replace value: the rows of the previous configuration are deleted
//! and only the values still in force are sealed back, so clearing VAPID keeps
//! the Bark pair (and the reverse) while the ciphertext of the cleared secret is
//! physically gone instead of surviving as an older revision.
//!
//! The environment always wins, but it is a *run-time* override, never a stored
//! value: `ROVAI_PUSH_BARK_URL` alone, or a server plus `ROVAI_PUSH_BARK_KEY`, and
//! the VAPID triple `ROVAI_PUSH_VAPID_PUBLIC_KEY`/`_PRIVATE_KEY`/`_SUBJECT`, usable
//! only complete, are read first and only then the in-memory/SQLite fallback.
//! Because the environment is never sealed, the operator's variables keep working
//! across a restart without a copy of them outliving them, and a channel the user
//! clears in the section stays cleared instead of being written back by the next
//! delivery round. `push.status.get` reports which layer answered (`source`) so
//! the section can say that a complete environment still wins. The worker asks
//! `bark_link` for one push link rather than for the key itself.
//!
//! The wire shapes are owned by the Renderer contract
//! `apps/desktop/src/renderer/src/push-notification-contract.ts`, and the
//! service worker that receives a delivery is `apps/web/public/push-sw.js`
//! (payload `{title, body, url, tag}`; it never caches).

use std::{
    collections::{BTreeMap, VecDeque},
    sync::{Arc, Mutex, MutexGuard, OnceLock},
    time::Duration,
};

use anyhow::{Context, Result, bail};
use rovai_core::member_environment::common as common_slot;
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::watch;

use rovai_core::push_delivery::{
    self, PushDeliveryConfig, PushDeliveryRecord, PushDeliveryWorker, PushEvent, PushInputs,
    PushSubscriptionInput,
};

use super::Core;

/// Bound on the in-memory ledger. Newest entries are kept, oldest are dropped.
const LEDGER_CAPACITY: usize = 256;
/// Bound on distinct browser subscriptions kept for this process.
const SUBSCRIPTION_CAPACITY: usize = 16;
const MAX_URL_LENGTH: usize = 2048;
/// Ledger detail for a gesture whose channel is no longer configured or whose
/// egress the operator switched off.
const CHANNEL_NOT_CONFIGURED: &str = "推送通道未配置或已停用";
/// A handled gesture re-checks once quickly, so its real outcome reaches the
/// ledger right after the click instead of after a full poll interval.
const GESTURE_SETTLE: Duration = Duration::from_secs(1);

const BARK_URL_ENV: &str = "ROVAI_PUSH_BARK_URL";
const BARK_KEY_ENV: &str = "ROVAI_PUSH_BARK_KEY";
const VAPID_PUBLIC_ENV: &str = "ROVAI_PUSH_VAPID_PUBLIC_KEY";
const VAPID_PRIVATE_ENV: &str = "ROVAI_PUSH_VAPID_PRIVATE_KEY";
const VAPID_SUBJECT_ENV: &str = "ROVAI_PUSH_VAPID_SUBJECT";
/// Refused save: a stored key belongs to the server it was saved with.
const BARK_SERVER_CHANGED: &str =
    "更换 Bark 服务器时必须重新填写设备 key：已保存的 key 不会发送到新的服务器";
/// Refused save: a server without a key can never receive a push.
const BARK_KEY_REQUIRED: &str = "保存 Bark 服务器时必须同时填写设备 key";

/// One browser subscription, kept for the delivery worker's Web Push sender.
#[allow(dead_code)] // read by the delivery worker that owns egress
#[derive(Clone)]
pub(crate) struct PushSubscription {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub expiration_time: Option<i64>,
}

/// One `push.test.send` gesture waiting for the delivery worker. The worker
/// answers with `record_delivery`, which is what the section reads back.
#[allow(dead_code)] // drained by the delivery worker that owns egress
#[derive(Clone)]
pub(crate) struct PendingTest {
    pub delivery_id: u64,
    pub channels: Vec<&'static str>,
}

/// The user's Bark server plus its device key. Deliberately not `Debug` and
/// never serialized: the key is write-only once it is stored here.
#[derive(Clone, PartialEq)]
struct BarkConfig {
    server: String,
    key: String,
}

/// The VAPID triple a signed Web Push needs. Only `public` is ever answered.
#[derive(Clone)]
struct VapidSecret {
    public: String,
    private: String,
    subject: String,
}

#[derive(Default)]
struct Surface {
    bark: Option<BarkConfig>,
    vapid: Option<VapidSecret>,
    subscriptions: Vec<PushSubscription>,
    ledger: VecDeque<Value>,
    tests: VecDeque<PendingTest>,
    sequence: u64,
}

fn surface() -> &'static Mutex<Surface> {
    static SURFACE: OnceLock<Mutex<Surface>> = OnceLock::new();
    SURFACE.get_or_init(|| Mutex::new(Surface::default()))
}

fn locked() -> MutexGuard<'static, Surface> {
    surface()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The encrypted fallback for Bark and VAPID configuration.
///
/// The Host already owns one AES-GCM codec and one table for private values, so
/// this reuses them instead of adding a schema: `runtime_common_environment`
/// keyed by [`common_slot::SCALAR_OWNER`] (`push`), which is deliberately not an
/// `AdapterKind`, so it is never merged into, nor readable through, a CLI launch
/// environment. The whole map is sealed as one value; `push.status.get` never
/// answers a stored key or the subject.
mod persist {
    use super::*;

    pub(super) const SLOT: &str = common_slot::SCALAR_OWNER;
    pub(super) const BARK_SERVER: &str = "PUSH_BARK_SERVER";
    pub(super) const BARK_DEVICE_KEY: &str = "PUSH_BARK_DEVICE_KEY";
    pub(super) const VAPID_PUBLIC: &str = "PUSH_VAPID_PUBLIC_KEY";
    pub(super) const VAPID_PRIVATE: &str = "PUSH_VAPID_PRIVATE_KEY";
    pub(super) const VAPID_SUBJECT: &str = "PUSH_VAPID_SUBJECT";

    /// What one slot read found. Both layers are validated, so a half-written
    /// or hand-edited slot falls back to "nothing stored" rather than to a
    /// broken channel.
    #[derive(Default)]
    pub(super) struct Stored {
        pub bark: Option<BarkConfig>,
        pub vapid: Option<VapidSecret>,
    }

    /// The sealed shape of one configuration: the whole map is one value, so
    /// Bark and VAPID are written and forgotten together, in one revision.
    pub(super) type Values = BTreeMap<String, String>;

    /// Builds the sealed value from what the caller decided to keep. It takes
    /// plain references, so the caller can build it inside a short lock and then
    /// release that lock before the database is touched.
    pub(super) fn values(bark: Option<&BarkConfig>, vapid: Option<&VapidSecret>) -> Values {
        let mut values = Values::new();
        if let Some(bark) = bark {
            values.insert(BARK_SERVER.to_string(), bark.server.clone());
            values.insert(BARK_DEVICE_KEY.to_string(), bark.key.clone());
        }
        if let Some(vapid) = vapid {
            values.insert(VAPID_PUBLIC.to_string(), vapid.public.clone());
            values.insert(VAPID_PRIVATE.to_string(), vapid.private.clone());
            values.insert(VAPID_SUBJECT.to_string(), vapid.subject.clone());
        }
        values
    }

    /// The sealed value of whatever this process currently holds. Callers that
    /// already decided on their own value use [`values`] instead.
    ///
    /// Test-only: `save` seals the value it is about to commit, never the one it
    /// read, so production writes cannot accidentally re-seal stale memory.
    #[cfg(test)]
    pub(super) fn current_values() -> Values {
        let surface = locked();
        values(surface.bark.as_ref(), surface.vapid.as_ref())
    }

    /// Reads the slot and re-derives the in-memory configuration from it.
    ///
    /// Environment values are never persisted *into* this state and never
    /// overwritten by it: the readers (`bark_link`, `vapid_keys`) ask the
    /// environment first, so an operator keeps control even when the slot says
    /// something else.
    pub(super) fn sync(connection: &Connection) -> Result<()> {
        let stored = read(connection)?;
        let mut surface = locked();
        surface.bark = stored.bark;
        surface.vapid = stored.vapid;
        Ok(())
    }

    /// Purge-and-replace: writes `values` as the slot's only revision.
    ///
    /// Every existing row of this owner is deleted first, inside one transaction,
    /// and only then is the surviving configuration sealed back. That is what
    /// makes clearing one channel keep the other: clearing VAPID leaves the Bark
    /// pair in place as a *new* revision, while the ciphertext of the cleared
    /// VAPID triple is physically gone — not left behind as an older revision
    /// somebody could still decrypt. `values` empty means "nothing is kept" and
    /// ends with the slot really empty. Returns whether the slot moved.
    ///
    /// Takes no lock: the caller passes an already-built value, so no
    /// `MutexGuard` is ever alive while the database is written.
    pub(super) fn store(connection: &Connection, values: &Values) -> Result<bool> {
        if &common_slot::slot_current(connection, SLOT)? == values {
            return Ok(false);
        }
        // One transaction, delete-then-write: a failure leaves the previous
        // revision readable instead of a half-purged slot.
        let transaction = connection.unchecked_transaction()?;
        let removed = common_slot::slot_clear(&transaction, SLOT)?;
        let written = if values.is_empty() {
            false
        } else {
            common_slot::slot_replace(&transaction, SLOT, values)?
        };
        transaction.commit()?;
        Ok(removed || written)
    }

    pub(super) fn read(connection: &Connection) -> Result<Stored> {
        let values = common_slot::slot_current(connection, SLOT)?;
        let get = |name: &str| -> Option<String> {
            values
                .get(name)
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        };
        // A stored pair is re-validated exactly like an operator's environment,
        // through the sender's own parser, so a slot edited by hand cannot make
        // the worker POST somewhere unintended. A partial or unparsable pair is
        // simply "nothing stored".
        let bark = match (get(BARK_SERVER), get(BARK_DEVICE_KEY)) {
            (Some(server), Some(key)) => Some((server, key)),
            _ => None,
        }
        .and_then(|(server, key)| {
            let parsed =
                push_delivery::BarkTarget::parse(&push_delivery::compose_bark_link(&server, &key))
                    .ok()?;
            let (server, key) = parsed.storage_split();
            Some(BarkConfig { server, key })
        });
        // The VAPID triple is only stored, and only read back, as one value: a
        // pair that cannot sign is not a Web Push channel.
        let vapid = match (get(VAPID_PUBLIC), get(VAPID_PRIVATE), get(VAPID_SUBJECT)) {
            (Some(public), Some(private), Some(subject)) => {
                push_delivery::VapidKeys::parse(&private, &public, &subject)
                    .ok()
                    .map(|_| VapidSecret {
                        public,
                        private,
                        subject,
                    })
            }
            _ => None,
        };
        Ok(Stored { bark, vapid })
    }
}

/// One admitted operation. Every answer matches the Renderer contract, so the
/// section never has to reinterpret a shape per channel.
///
/// The caller passes the Host database so the encrypted fallback slot can be
/// read before answering and written after a save. The workers take the same
/// route with a connection they hold for the read only; no lock is ever carried
/// across an `await` or a network request.
///
/// `is_owner` is the caller's *verified* owner status, threaded in by the
/// transport (`Request::is_owner`, set after the Host authenticated the Session).
/// It follows the owner判定 this repository already uses for process-global
/// secrets (`channel::is_owner`) rather than inventing a second one: only the
/// owner may mint the Host's own VAPID triple, may see the public key of the one
/// it minted, and may be offered the gesture by the section.
pub(crate) fn dispatch_as(
    method: &str,
    params: Value,
    connection: &Connection,
    is_owner: bool,
) -> Result<Value> {
    match method {
        "push.status.get" => status(params, connection, is_owner),
        "push.subscription.upsert" => upsert(params),
        "push.subscription.remove" => remove(params),
        "push.config.save" => save(params, connection, is_owner),
        "push.config.generateVapid" => generate_vapid(connection, is_owner),
        "push.test.send" => test(connection),
        "push.ledger.list" => ledger(params),
        _ => bail!("unsupported push operation: {method}"),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusParams {
    #[serde(default)]
    endpoint: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SubscriptionRecord {
    endpoint: String,
    #[serde(default)]
    expiration_time: Option<i64>,
    keys: SubscriptionKeys,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SubscriptionKeys {
    p256dh: String,
    auth: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpsertParams {
    subscription: SubscriptionRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveParams {
    endpoint: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveParams {
    /// Absent keeps the stored Bark channel; `{server: null}` clears it.
    #[serde(default)]
    bark: Option<BarkPatch>,
    /// Absent keeps the stored VAPID triple; `{clear: true}` clears it. The
    /// operator's environment, when complete, keeps winning either way.
    #[serde(default)]
    vapid: VapidPatch,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VapidPatch {
    /// Clears the stored VAPID triple, so a restart without the environment has
    /// no Web Push material. Nothing else can be saved here: the private key is
    /// the Host's own, never entered in the settings section.
    #[serde(default)]
    clear: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BarkPatch {
    /// `null`/absent server clears this process's Bark configuration.
    #[serde(default)]
    server: Option<String>,
    /// Write-only. Absent or empty keeps the key already stored here.
    #[serde(default)]
    key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LedgerParams {
    #[serde(default)]
    limit: Option<usize>,
}

fn status(params: Value, connection: &Connection, is_owner: bool) -> Result<Value> {
    let params: StatusParams = serde_json::from_value(params).context("push status parameters")?;
    // The encrypted slot is the fallback below the environment, so a restart
    // without the operator's variables still reports the channel it can use.
    persist::sync(connection)?;
    let this_device = params
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|endpoint| !endpoint.is_empty());
    let public_key = vapid_keys().map(|(public, _)| public);
    let bark_server = bark_server(env_value);
    let key_configured = bark_link().is_some();
    let vapid_source = vapid_source(env_value);
    // Whether the Host already seals its own triple. The section offers
    // 「生成」the first time and 「重新生成」afterwards, so this is a real answer: an
    // operator environment counts as "stored" too, because the next local start
    // still has a channel and the gesture would replace the local copy either way.
    let vapid_stored = public_key.is_some();
    let (subscription_count, this_device_subscribed) = {
        let surface = locked();
        (
            surface.subscriptions.len(),
            this_device.is_some_and(|endpoint| {
                surface
                    .subscriptions
                    .iter()
                    .any(|subscription| subscription.endpoint == endpoint)
            }),
        )
    };
    Ok(json!({
        "webPushEnabled": public_key.is_some(),
        "applicationServerKey": public_key,
        // Whether the section may offer 「生成推送密钥」at all. It is the same
        // owner判定 that admits `push.config.generateVapid`, answered as state so
        // the section never has to guess a role, and so a member session shows
        // no gesture the Host would refuse.
        "keyManagementAllowed": is_owner,
        // Whether a triple is already in force, so the gesture reads
        // 「重新生成」instead of 「生成」and its copy says already-subscribed devices
        // must subscribe again.
        "vapidStored": vapid_stored,
        "subscriptionCount": subscription_count,
        "thisDeviceSubscribed": this_device_subscribed,
        "bark": {
            "server": bark_server,
            "keyConfigured": key_configured,
            // What the section can undo: the operator's environment is a run-time
            // override, so clearing it here only forgets the sealed copy and the
            // answer still reports the environment's channel.
            "source": bark_source(env_value),
        },
        "vapidSource": vapid_source,
    }))
}

fn upsert(params: Value) -> Result<Value> {
    let params: UpsertParams = serde_json::from_value(params).context("push subscription")?;
    let record = params.subscription;
    let endpoint = subscription_endpoint(&record.endpoint)?;
    let p256dh = bounded(&record.keys.p256dh, 256, "push p256dh key")?;
    let auth = bounded(&record.keys.auth, 64, "push auth secret")?;
    let subscription = PushSubscription {
        endpoint,
        p256dh,
        auth,
        expiration_time: record.expiration_time,
    };
    let endpoint = subscription.endpoint.clone();
    let count = {
        let mut surface = locked();
        match surface
            .subscriptions
            .iter_mut()
            .find(|stored| stored.endpoint == endpoint)
        {
            Some(stored) => *stored = subscription,
            None => {
                if surface.subscriptions.len() == SUBSCRIPTION_CAPACITY {
                    surface.subscriptions.remove(0);
                }
                surface.subscriptions.push(subscription);
            }
        }
        surface.subscriptions.len()
    };
    Ok(json!({"subscriptionCount": count, "thisDeviceSubscribed": true}))
}

fn remove(params: Value) -> Result<Value> {
    let params: RemoveParams = serde_json::from_value(params).context("push subscription")?;
    let endpoint = subscription_endpoint(&params.endpoint)?;
    let (count, removed) = {
        let mut surface = locked();
        let before = surface.subscriptions.len();
        surface
            .subscriptions
            .retain(|subscription| subscription.endpoint != endpoint);
        (
            surface.subscriptions.len(),
            surface.subscriptions.len() != before,
        )
    };
    Ok(json!({"subscriptionCount": count, "removed": removed}))
}

fn save(params: Value, connection: &Connection, is_owner: bool) -> Result<Value> {
    let params: SaveParams = serde_json::from_value(params).context("push config")?;
    // `bark` absent is *not* the same as `bark: {server: null}`: the former keeps
    // the stored channel (which is what a VAPID clear alone must do, or clearing
    // Web Push would silently revoke Bark too), the latter clears it.
    let touches_bark = params.bark.is_some();
    let patch = params.bark.unwrap_or_default();
    let server = patch
        .server
        .as_deref()
        .map(str::trim)
        .filter(|server| !server.is_empty())
        .map(validated_bark_server)
        .transpose()?;
    let key = patch
        .key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(bark_device_key)
        .transpose()?;
    // A save that has to keep the stored key must see what the encrypted slot
    // holds, not just this process's memory.
    persist::sync(connection)?;
    let next = {
        let surface = locked();
        match server {
            Some(server) => {
                // A device key belongs to one server: keeping it while the host
                // changes would send it to somebody else, and a server saved
                // without any key could never receive a push. Both are refused
                // instead of stored silently.
                let stored = surface.bark.as_ref();
                let same_server = stored.is_some_and(|bark| bark.server == server);
                let kept = match stored {
                    Some(bark) if same_server && !bark.key.is_empty() => Some(bark.key.clone()),
                    _ => None,
                };
                let key = match key.or(kept) {
                    Some(key) => key,
                    None if stored.is_some() && !same_server => bail!(BARK_SERVER_CHANGED),
                    None => bail!(BARK_KEY_REQUIRED),
                };
                Some(BarkConfig { server, key })
            }
            // `bark: {server: null}` really clears the channel...
            None if touches_bark => None,
            // ...while a request that says nothing about Bark keeps what it had.
            None => surface.bark.clone(),
        }
    };
    let clearing_vapid = params.vapid.clear;
    // Everything the save needs is decided in one short lock, and the value that
    // will be sealed is *built* there too — memory is not touched yet.
    //
    // The guard is released before the slot is written. Nothing that takes
    // `surface()` may be called while it is alive: `persist::store` used to read
    // the surface itself, which made this a self-deadlock on one non-reentrant
    // `Mutex`. The value is now passed in instead, so the write holds no lock.
    let (next_vapid, sealed) = {
        let surface = locked();
        let vapid = if clearing_vapid {
            None
        } else {
            surface.vapid.clone()
        };
        let sealed = persist::values(next.as_ref(), vapid.as_ref());
        (vapid, sealed)
    };
    // Durability first: the slot is rewritten (purge-and-replace) before memory is
    // allowed to change, so a failed write leaves the process on the previous
    // configuration instead of on a promise the next start cannot keep. Clearing
    // one channel only drops *that* channel from the sealed value, so clearing
    // VAPID keeps the Bark pair and the reverse, and the ciphertext of the
    // cleared secret is gone from the table either way.
    if let Err(error) = persist::store(connection, &sealed) {
        return Err(error.context("Push configuration could not be stored"));
    }
    {
        let mut surface = locked();
        surface.bark = next;
        surface.vapid = next_vapid;
    }
    // The answer repeats the state, never the key it just accepted. A complete
    // operator environment still wins over what was just cleared, and the answer
    // says so through `source` rather than pretending the channel is gone.
    status(json!({}), connection, is_owner)
}

/// Refused gesture: only the local owner mints the Host's own VAPID triple.
const VAPID_OWNER_REQUIRED: &str = "只有本机主人可以生成推送密钥";
/// The subject sealed with a generated triple: a `mailto:` contact the sender
/// accepts, and the same value on a regenerate so only the key pair moves.
const GENERATED_VAPID_SUBJECT: &str = "mailto:push@localhost";

/// `push.config.generateVapid`: the Host mints its own P-256 VAPID triple.
///
/// This is the one gesture that makes Web Push usable without an operator
/// environment: the browser needs an `applicationServerKey` and the sender needs
/// a matching private key, and neither can be typed into the section.
///
/// The private key has no read path. It is written into the *same* encrypted
/// slot as the Bark pair, as one purge-and-replace value, so the previous
/// revision's ciphertext is gone; only the public key and the resulting status
/// are answered. The Bark pair is preserved, exactly like the VAPID clear path
/// preserves it, and no table, column or migration is touched.
///
/// Regeneration is a real regeneration, not a no-op: an existing triple means the
/// old pair is replaced, every browser that subscribed with the old public key
/// must subscribe again, and the answer carries `regenerated: true` so the
/// section says so instead of reporting "nothing to do".
///
/// A complete operator environment still wins over the stored copy — the
/// environment is a run-time override — but what this operation writes is a
/// server-saved copy that answers after that environment goes away, which is the
/// whole point of the gesture. The answer therefore reports both layers honestly
/// through `vapidSource` instead of pretending the own copy is in force.
fn generate_vapid(connection: &Connection, is_owner: bool) -> Result<Value> {
    // Refused before anything is generated, sealed or answered: a non-owner must
    // not be able to mint or rotate the Host's own key pair.
    if !is_owner {
        bail!(VAPID_OWNER_REQUIRED);
    }
    // Whatever is sealed now is the truth, not just this process's memory.
    persist::sync(connection)?;
    let generated = push_delivery::GeneratedVapid::generate(GENERATED_VAPID_SUBJECT)
        .context("推送密钥生成失败")?;
    let public = generated.public_key().to_owned();
    let vapid = VapidSecret {
        public: public.clone(),
        private: generated.private_key().to_owned(),
        subject: generated.subject().to_owned(),
    };
    // Purge-and-replace over the same slot: the Bark pair is kept, the previous
    // VAPID revision is dropped, and only the new pair is sealed back. The value
    // is built and the lock released before the database is written.
    let (regenerated, sealed) = {
        let surface = locked();
        (
            surface.vapid.is_some(),
            persist::values(surface.bark.as_ref(), Some(&vapid)),
        )
    };
    if let Err(error) = persist::store(connection, &sealed) {
        return Err(error.context("Push configuration could not be stored"));
    }
    locked().vapid = Some(vapid);
    // The answer is the state plus two facts about this gesture. It never carries
    // the private key or the subject.
    let mut answer = status(json!({}), connection, is_owner)?;
    if let Some(object) = answer.as_object_mut() {
        object.insert("regenerated".to_owned(), json!(regenerated));
        // Already-subscribed devices are bound to the *previous* public key, so
        // they must subscribe again. Stated as data, so the section does not have
        // to infer it from `regenerated` plus a subscription count.
        object.insert("resubscribeRequired".to_owned(), json!(regenerated));
    }
    Ok(answer)
}

fn test(connection: &Connection) -> Result<Value> {
    persist::sync(connection)?;
    let bark = bark_link().is_some();
    let web_push = vapid_keys().is_some() && !locked().subscriptions.is_empty();
    let mut channels = Vec::new();
    let mut results = Vec::new();
    if bark {
        channels.push("bark");
        // The worker owns the request, so the gesture is queued, not claimed
        // delivered: the ledger carries the real outcome.
        results.push(json!({"channel": "bark", "ok": false, "skipped": true, "detail": "queued"}));
    }
    if web_push {
        channels.push("webpush");
        results
            .push(json!({"channel": "webpush", "ok": false, "skipped": true, "detail": "queued"}));
    }
    if channels.is_empty() {
        return Ok(json!({"ok": false, "results": [], "detail": "push_not_configured"}));
    }
    let delivery_id = {
        let mut surface = locked();
        surface.sequence += 1;
        let delivery_id = surface.sequence;
        if surface.tests.len() == LEDGER_CAPACITY {
            surface.tests.pop_front();
        }
        surface.tests.push_back(PendingTest {
            delivery_id,
            channels: channels.clone(),
        });
        delivery_id
    };
    record_delivery("test", &channels.join("+"), "queued", None);
    Ok(json!({"ok": true, "results": results, "deliveryId": delivery_id}))
}

fn ledger(params: Value) -> Result<Value> {
    let params: LedgerParams = serde_json::from_value(params).context("push ledger")?;
    let limit = params.limit.unwrap_or(50).clamp(1, LEDGER_CAPACITY);
    let surface = locked();
    let entries: Vec<Value> = surface.ledger.iter().rev().take(limit).cloned().collect();
    Ok(json!({
        "entries": entries,
        "capacity": LEDGER_CAPACITY,
        "size": surface.ledger.len(),
    }))
}

/// The delivery worker's only ledger write. `status` is `queued`, `delivered`,
/// `failed` or `skipped`; `detail` must never carry a device key or token.
pub(crate) fn record_delivery(
    event: &str,
    channel: &str,
    status: &str,
    detail: Option<&str>,
) -> u64 {
    let mut surface = locked();
    surface.sequence += 1;
    let delivery_id = surface.sequence;
    if surface.ledger.len() == LEDGER_CAPACITY {
        surface.ledger.pop_front();
    }
    surface.ledger.push_back(json!({
        "deliveryId": delivery_id,
        "at": chrono::Utc::now().to_rfc3339(),
        "event": event,
        "channel": channel,
        "status": status,
        "detail": detail,
    }));
    delivery_id
}

/// The Bark push link the delivery worker parses. An operator's
/// `ROVAI_PUSH_BARK_URL` wins and is passed through verbatim (it may already
/// embed the device key, or `ROVAI_PUSH_BARK_KEY` splits it out); otherwise the
/// server and key this process knows — from the section's save or from the
/// encrypted slot — are composed into the same shape. The environment is a
/// run-time override: it wins for the round it is set in and is never sealed
/// over what the user saved.
pub(crate) fn bark_link() -> Option<String> {
    bark_link_with(env_value)
}

/// Which layer a Bark answer comes from: `"env"` for a complete operator
/// environment, `"settings"` for what the section saved. It tells the section
/// that clearing its own value cannot remove the operator's channel.
fn bark_source(lookup: impl Fn(&str) -> Option<String>) -> &'static str {
    let complete = match lookup(BARK_URL_ENV) {
        Some(url) => lookup(BARK_KEY_ENV).is_some() || bark_link_embeds_key(&url),
        None => false,
    };
    if complete { "env" } else { "settings" }
}

/// Which layer the VAPID triple comes from, with the same meaning as
/// [`bark_source`]: only a complete environment triple counts as `"env"`.
fn vapid_source(lookup: impl Fn(&str) -> Option<String>) -> &'static str {
    let complete = vapid_triple(
        lookup(VAPID_PUBLIC_ENV),
        lookup(VAPID_PRIVATE_ENV),
        lookup(VAPID_SUBJECT_ENV),
    )
    .is_some();
    if complete { "env" } else { "settings" }
}

/// One push link from an injected environment source. Production passes
/// [`env_value`]; the tests pass a fixture so no case has to mutate the process
/// environment.
fn bark_link_with(lookup: impl Fn(&str) -> Option<String>) -> Option<String> {
    if let Some(url) = lookup(BARK_URL_ENV) {
        return Some(match lookup(BARK_KEY_ENV) {
            Some(key) if !url.contains("device_key=") => {
                push_delivery::compose_bark_link(&url, &key)
            }
            _ => url,
        });
    }
    let surface = locked();
    let bark = surface.bark.as_ref()?;
    (!bark.key.is_empty()).then(|| push_delivery::compose_bark_link(&bark.server, &bark.key))
}

/// The Bark server the section shows. An operator's environment link is never
/// echoed back: it may embed the device key, so the answer is `null` plus
/// `keyConfigured: true` instead. A server recovered from the encrypted slot is
/// answered like any other stored server.
fn bark_server(lookup: impl Fn(&str) -> Option<String>) -> Option<String> {
    if lookup(BARK_URL_ENV).is_some() {
        return None;
    }
    locked().bark.as_ref().map(|bark| bark.server.clone())
}

/// `(public, private)` VAPID material: the environment triple first, then the
/// encrypted slot it was persisted into.
///
/// All three values are required: a subscription cannot be signed without the
/// subject, so a partial set means "Web Push is not available" here as well as
/// in [`PushDeliveryConfig::resolve`], which reports the missing fields.
pub(crate) fn vapid_keys() -> Option<(String, String)> {
    vapid_material_with(env_value).map(|material| (material.public, material.private))
}

/// The subject half of the triple. It never leaves the Host, and it is only ever
/// reached through one complete triple — environment or encrypted slot.
#[cfg(test)]
fn vapid_subject() -> Option<String> {
    vapid_material_with(env_value).map(|material| material.subject)
}

/// The one atomic VAPID read: a complete environment triple, or the complete
/// triple in the encrypted slot, or nothing.
///
/// The three variables and the three stored values are each a triple, never a
/// pool to draw from. An environment that exports *any* of the three variables
/// without the other two therefore yields no material at all: falling back to
/// the stored triple would still be a mixed round (the operator clearly meant to
/// override it but did so incompletely), and drawing fields from both layers
/// would sign with an environment private key against a stored public key. A
/// partial environment is a configuration mistake the worker reports, and it
/// turns Web Push off until the operator completes or unsets it.
///
/// Deliberately not `Debug`: it carries the private key and the subject, and no
/// log line may be able to format them by accident.
struct VapidMaterial {
    public: String,
    private: String,
    subject: String,
}

fn vapid_material_with(lookup: impl Fn(&str) -> Option<String>) -> Option<VapidMaterial> {
    let public = lookup(VAPID_PUBLIC_ENV);
    let private = lookup(VAPID_PRIVATE_ENV);
    let subject = lookup(VAPID_SUBJECT_ENV);
    // Any of the three set but not all three: no material, no fallback.
    if public.is_some() || private.is_some() || subject.is_some() {
        let (public, private, subject) = vapid_triple(public, private, subject)?;
        return Some(VapidMaterial {
            public,
            private,
            subject,
        });
    }
    let surface = locked();
    let vapid = surface.vapid.as_ref()?;
    Some(VapidMaterial {
        public: vapid.public.clone(),
        private: vapid.private.clone(),
        subject: vapid.subject.clone(),
    })
}

/// The surface's own reading of the triple: a half-exported environment never
/// claims an enabled Web Push channel in `push.status.get` or `push.test.send`.
/// The subject stays inside the Host; only the public key is answered.
fn vapid_triple(
    public: Option<String>,
    private: Option<String>,
    subject: Option<String>,
) -> Option<(String, String, String)> {
    let public = public?;
    let private = private?;
    let subject = subject?;
    Some((public, private, subject))
}

/// Browser subscriptions the delivery worker encrypts for.
pub(crate) fn subscriptions() -> Vec<PushSubscription> {
    locked().subscriptions.clone()
}

/// Test gestures waiting for egress. Draining is the worker's claim on them.
pub(crate) fn take_pending_tests() -> Vec<PendingTest> {
    locked().tests.drain(..).collect()
}

/// One bounded, lock-free-across-await refresh of the encrypted fallback before
/// a delivery round builds its inputs.
///
/// The database lock is taken, used, and dropped inside this call. Nothing here
/// touches the network, so a slow Bark or Web Push request can never hold the
/// Host database open. A read failure is reported without a value in it and
/// leaves the in-memory configuration in place: a missing fallback must not stop
/// the environment path from delivering.
///
/// This reads the slot and nothing else. A complete operator environment is *not*
/// copied into it: the environment is a run-time override that wins while it is
/// set, so sealing it would make a value the user just cleared come back on the
/// next round — there would be no way to revoke it from the settings section.
async fn delivery_sync(core: &Arc<Core>) {
    let refreshed = {
        let database = core.database.lock().await;
        persist::sync(database.connection())
    };
    if let Err(error) = refreshed {
        eprintln!("Push configuration fallback skipped: {error:#}");
    }
}

/// Whether an operator link already carries its own device key, so `URL` alone is
/// a complete channel. The check is the parser's, not a substring guess.
fn bark_link_embeds_key(link: &str) -> bool {
    push_delivery::BarkTarget::parse(link).is_ok()
}

// ---------------------------------------------------------------------------
// Delivery worker
// ---------------------------------------------------------------------------

/// The one push egress worker, started with the other Core execution drivers and
/// stopped by their shutdown signal.
///
/// Every round rebuilds its channels from the environment and this surface, so a
/// Bark server or browser subscription saved a moment ago applies to the next
/// poll without a restart. A queued test gesture is delivered on the channels it
/// named; then one bounded slug of the notification journal is read while the
/// database lock is held, and delivered without it. Every attempt is written to
/// the ledger this section reads back.
pub(super) async fn process_push_delivery(core: Arc<Core>, mut shutdown: watch::Receiver<bool>) {
    let mut worker = PushDeliveryWorker::new();
    let mut reported: Vec<String> = Vec::new();
    loop {
        if *shutdown.borrow() {
            return;
        }
        // One short synchronous visit to the Host database per round refreshes
        // the encrypted fallback and picks up a complete operator environment.
        // The lock is released before the first network request.
        delivery_sync(&core).await;
        let resolved = PushDeliveryConfig::resolve(&delivery_inputs());
        // Report a configuration mistake once, never with a key in it.
        for issue in resolved
            .issues
            .iter()
            .filter(|issue| !reported.contains(issue))
        {
            eprintln!("Push delivery configuration skipped: {issue}");
        }
        reported.clone_from(&resolved.issues);
        let config = resolved.config;
        let mut handled_gesture = false;
        for pending in take_pending_tests() {
            handled_gesture = true;
            let event = PushEvent::test_event(config.deep_link_base.as_ref());
            let records = worker
                .deliver_test(&config, &event, &pending.channels)
                .await;
            record_attempts(&records);
            // Every requested channel gets a terminal row, so a gesture whose
            // channel disappeared is `skipped` rather than forever `queued`.
            for channel in &pending.channels {
                if !records.iter().any(|record| record.channel() == *channel) {
                    record_delivery("test", channel, "skipped", Some(CHANNEL_NOT_CONFIGURED));
                }
            }
        }
        let collected = {
            let mut database = core.database.lock().await;
            worker.collect_events(&mut database, config.deep_link_base.as_ref())
        };
        match collected {
            Ok(events) => {
                for event in events {
                    record_attempts(&worker.deliver(&config, &event).await);
                }
            }
            Err(error) => eprintln!("Push delivery poll failed: {error:#}"),
        }
        let wait = if handled_gesture {
            GESTURE_SETTLE
        } else {
            config.poll_interval
        };
        tokio::select! {
            () = tokio::time::sleep(wait) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
            }
        }
    }
}

/// Environment first, this surface as the fallback: the operator keeps control,
/// and a value the user typed into the section — or one recovered from the
/// encrypted slot — is used when no operator set one. An endpoint that both
/// layers name is delivered once, for the operator's copy.
fn delivery_inputs() -> PushInputs {
    delivery_inputs_with(env_value)
}

fn delivery_inputs_with(lookup: impl Fn(&str) -> Option<String> + Copy) -> PushInputs {
    let mut inputs = PushInputs::from_lookup(lookup);
    inputs.bark_link = bark_link_with(lookup);
    // The VAPID triple is replaced as one unit from the same material the
    // surface answered with: `from_lookup` filled these from the environment
    // field by field, so a partial environment would otherwise leave one field
    // from the environment next to two from the encrypted slot. Clearing first
    // makes "no complete triple" mean "no Web Push", not "a mixed pair".
    inputs.vapid_public = None;
    inputs.vapid_private = None;
    inputs.vapid_subject = None;
    if let Some(material) = vapid_material_with(lookup) {
        inputs.vapid_public = Some(material.public);
        inputs.vapid_private = Some(material.private);
        inputs.vapid_subject = Some(material.subject);
    }
    let saved = subscriptions()
        .into_iter()
        .map(|subscription| PushSubscriptionInput {
            endpoint: subscription.endpoint,
            p256dh: subscription.p256dh,
            auth: subscription.auth,
        });
    inputs.subscriptions = dedupe_subscriptions(
        std::mem::take(&mut inputs.subscriptions)
            .into_iter()
            .chain(saved)
            .collect(),
    );
    inputs
}

/// One delivery per endpoint, first layer wins: the environment's subscription is
/// kept and the surface's copy of the same endpoint is dropped, so a subscribed
/// browser is never POSTed to twice in one round.
fn dedupe_subscriptions(subscriptions: Vec<PushSubscriptionInput>) -> Vec<PushSubscriptionInput> {
    let mut unique: Vec<PushSubscriptionInput> = Vec::with_capacity(subscriptions.len());
    for subscription in subscriptions {
        if unique
            .iter()
            .any(|kept| kept.endpoint == subscription.endpoint)
        {
            continue;
        }
        unique.push(subscription);
    }
    unique
}

fn record_attempts(records: &[PushDeliveryRecord]) {
    for record in records {
        record_delivery(
            &record.event,
            record.channel(),
            record.status(),
            record.detail(),
        );
    }
}

fn env_value(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// A stored Web Push endpoint follows the sender's own rule: `https` only and no
/// embedded credentials, so what the section saves is what the sender can use.
fn subscription_endpoint(value: &str) -> Result<String> {
    let normalized = normalized_url(value, "push endpoint")?;
    let url = url::Url::parse(&normalized).context("push endpoint is not an absolute URL")?;
    if url.scheme() != "https" {
        bail!("push endpoint must be an https URL");
    }
    Ok(normalized)
}

/// A stored Bark server is an absolute `https` URL without embedded credentials
/// *and* a public host: the sender applies exactly this policy (a device key
/// travels in every request), so a server that could never receive one is
/// refused here instead of failing silently on every delivery.
fn validated_bark_server(value: &str) -> Result<String> {
    let normalized = normalized_url(value, "Bark server")?;
    let url = url::Url::parse(&normalized).context("Bark server is not an absolute URL")?;
    if url.scheme() != "https" {
        bail!("Bark server must be an https URL");
    }
    push_delivery::validate_public_endpoint(&url, "Bark server")
        .context("Bark server cannot receive a push request")?;
    Ok(normalized)
}

/// A stored endpoint or Bark server is an absolute `http`/`https` URL without
/// embedded credentials. The per-channel policy is in the two callers above.
fn normalized_url(value: &str, what: &str) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.len() > MAX_URL_LENGTH {
        bail!("{what} is longer than {MAX_URL_LENGTH} bytes");
    }
    if trimmed
        .bytes()
        .any(|byte| byte.is_ascii_control() || byte == b' ')
    {
        bail!("{what} carries whitespace or control bytes");
    }
    let url = url::Url::parse(trimmed).with_context(|| format!("{what} is not an absolute URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        bail!("{what} must be an http or https URL");
    }
    if !url.username().is_empty() || url.password().is_some() {
        bail!("{what} must not embed credentials");
    }
    if url.host_str().is_none() {
        bail!("{what} is missing a host");
    }
    let mut normalized = trimmed.trim_end_matches('/').to_owned();
    if normalized.is_empty() {
        normalized = trimmed.to_owned();
    }
    Ok(normalized)
}

/// A stored Bark device key has the shape the Bark app hands out, so a key that
/// could never be delivered is refused at save time rather than at every poll.
fn bark_device_key(value: &str) -> Result<String> {
    let bounded = bounded(value, 256, "Bark device key")?;
    if !push_delivery::is_bark_device_key(&bounded) {
        bail!("Bark device key must be 8\u{2013}256 URL-safe characters");
    }
    Ok(bounded)
}

fn bounded(value: &str, max: usize, what: &str) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > max {
        bail!("{what} must be 1–{max} bytes");
    }
    Ok(trimmed.to_owned())
}

#[cfg(test)]
mod tests {
    use super::{
        LEDGER_CAPACITY, PendingTest, bark_device_key, bark_link, dedupe_subscriptions, persist,
        record_attempts, record_delivery, subscription_endpoint, take_pending_tests,
        validated_bark_server, vapid_triple,
    };
    use rovai_core::db::Database;
    use rovai_core::push_delivery::{
        PushDeliveryRecord, PushOutcome, PushProviderKind, PushSubscriptionInput,
    };
    use rusqlite::Connection;
    use serde_json::{Value, json};
    use std::sync::{Mutex, MutexGuard};

    /// One process-wide surface: the tests serialize on it and reset it, so a
    /// ledger or subscription written by one case never leaks into the next.
    fn case() -> MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        let guard = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        reset();
        guard
    }

    fn reset() {
        *super::surface()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = super::Surface::default();
    }

    /// One isolated Host database per case: the encrypted fallback lives in a
    /// real table, so a test cannot prove its story without one.
    fn database() -> (Database, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!("rovai-push-config-{}", uuid::Uuid::new_v4()));
        let database = rovai_core::test_support::fresh_schema_database_fast_at(&root);
        (database, root)
    }

    fn call(connection: &Connection, method: &str, params: Value) -> Value {
        // The Desktop/embedded path: the local owner is the caller.
        super::dispatch_as(method, params, connection, true)
            .unwrap_or_else(|error| panic!("{method}: {error:#}"))
    }

    /// The same admitted operations, stated as a non-owner caller. Used to prove
    /// the host-key entry refuses a member before anything is minted or sealed.
    fn call_as_member(connection: &Connection, method: &str, params: Value) -> Value {
        super::dispatch_as(method, params, connection, false)
            .unwrap_or_else(|error| panic!("{method}: {error:#}"))
    }

    /// One admitted operation as the local owner, keeping the `Result` so a case
    /// that expects a refusal can assert on the error chain.
    fn try_as_owner(method: &str, params: Value, connection: &Connection) -> anyhow::Result<Value> {
        super::dispatch_as(method, params, connection, true)
    }

    /// The same call from a caller that is *not* the owner, stated the way the
    /// transport states it.
    fn try_as_member(
        method: &str,
        params: Value,
        connection: &Connection,
    ) -> anyhow::Result<Value> {
        super::dispatch_as(method, params, connection, false)
    }

    /// Every value the encrypted table holds for the Push slot, as raw bytes.
    fn slot_ciphertexts(connection: &Connection) -> Vec<Vec<u8>> {
        let mut statement = connection
            .prepare("SELECT ciphertext FROM runtime_common_environment WHERE runtime_kind=?1")
            .unwrap();
        statement
            .query_map([persist::SLOT], |row| row.get::<_, Vec<u8>>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    const KEY: &str = "fixture-bark-device-key";

    // The section reads back what the worker actually got, so every attempt is
    // one ledger row with the sender's own vocabulary and a key-free detail.
    #[test]
    fn the_worker_records_the_real_outcome_of_every_attempt() {
        let _case = case();
        let record = |provider, event: &str, outcome| PushDeliveryRecord {
            provider,
            target: "api.day.app".to_string(),
            event: event.to_string(),
            episode_id: Some("episode-1".to_string()),
            change_sequence: Some(7),
            outcome,
        };
        record_attempts(&[
            record(
                PushProviderKind::Bark,
                "turn_completed",
                PushOutcome::Accepted,
            ),
            record(
                PushProviderKind::WebPush,
                "approval_pending",
                PushOutcome::rejected(Some(410), "Web Push 订阅已失效", false),
            ),
            record(
                PushProviderKind::Apns,
                "test",
                PushOutcome::unsupported("APNs 仅保留接口"),
            ),
        ]);
        let (database, root) = database();
        let c = database.connection();
        let page = call(c, "push.ledger.list", json!({"limit": 5}));
        let entries = page["entries"].as_array().expect("entries");
        assert_eq!(entries.len(), 3);
        // Newest first: the stub, the failure, then the delivery.
        assert_eq!(entries[0]["status"], "skipped");
        assert_eq!(entries[0]["channel"], "apns");
        assert_eq!(entries[1]["status"], "failed");
        assert_eq!(entries[1]["channel"], "webpush");
        assert_eq!(entries[1]["event"], "approval_pending");
        assert_eq!(entries[1]["detail"], "Web Push 订阅已失效");
        assert_eq!(entries[2]["status"], "delivered");
        assert_eq!(entries[2]["channel"], "bark");
        assert_eq!(entries[2]["event"], "turn_completed");
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The stored shapes are exactly the shapes the sender accepts, so a server
    // or endpoint that could never receive a request fails at save time.
    #[test]
    fn stored_shapes_match_the_sender_policy() {
        let _case = case();
        assert!(validated_bark_server("https://bark.example.test").is_ok());
        for server in [
            "http://127.0.0.1:8080",
            "https://192.168.1.5",
            "https://localhost",
            "https://svc.internal",
            // A device key rides in every Bark request, so plain HTTP is refused
            // even for a public host.
            "http://api.day.app",
            "http://8.8.8.8/bark",
        ] {
            assert!(
                validated_bark_server(server).is_err(),
                "{server} can never be a Bark server"
            );
        }
        assert!(subscription_endpoint("https://push.example.test/subscription").is_ok());
        assert!(
            subscription_endpoint("http://push.example.test/subscription").is_err(),
            "a Web Push endpoint is https only"
        );
        assert!(bark_device_key(KEY).is_ok());
        assert!(bark_device_key("short").is_err());
        assert!(bark_device_key("has space here").is_err());
    }

    #[test]
    fn the_bark_key_is_write_only() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let saved = call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test/", "key": KEY}}),
        );
        assert_eq!(saved["bark"]["server"], "https://bark.example.test");
        assert_eq!(saved["bark"]["keyConfigured"], true);
        // A later save without a key keeps the stored one, and still reads it back
        // as a flag only.
        let kept = call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test"}}),
        );
        assert_eq!(kept["bark"]["keyConfigured"], true);
        // A different server without a key is refused: the stored key belongs to
        // the old host and must never be forwarded to a new one.
        let refused = try_as_owner(
            "push.config.save",
            json!({"bark": {"server": "https://other.example.test"}}),
            c,
        )
        .expect_err("a new server without a key must be refused");
        assert!(format!("{refused:#}").contains("设备 key"), "{refused:#}");
        let unchanged = call(c, "push.status.get", json!({}));
        assert_eq!(unchanged["bark"]["server"], "https://bark.example.test");
        assert_eq!(unchanged["bark"]["keyConfigured"], true);
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key")
        );
        // The same refresh with a new key does move the channel.
        let moved = call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://other.example.test", "key": "ZzYyXx654321"}}),
        );
        assert_eq!(moved["bark"]["server"], "https://other.example.test");
        assert_eq!(
            bark_link().as_deref(),
            Some("https://other.example.test/push?device_key=ZzYyXx654321")
        );
        for answer in [saved, kept, moved, call(c, "push.status.get", json!({}))] {
            let text = answer.to_string();
            assert!(
                !text.contains(KEY),
                "the Bark device key must never be answered: {text}"
            );
        }
        // Clearing the server forgets the key with it.
        let cleared = call(c, "push.config.save", json!({"bark": {"server": null}}));
        assert_eq!(cleared["bark"]["server"], Value::Null);
        assert_eq!(cleared["bark"]["keyConfigured"], false);
        assert_eq!(bark_link(), None);
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_worker_receives_one_push_link_not_a_stored_key() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        assert_eq!(bark_link(), None);
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test/bark/", "key": "AbCdEf123456"}}),
        );
        // A self-hosted prefix stays in front of `/push`; the link is the only
        // shape the delivery worker has to understand.
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/bark/push?device_key=AbCdEf123456")
        );
        // A save of the same server without a key keeps the stored one, so the
        // link still carries it.
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test/bark"}}),
        );
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/bark/push?device_key=AbCdEf123456")
        );
        // The same host at another mount point is another server: the key stays
        // where it was saved.
        assert!(
            try_as_owner(
                "push.config.save",
                json!({"bark": {"server": "https://bark.example.test"}}),
                c,
            )
            .is_err()
        );
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/bark/push?device_key=AbCdEf123456")
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_bark_server_is_never_saved_without_a_key_for_that_server() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        // Nothing is stored yet: a server on its own could never receive a push.
        let refused = try_as_owner(
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test"}}),
            c,
        )
        .expect_err("a first save without a key must be refused");
        assert!(
            format!("{refused:#}").contains("必须同时填写设备 key"),
            "{refused:#}"
        );
        let status = call(c, "push.status.get", json!({}));
        assert_eq!(status["bark"]["server"], Value::Null);
        assert_eq!(status["bark"]["keyConfigured"], false);
        assert_eq!(bark_link(), None);
        assert!(
            slot_ciphertexts(c).is_empty(),
            "a refused save writes nothing"
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_subscription_is_stored_once_and_removed_by_its_endpoint() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let endpoint = "https://push.example.test/subscription/fixture";
        let record = json!({"subscription": {"endpoint": endpoint,
            "expirationTime": 4_102_444_800_000i64,
            "keys": {"p256dh": "fixture-p256dh", "auth": "fixture-auth"}}});
        assert_eq!(
            call(c, "push.subscription.upsert", record.clone())["subscriptionCount"],
            1
        );
        assert_eq!(
            call(c, "push.subscription.upsert", record)["subscriptionCount"],
            1
        );
        let status = call(c, "push.status.get", json!({"endpoint": endpoint}));
        assert_eq!(status["subscriptionCount"], 1);
        assert_eq!(status["thisDeviceSubscribed"], true);
        let other = call(
            c,
            "push.status.get",
            json!({"endpoint": "https://push.example.test/other"}),
        );
        assert_eq!(other["thisDeviceSubscribed"], false);
        let removed = call(c, "push.subscription.remove", json!({"endpoint": endpoint}));
        assert_eq!(removed["removed"], true);
        assert_eq!(removed["subscriptionCount"], 0);
        assert_eq!(
            call(c, "push.status.get", json!({}))["subscriptionCount"],
            0
        );
        // A subscription is browser state, not a Host secret: nothing is sealed.
        assert!(slot_ciphertexts(c).is_empty());
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_bark_server_must_be_an_absolute_https_url_without_credentials() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        for server in [
            "bark.example.test",
            "ftp://bark.example.test",
            "http://bark.example.test",
            "http://8.8.8.8/bark",
            "https://user:key@bark.example.test",
            "https://bark.example.test/a b",
        ] {
            assert!(
                try_as_owner("push.config.save", json!({"bark": {"server": server}}), c).is_err(),
                "{server} must be refused"
            );
        }
        assert!(try_as_owner("push.config.save", json!({"server": "https://x"}), c).is_err());
        assert!(
            try_as_owner(
                "push.subscription.upsert",
                json!({"endpoint": "https://x"}),
                c
            )
            .is_err()
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // A half-exported VAPID triple never counts as an enabled Web Push channel,
    // and the subject is never part of an answer.
    #[test]
    fn web_push_needs_the_whole_vapid_triple_and_never_answers_the_subject() {
        let _case = case();
        let triple = |public: Option<&str>, private: Option<&str>, subject: Option<&str>| {
            vapid_triple(
                public.map(str::to_string),
                private.map(str::to_string),
                subject.map(str::to_string),
            )
        };
        assert_eq!(
            triple(Some("pub"), Some("priv"), Some("mailto:push@example.com")),
            Some((
                "pub".to_string(),
                "priv".to_string(),
                "mailto:push@example.com".to_string()
            ))
        );
        for (public, private, subject) in [
            (Some("pub"), Some("priv"), None),
            (Some("pub"), None, Some("mailto:push@example.com")),
            (None, Some("priv"), Some("mailto:push@example.com")),
        ] {
            assert_eq!(
                triple(public, private, subject),
                None,
                "{public:?}/{private:?}"
            );
        }
        assert_eq!(triple(None, None, None), None);
        // Without the operator's triple the surface reports Web Push as off, and
        // `push.test.send` has no Web Push channel to queue.
        let (database, root) = database();
        let c = database.connection();
        let status = call(c, "push.status.get", json!({}));
        assert_eq!(status["webPushEnabled"], false);
        assert_eq!(status["applicationServerKey"], Value::Null);
        assert!(!status.to_string().contains("subject"), "{status}");
        assert_eq!(
            call(c, "push.test.send", json!({}))["detail"],
            "push_not_configured"
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The operator's subscription wins: one endpoint is delivered once even when
    // both the environment and the section name it.
    #[test]
    fn one_endpoint_is_delivered_once_for_the_operator() {
        let _case = case();
        let operator = PushSubscriptionInput {
            endpoint: "https://push.example.test/subscription/shared".to_string(),
            p256dh: "operator-p256dh".to_string(),
            auth: "operator-auth".to_string(),
        };
        let saved = PushSubscriptionInput {
            p256dh: "section-p256dh".to_string(),
            auth: "section-auth".to_string(),
            ..operator.clone()
        };
        let browser = PushSubscriptionInput {
            endpoint: "https://push.example.test/subscription/browser".to_string(),
            p256dh: "browser-p256dh".to_string(),
            auth: "browser-auth".to_string(),
        };
        assert_eq!(
            dedupe_subscriptions(vec![
                operator.clone(),
                saved,
                browser.clone(),
                browser.clone()
            ]),
            vec![operator, browser],
            "first layer wins and every endpoint is delivered once"
        );
        assert!(dedupe_subscriptions(Vec::new()).is_empty());
    }

    #[test]
    fn the_ledger_keeps_the_newest_bounded_entries() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        for index in 0..(LEDGER_CAPACITY + 4) {
            record_delivery(
                "turn_completed",
                "bark",
                "delivered",
                Some(&index.to_string()),
            );
        }
        let page = call(c, "push.ledger.list", json!({"limit": 3}));
        let entries = page["entries"].as_array().expect("entries");
        assert_eq!(entries.len(), 3);
        assert_eq!(page["size"], LEDGER_CAPACITY);
        assert_eq!(page["capacity"], LEDGER_CAPACITY);
        // Newest first, and the oldest entries are the ones that were dropped.
        assert_eq!(entries[0]["detail"], (LEDGER_CAPACITY + 3).to_string());
        assert_eq!(entries[2]["detail"], (LEDGER_CAPACITY + 1).to_string());
        assert_eq!(
            call(c, "push.ledger.list", json!({"limit": 0}))["entries"]
                .as_array()
                .expect("entries")
                .len(),
            1
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_test_gesture_is_queued_for_the_delivery_worker() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let unconfigured = call(c, "push.test.send", json!({}));
        assert_eq!(unconfigured["ok"], false);
        assert_eq!(unconfigured["detail"], "push_not_configured");
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        let queued = call(c, "push.test.send", json!({}));
        assert_eq!(queued["ok"], true);
        assert_eq!(queued["results"][0]["channel"], "bark");
        assert_eq!(queued["results"][0]["detail"], "queued");
        let taken: Vec<PendingTest> = take_pending_tests();
        assert_eq!(taken.len(), 1);
        assert_eq!(taken[0].channels, vec!["bark"]);
        // The gesture is claimed once; the ledger keeps the queued row.
        assert!(take_pending_tests().is_empty());
        assert_eq!(
            call(c, "push.ledger.list", json!({"limit": 5}))["entries"][0]["status"],
            "queued"
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The encrypted slot is the only durable copy of a Push secret, so the raw
    // bytes must never spell one out, whatever revision is stored.
    #[test]
    fn the_encrypted_slot_never_contains_a_bark_or_vapid_secret() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, public) = vapid_material();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        super::locked().vapid = Some(super::VapidSecret {
            public: public.clone(),
            private: private.clone(),
            subject: "mailto:push@example.com".to_string(),
        });
        persist::store(c, &persist::current_values()).unwrap();
        // Purge-and-replace: the slot is one row holding the whole configuration,
        // so its ciphertext is what must not spell any of those secrets out.
        let revisions = slot_ciphertexts(c);
        assert_eq!(
            revisions.len(),
            1,
            "the slot holds one sealed configuration"
        );
        for ciphertext in revisions {
            let rendered = String::from_utf8_lossy(&ciphertext).to_string();
            for secret in [KEY, private.as_str(), public.as_str(), "push@example.com"] {
                assert!(
                    !rendered.contains(secret),
                    "a stored Push secret reached the table in plaintext"
                );
            }
        }
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // "Restart" is modelled by dropping the process-local surface: the encrypted
    // slot alone has to bring the Bark link and the VAPID triple back.
    #[test]
    fn a_dropped_surface_is_restored_from_the_encrypted_slot() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, public) = vapid_material();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        super::locked().vapid = Some(super::VapidSecret {
            public: public.clone(),
            private: private.clone(),
            subject: "mailto:push@example.com".to_string(),
        });
        persist::store(c, &persist::current_values()).unwrap();
        reset();
        assert_eq!(bark_link(), None, "memory really was dropped");
        assert_eq!(super::vapid_keys(), None);
        let status = call(c, "push.status.get", json!({}));
        assert_eq!(status["bark"]["server"], "https://bark.example.test");
        assert_eq!(status["bark"]["keyConfigured"], true);
        assert_eq!(status["webPushEnabled"], true);
        assert_eq!(status["applicationServerKey"], public);
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key")
        );
        assert_eq!(super::vapid_keys(), Some((public.clone(), private.clone())));
        assert_eq!(
            super::vapid_subject().as_deref(),
            Some("mailto:push@example.com")
        );
        // The recovered state is what a delivery round builds its inputs from.
        let inputs = super::delivery_inputs();
        assert_eq!(inputs.vapid_public.as_deref(), Some(public.as_str()));
        assert_eq!(inputs.vapid_private.as_deref(), Some(private.as_str()));
        assert_eq!(
            inputs.vapid_subject.as_deref(),
            Some("mailto:push@example.com")
        );
        assert_eq!(
            inputs.bark_link.as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key")
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Clearing Bark deletes the sealed copy instead of appending an empty
    // revision: the ciphertext of a revoked key is gone from the table, so not
    // even an older revision can be decrypted back into a channel.
    #[test]
    fn clearing_bark_deletes_the_persisted_copy() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        assert_eq!(slot_ciphertexts(c).len(), 1);
        // The stored row really holds the key, sealed: one row, no plaintext.
        for ciphertext in slot_ciphertexts(c) {
            let rendered = String::from_utf8_lossy(&ciphertext).to_string();
            assert!(!rendered.contains(KEY), "the key is sealed, not plaintext");
            assert!(!rendered.contains("bark.example.test"), "{rendered}");
        }
        let cleared = call(c, "push.config.save", json!({"bark": {"server": null}}));
        assert_eq!(cleared["bark"]["server"], Value::Null);
        assert_eq!(cleared["bark"]["keyConfigured"], false);
        // A real delete: no revision of the slot is left to decrypt.
        assert!(
            slot_ciphertexts(c).is_empty(),
            "the cleared secret must not stay as an older revision"
        );
        assert!(persist::read(c).unwrap().bark.is_none());
        assert_eq!(bark_link(), None);
        reset();
        assert_eq!(bark_link(), None, "a restart must not resurrect it");
        let status = call(c, "push.status.get", json!({}));
        assert_eq!(status["bark"]["server"], Value::Null);
        assert_eq!(status["bark"]["keyConfigured"], false);
        // Clearing again is a no-op, not an error.
        assert_eq!(
            call(c, "push.config.save", json!({"bark": {"server": null}}))["bark"]["keyConfigured"],
            false
        );
        assert!(slot_ciphertexts(c).is_empty());
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // VAPID is revocable from the settings section: `{vapid: {clear: true}}`
    // deletes the stored triple, and Web Push really goes away on the next start.
    #[test]
    fn clearing_vapid_deletes_the_persisted_triple() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, public) = vapid_material();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        super::locked().vapid = Some(super::VapidSecret {
            public: public.clone(),
            private: private.clone(),
            subject: "mailto:push@example.com".to_string(),
        });
        persist::store(c, &persist::current_values()).unwrap();
        assert_eq!(slot_ciphertexts(c).len(), 1);
        assert_eq!(
            call(c, "push.status.get", json!({}))["applicationServerKey"],
            public
        );

        // A local clear goes through the same wire shape as Bark's, and the
        // channel is accepted from the section, not only from the environment.
        let cleared = call(c, "push.config.save", json!({"vapid": {"clear": true}}));
        assert_eq!(cleared["webPushEnabled"], false);
        assert_eq!(cleared["applicationServerKey"], Value::Null);
        assert_eq!(cleared["vapidSource"], "settings");
        // A real delete of the revoked secret: the slot is rewritten without the
        // triple, so no ciphertext of the private key or its subject is left for
        // an older revision to hand back. Bark was not named by this request, so
        // it is kept — clearing Web Push must not silently revoke Bark.
        assert_eq!(slot_ciphertexts(c).len(), 1, "one row: the Bark pair only");
        let stored = persist::read(c).unwrap();
        assert!(stored.vapid.is_none(), "nothing left to decrypt");
        assert!(stored.bark.is_some(), "clearing VAPID must not clear Bark");
        for ciphertext in slot_ciphertexts(c) {
            let rendered = String::from_utf8_lossy(&ciphertext).to_string();
            for secret in [private.as_str(), public.as_str(), "push@example.com"] {
                assert!(!rendered.contains(secret), "a revoked secret survived");
            }
        }
        assert_eq!(super::vapid_keys(), None);
        assert_eq!(super::vapid_subject(), None);
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key"),
            "the untouched Bark channel is still there"
        );
        // VAPID can also be revoked while the Bark channel is re-stated in the
        // same request: the sealed slot still keeps exactly the Bark pair.
        reset();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY},
                   "vapid": {"clear": true}}),
        );
        assert_eq!(slot_ciphertexts(c).len(), 1, "one row: the Bark pair only");
        let stored = persist::read(c).unwrap();
        assert!(stored.vapid.is_none());
        assert!(stored.bark.is_some(), "clearing VAPID must not clear Bark");
        for ciphertext in slot_ciphertexts(c) {
            let rendered = String::from_utf8_lossy(&ciphertext).to_string();
            for secret in [private.as_str(), public.as_str(), "push@example.com", KEY] {
                assert!(!rendered.contains(secret), "a secret reached the table");
            }
        }
        assert_eq!(super::vapid_keys(), None);
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key")
        );
        // Clearing the remaining channel leaves the slot really empty.
        call(c, "push.config.save", json!({"bark": {"server": null}}));
        assert!(slot_ciphertexts(c).is_empty(), "the slot is gone");
        assert!(persist::read(c).unwrap().bark.is_none());
        reset();
        let after = call(c, "push.status.get", json!({}));
        assert_eq!(after["webPushEnabled"], false);
        assert_eq!(after["applicationServerKey"], Value::Null);
        assert_eq!(after["bark"]["keyConfigured"], false);
        assert_eq!(super::vapid_keys(), None);
        assert_eq!(
            call(c, "push.test.send", json!({}))["detail"],
            "push_not_configured"
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The host-key entry mints a real P-256 VAPID triple and seals the private
    // half into the same encrypted slot, keeping Bark. Only the public key and the
    // state are answered; the private key and the subject have no read path.
    #[test]
    #[allow(clippy::single_element_loop)]
    fn generating_a_vapid_triple_seals_only_the_private_half_and_answers_the_public_one() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        let before = slot_ciphertexts(c);
        assert_eq!(before.len(), 1, "the Bark pair is sealed first");

        let generated = call(c, "push.config.generateVapid", json!({}));
        // The answer is state: an enabled Web Push, a real public key, the two
        // facts about this gesture, and no secret at all.
        assert_eq!(generated["webPushEnabled"], true);
        assert_eq!(generated["regenerated"], false, "nothing was stored yet");
        assert_eq!(generated["resubscribeRequired"], false);
        assert_eq!(generated["keyManagementAllowed"], true);
        assert_eq!(generated["vapidSource"], "settings");
        let public = generated["applicationServerKey"]
            .as_str()
            .expect("the public key is answered")
            .to_owned();
        // A real P-256 uncompressed point in base64url: 65 bytes → 87 characters,
        // whose first sextet is always 'B' (0x04 >> 2). The second character is
        // the top bits of the x coordinate and is therefore not fixed.
        assert_eq!(public.len(), 87, "an uncompressed P-256 public key");
        assert!(public.starts_with('B'), "0x04 is the uncompressed tag");
        // The generated triple is signable, exactly like an operator's.
        let (stored_public, stored_private) = super::vapid_keys().expect("Web Push is enabled");
        assert_eq!(stored_public, public);
        assert!(
            rovai_core::push_delivery::VapidKeys::parse(
                &stored_private,
                &stored_public,
                &super::vapid_subject().expect("a subject is sealed with the pair"),
            )
            .is_ok(),
            "the generated pair can sign"
        );

        // Purge-and-replace over the same slot: one row still, now holding the
        // Bark pair *and* the generated triple, with no plaintext of any secret.
        let after = slot_ciphertexts(c);
        assert_eq!(after.len(), 1, "one sealed configuration");
        assert_ne!(before, after, "the slot was rewritten, not appended to");
        let subject = super::vapid_subject().unwrap();
        for ciphertext in &after {
            let rendered = String::from_utf8_lossy(ciphertext).to_string();
            for secret in [
                KEY,
                stored_private.as_str(),
                public.as_str(),
                subject.as_str(),
            ] {
                assert!(!rendered.contains(secret), "a secret reached the table");
            }
        }
        // Bark survived the gesture.
        let stored = persist::read(c).unwrap();
        assert!(
            stored.bark.is_some(),
            "generating VAPID must not clear Bark"
        );
        assert!(stored.vapid.is_some(), "the generated triple is sealed");
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key")
        );
        // No answer, and no Debug rendering of the surface, spells the private key
        // or the subject out.
        for answer in [&generated] {
            let text = answer.to_string();
            assert!(
                !text.contains(&stored_private),
                "the private key must never be answered: {text}"
            );
            assert!(
                !text.contains(&subject),
                "the subject must never be answered: {text}"
            );
        }
        // The generated triple is what a delivery round signs with.
        let inputs = super::delivery_inputs_with(|_: &str| None);
        assert_eq!(inputs.vapid_public.as_deref(), Some(public.as_str()));
        assert_eq!(
            inputs.vapid_private.as_deref(),
            Some(stored_private.as_str())
        );
        assert_eq!(inputs.vapid_subject.as_deref(), Some(subject.as_str()));
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The generated triple is a *server-saved* copy: it survives a restart that has
    // no operator environment, and clearing it removes the ciphertext for good.
    #[test]
    fn a_generated_triple_survives_a_restart_and_its_ciphertext_is_gone_after_a_clear() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let generated = call(c, "push.config.generateVapid", json!({}));
        let public = generated["applicationServerKey"]
            .as_str()
            .unwrap()
            .to_owned();
        let private = super::vapid_keys().expect("enabled").1;
        let subject = super::vapid_subject().expect("sealed");
        assert_eq!(slot_ciphertexts(c).len(), 1);

        // Restart: drop the process-local surface and let the slot answer.
        reset();
        assert_eq!(super::vapid_keys(), None, "memory really was dropped");
        let status = call(c, "push.status.get", json!({}));
        assert_eq!(status["webPushEnabled"], true);
        assert_eq!(status["applicationServerKey"], public);
        assert_eq!(status["vapidStored"], true);
        assert_eq!(status["vapidSource"], "settings");
        assert_eq!(super::vapid_keys(), Some((public.clone(), private.clone())));
        assert_eq!(super::vapid_subject().as_deref(), Some(subject.as_str()));
        let sealed = slot_ciphertexts(c);
        assert_eq!(sealed.len(), 1, "the triple is sealed before the clear");

        // Clearing really deletes the ciphertext of the old triple, so it can never
        // be decrypted back — not even by another restart over the same database.
        let cleared = call(c, "push.config.save", json!({"vapid": {"clear": true}}));
        assert_eq!(cleared["webPushEnabled"], false);
        assert_eq!(cleared["applicationServerKey"], Value::Null);
        assert_eq!(cleared["vapidStored"], false);
        let remaining = slot_ciphertexts(c);
        assert!(remaining.is_empty(), "the slot is really empty");
        for stale in &sealed {
            assert!(
                !remaining.contains(stale),
                "the cleared ciphertext still exists"
            );
        }
        assert_eq!(super::vapid_keys(), None);
        assert_eq!(super::vapid_subject(), None);
        // Reviving the surface from the slot alone yields nothing to decrypt.
        reset();
        assert_eq!(
            super::vapid_keys(),
            None,
            "the cleared key is not recoverable"
        );
        assert_eq!(super::vapid_subject(), None);
        reset();
        let after = call(c, "push.status.get", json!({}));
        assert_eq!(after["webPushEnabled"], false);
        assert_eq!(after["applicationServerKey"], Value::Null);
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Regenerating is a real rotation, never a no-op: the public key changes, the
    // answer says devices must subscribe again, and the previous ciphertext is
    // replaced rather than left as an older revision.
    #[test]
    fn regenerating_replaces_the_pair_and_reports_that_devices_must_resubscribe() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let first = call(c, "push.config.generateVapid", json!({}));
        let first_public = first["applicationServerKey"].as_str().unwrap().to_owned();
        let first_private = super::vapid_keys().unwrap().1;
        let before = slot_ciphertexts(c);
        assert_eq!(first["regenerated"], false);

        let second = call(c, "push.config.generateVapid", json!({}));
        let second_public = second["applicationServerKey"].as_str().unwrap().to_owned();
        let second_private = super::vapid_keys().unwrap().1;
        // A different pair, not the same key handed back.
        assert_ne!(first_public, second_public, "the public key really changed");
        assert_ne!(
            first_private, second_private,
            "the private key really changed"
        );
        // Regeneration is stated as such, not as "nothing to do".
        assert_eq!(second["regenerated"], true);
        assert_eq!(second["resubscribeRequired"], true);
        assert_eq!(second["webPushEnabled"], true);
        assert_eq!(second["applicationServerKey"], second_public);
        assert_eq!(second["vapidStored"], true);

        // One row, rewritten: the previous revision's ciphertext is gone for good.
        // A row is replaced rather than a second revision being appended, so the
        // old ciphertext is not merely unused — it no longer exists to be revived.
        let after = slot_ciphertexts(c);
        assert_eq!(after.len(), 1, "no second revision was appended");
        assert_ne!(before, after, "the old revision was replaced");
        for stale in &before {
            assert!(
                !after.contains(stale),
                "the previous revision's ciphertext still exists"
            );
        }
        // Rebuilding the surface from the slot alone answers only the new pair, so
        // nothing in the stored copy can decrypt back to the replaced one.
        reset();
        let restored = call(c, "push.status.get", json!({}));
        assert_eq!(restored["applicationServerKey"], second_public);
        assert_eq!(
            super::vapid_keys(),
            Some((second_public.clone(), second_private.clone())),
            "the slot holds the new pair and nothing else"
        );
        assert_ne!(
            super::vapid_keys().map(|(_, private)| private),
            Some(first_private),
            "the replaced private key is not recoverable from the slot"
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Only the local owner mints the Host's own key pair: a non-owner is refused
    // before anything is generated, sealed, answered or read back.
    #[test]
    fn only_the_owner_may_generate_the_host_key_pair() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        // Nothing stored yet: a non-owner minting one is still refused.
        let refused = try_as_member("push.config.generateVapid", json!({}), c)
            .expect_err("a non-owner must be refused");
        assert!(
            format!("{refused:#}").contains("只有本机主人可以生成推送密钥"),
            "{refused:#}"
        );
        assert!(
            slot_ciphertexts(c).is_empty(),
            "a refused gesture writes nothing"
        );
        assert_eq!(super::vapid_keys(), None);
        // A non-owner cannot rotate an existing pair either: the owner's key stays.
        let owner = call(c, "push.config.generateVapid", json!({}));
        let owner_public = owner["applicationServerKey"].as_str().unwrap().to_owned();
        let owner_private = super::vapid_keys().unwrap().1;
        let sealed = slot_ciphertexts(c);
        let refused = try_as_member("push.config.generateVapid", json!({}), c)
            .expect_err("a non-owner must be refused");
        assert!(
            format!("{refused:#}").contains("只有本机主人"),
            "{refused:#}"
        );
        assert_eq!(
            slot_ciphertexts(c),
            sealed,
            "the sealed copy was not touched"
        );
        assert_eq!(
            super::vapid_keys(),
            Some((owner_public, owner_private)),
            "the rotated pair is unchanged"
        );
        // The status read still works for a member, but it does not offer the
        // gesture: the authority flag is answered from the same owner判定.
        let member_status = call_as_member(c, "push.status.get", json!({}));
        assert_eq!(member_status["keyManagementAllowed"], false);
        let owner_status = call(c, "push.status.get", json!({}));
        assert_eq!(owner_status["keyManagementAllowed"], true);
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // A complete operator environment still wins, but the generated triple is a
    // server-saved copy: the answer reports the environment honestly through
    // `vapidSource` and the own copy answers once the variables are gone.
    #[test]
    fn a_generated_triple_is_a_stored_copy_below_a_complete_environment() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let generated = call(c, "push.config.generateVapid", json!({}));
        let own_public = generated["applicationServerKey"]
            .as_str()
            .unwrap()
            .to_owned();
        let own_private = super::vapid_keys().unwrap().1;

        // The operator's complete triple answers while it is set.
        let (operator_private, operator_public) = vapid_material();
        let operator = |name: &str| match name {
            n if n == super::VAPID_PUBLIC_ENV => Some(operator_public.clone()),
            n if n == super::VAPID_PRIVATE_ENV => Some(operator_private.clone()),
            n if n == super::VAPID_SUBJECT_ENV => Some("mailto:operator@example.com".to_string()),
            _ => None,
        };
        assert_eq!(super::vapid_source(operator), "env");
        assert_eq!(
            super::vapid_material_with(operator).map(|material| material.public),
            Some(operator_public.clone())
        );
        // Regenerating while the environment is complete is still a real write: the
        // own stored copy becomes a new pair, so it answers after the environment
        // goes away instead of the old one coming back.
        let regenerated = call(c, "push.config.generateVapid", json!({}));
        assert_eq!(regenerated["regenerated"], true);
        assert_eq!(regenerated["resubscribeRequired"], true);
        let new_public = regenerated["applicationServerKey"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(new_public, own_public);
        assert_eq!(slot_ciphertexts(c).len(), 1);
        // With the variables unset, the freshly generated copy answers — not the
        // previously stored pair.
        let empty = |_: &str| None;
        assert_eq!(super::vapid_source(empty), "settings");
        assert_eq!(
            super::vapid_material_with(empty).map(|material| material.public),
            Some(new_public.clone())
        );
        let stored = super::vapid_keys().unwrap();
        assert_eq!(stored.0, new_public);
        assert_ne!(stored.1, own_private, "the stored private key also moved");
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Blocker guard: clearing *only* VAPID must keep the Bark channel, both in
    // the sealed slot and after a restart. `{"vapid": {"clear": true}}` names no
    // Bark patch at all, and an absent patch means "keep", not "clear" — the
    // earlier behaviour that deleted the whole slot silently revoked Bark too.
    #[test]
    fn clearing_only_vapid_keeps_the_persisted_bark_channel() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, public) = vapid_material();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        super::locked().vapid = Some(super::VapidSecret {
            public: public.clone(),
            private: private.clone(),
            subject: "mailto:push@example.com".to_string(),
        });
        persist::store(c, &persist::current_values()).unwrap();
        // Both channels really are persisted before the clear.
        let before = slot_ciphertexts(c);
        assert_eq!(before.len(), 1);
        assert!(persist::read(c).unwrap().bark.is_some());
        assert!(persist::read(c).unwrap().vapid.is_some());

        // Clear VAPID and nothing else.
        let cleared = call(c, "push.config.save", json!({"vapid": {"clear": true}}));
        assert_eq!(cleared["webPushEnabled"], false);
        assert_eq!(cleared["applicationServerKey"], Value::Null);
        assert_eq!(cleared["bark"]["server"], "https://bark.example.test");
        assert_eq!(cleared["bark"]["keyConfigured"], true);

        // The slot now holds exactly one row: the Bark pair. No ciphertext of the
        // revoked VAPID triple (or its subject) is left for an older revision to
        // hand back.
        let after = slot_ciphertexts(c);
        assert_eq!(after.len(), 1, "the slot was rewritten, not emptied");
        assert_ne!(before, after, "the old revision really was replaced");
        for ciphertext in &after {
            let rendered = String::from_utf8_lossy(ciphertext).to_string();
            for secret in [private.as_str(), public.as_str(), "push@example.com"] {
                assert!(!rendered.contains(secret), "a revoked secret survived");
            }
            assert!(
                !rendered.contains(KEY),
                "the kept Bark key is sealed, not plaintext"
            );
        }
        let stored = persist::read(c).unwrap();
        assert!(stored.vapid.is_none(), "VAPID must not come back");
        assert!(stored.bark.is_some(), "Bark must survive the VAPID clear");

        // A restart (drop the process-local surface, then the round's sync) sees
        // exactly that: Bark still a channel, VAPID gone.
        reset();
        assert_eq!(bark_link(), None, "memory really was dropped");
        assert_eq!(super::vapid_keys(), None);
        persist::sync(c).unwrap();
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key"),
            "the persisted Bark pair must still deliver after a restart"
        );
        assert_eq!(super::vapid_keys(), None, "Web Push stays revoked");
        assert_eq!(super::vapid_subject(), None);
        let status = call(c, "push.status.get", json!({}));
        assert_eq!(status["bark"]["server"], "https://bark.example.test");
        assert_eq!(status["bark"]["keyConfigured"], true);
        assert_eq!(status["webPushEnabled"], false);
        // The delivery round builds its inputs from the recovered Bark link only.
        let inputs = super::delivery_inputs_with(|_: &str| None);
        assert_eq!(
            inputs.bark_link.as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key")
        );
        assert_eq!(inputs.vapid_public, None);
        assert_eq!(inputs.vapid_private, None);
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The mirror image: clearing *only* Bark must keep the persisted VAPID triple,
    // so Web Push keeps working for a browser that is already subscribed.
    #[test]
    fn clearing_only_bark_keeps_the_persisted_vapid_triple() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, public) = vapid_material();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        super::locked().vapid = Some(super::VapidSecret {
            public: public.clone(),
            private: private.clone(),
            subject: "mailto:push@example.com".to_string(),
        });
        persist::store(c, &persist::current_values()).unwrap();
        let before = slot_ciphertexts(c);

        let cleared = call(c, "push.config.save", json!({"bark": {"server": null}}));
        assert_eq!(cleared["bark"]["server"], Value::Null);
        assert_eq!(cleared["bark"]["keyConfigured"], false);
        assert_eq!(cleared["webPushEnabled"], true);
        assert_eq!(cleared["applicationServerKey"], public);
        // One row again: the VAPID triple, with no ciphertext of the revoked key.
        let after = slot_ciphertexts(c);
        assert_eq!(after.len(), 1);
        assert_ne!(before, after);
        for ciphertext in &after {
            let rendered = String::from_utf8_lossy(ciphertext).to_string();
            assert!(!rendered.contains(KEY), "the revoked Bark key survived");
        }
        let stored = persist::read(c).unwrap();
        assert!(stored.bark.is_none(), "Bark must not come back");
        assert!(stored.vapid.is_some(), "the VAPID triple must survive");

        // Restart, then a sync round: VAPID is a channel, Bark is not.
        reset();
        assert_eq!(super::vapid_keys(), None);
        persist::sync(c).unwrap();
        assert_eq!(bark_link(), None);
        assert_eq!(super::vapid_keys(), Some((public.clone(), private.clone())));
        assert_eq!(
            super::vapid_subject().as_deref(),
            Some("mailto:push@example.com")
        );
        let status = call(c, "push.status.get", json!({}));
        assert_eq!(status["bark"]["keyConfigured"], false);
        assert_eq!(status["webPushEnabled"], true);
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // A complete operator environment is a run-time override, and clearing the
    // saved channel cannot remove it. The answer says so (`source: "env"`, with
    // no server echoed) instead of claiming the channel is gone, and the deletion
    // is still real: with the variables unset, nothing comes back.
    #[test]
    fn clearing_a_channel_while_the_environment_is_complete_keeps_the_override() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, public) = vapid_material();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        super::locked().vapid = Some(super::VapidSecret {
            public: public.clone(),
            private: private.clone(),
            subject: "mailto:push@example.com".to_string(),
        });
        persist::store(c, &persist::current_values()).unwrap();
        let operator = |name: &str| match name {
            n if n == super::BARK_URL_ENV => Some("https://operator.example.test".to_string()),
            n if n == super::BARK_KEY_ENV => Some("Operatorkey123".to_string()),
            n if n == super::VAPID_PUBLIC_ENV => Some(public.clone()),
            n if n == super::VAPID_PRIVATE_ENV => Some(private.clone()),
            n if n == super::VAPID_SUBJECT_ENV => Some("mailto:operator@example.com".to_string()),
            _ => None,
        };
        // Both layers really answer `env` before anything is cleared.
        assert_eq!(super::bark_source(operator), "env");
        assert_eq!(super::vapid_source(operator), "env");

        // The clear still deletes the slot; the environment keeps winning.
        call(c, "push.config.save", json!({"bark": {"server": null}}));
        call(c, "push.config.save", json!({"vapid": {"clear": true}}));
        assert!(slot_ciphertexts(c).is_empty());
        assert_eq!(
            super::bark_link_with(operator).as_deref(),
            Some("https://operator.example.test/push?device_key=Operatorkey123")
        );
        assert_eq!(
            super::vapid_material_with(operator).map(|material| material.public),
            Some(public.clone())
        );
        // Without the override there is nothing left: the revocation held.
        let empty = |_: &str| None;
        assert_eq!(super::bark_link_with(empty), None);
        assert_eq!(super::vapid_material_with(empty).map(|m| m.public), None);
        // A partial environment is not an override, so the answer is `settings`.
        let partial = |name: &str| match name {
            n if n == super::BARK_URL_ENV => Some("https://operator.example.test".to_string()),
            _ => None,
        };
        assert_eq!(super::bark_source(partial), "settings");
        assert_eq!(super::vapid_source(partial), "settings");
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The delivery round only reads the slot. With `ROVAI_PUSH_*` set and nothing
    // saved, a complete environment must not be written back: otherwise the next
    // round would resurrect a channel the user just cleared.
    #[test]
    fn a_delivery_round_never_writes_the_environment_into_the_slot() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, public) = vapid_material();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        super::locked().vapid = Some(super::VapidSecret {
            public: public.clone(),
            private: private.clone(),
            subject: "mailto:push@example.com".to_string(),
        });
        persist::store(c, &persist::current_values()).unwrap();
        let before = slot_ciphertexts(c);
        assert_eq!(before.len(), 1);
        // What `delivery_sync` does every round.
        persist::sync(c).unwrap();
        assert_eq!(
            slot_ciphertexts(c),
            before,
            "a read round must not add a revision"
        );
        // What the previous implementation also did, and must not: seal the
        // operator's environment over the user's own decision. The production
        // reader answers the operator's link — no surface copy is needed for it
        // to win — and the slot is still untouched.
        let operator = |name: &str| match name {
            n if n == super::BARK_URL_ENV => Some("https://operator.example.test".to_string()),
            n if n == super::BARK_KEY_ENV => Some("Operatorkey123".to_string()),
            _ => None,
        };
        assert_eq!(
            super::bark_link_with(operator).as_deref(),
            Some("https://operator.example.test/push?device_key=Operatorkey123")
        );
        assert_eq!(super::bark_source(operator), "env");
        assert_eq!(
            slot_ciphertexts(c),
            before,
            "answering an environment never persists it"
        );
        // The user clears both channels; the environment keeps winning for this
        // process, and nothing is written back to undo the clear.
        call(c, "push.config.save", json!({"bark": {"server": null}}));
        call(c, "push.config.save", json!({"vapid": {"clear": true}}));
        assert!(slot_ciphertexts(c).is_empty());
        persist::sync(c).unwrap();
        assert_eq!(
            super::bark_link_with(operator).as_deref(),
            Some("https://operator.example.test/push?device_key=Operatorkey123")
        );
        assert!(
            slot_ciphertexts(c).is_empty(),
            "the cleared slot must stay cleared"
        );
        // Restart without the variables: the revocation is what a restart sees.
        reset();
        let after = call(c, "push.status.get", json!({}));
        assert_eq!(after["bark"]["keyConfigured"], false);
        assert_eq!(after["bark"]["source"], "settings");
        assert_eq!(after["webPushEnabled"], false);
        assert_eq!(super::vapid_keys(), None);
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // A half-written VAPID slot is not a channel: the triple is all or nothing,
    // exactly like the environment.
    #[test]
    fn a_partial_persisted_vapid_triple_never_enables_web_push() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (_, public) = vapid_material();
        let mut values = std::collections::BTreeMap::new();
        values.insert(persist::VAPID_PUBLIC.to_string(), public);
        values.insert(
            persist::VAPID_SUBJECT.to_string(),
            "mailto:push@example.com".to_string(),
        );
        super::common_slot::slot_replace(c, persist::SLOT, &values).unwrap();
        reset();
        let status = call(c, "push.status.get", json!({}));
        assert_eq!(status["webPushEnabled"], false);
        assert_eq!(status["applicationServerKey"], Value::Null);
        assert_eq!(super::vapid_keys(), None);
        assert!(super::vapid_subject().is_none());
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // A stored triple that is complete but cannot sign (a public key from a
    // different pair, or a subject the sender rejects) is worth nothing: the slot
    // read drops it instead of handing the worker a channel that fails every
    // request.
    #[test]
    fn a_stored_vapid_triple_that_cannot_sign_is_ignored() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, _) = vapid_material();
        let (_, other_public) = vapid_material();
        for (public, private_value, subject) in [
            // Public key belongs to another pair.
            (
                other_public.clone(),
                private.clone(),
                "mailto:push@example.com".to_string(),
            ),
            // A subject the sender refuses.
            (String::new(), private.clone(), "not-a-subject".to_string()),
            // A private key that is not a P-256 scalar.
            (
                other_public.clone(),
                "not-a-key".to_string(),
                "mailto:push@example.com".to_string(),
            ),
        ] {
            reset();
            let mut values = std::collections::BTreeMap::new();
            if !public.is_empty() {
                values.insert(persist::VAPID_PUBLIC.to_string(), public.clone());
            }
            values.insert(persist::VAPID_PRIVATE.to_string(), private_value);
            values.insert(persist::VAPID_SUBJECT.to_string(), subject);
            super::common_slot::slot_replace(c, persist::SLOT, &values).unwrap();
            assert!(
                persist::read(c).unwrap().vapid.is_none(),
                "an unparsable triple is not stored material"
            );
            assert_eq!(super::vapid_keys(), None);
            let status = call(c, "push.status.get", json!({}));
            assert_eq!(status["webPushEnabled"], false);
            assert_eq!(status["applicationServerKey"], Value::Null);
        }
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // A complete operator triple is validated by the production reader on every
    // round: a typo must never become a channel that can never sign — and it must
    // certainly not be frozen into the slot.
    #[test]
    fn an_unsignable_vapid_environment_is_never_used() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, _) = vapid_material();
        let (_, other_public) = vapid_material();
        let operator = |public: &str, private: &str, subject: &str| {
            let values: std::collections::BTreeMap<&'static str, String> = [
                (super::VAPID_PUBLIC_ENV, public.to_string()),
                (super::VAPID_PRIVATE_ENV, private.to_string()),
                (super::VAPID_SUBJECT_ENV, subject.to_string()),
            ]
            .into_iter()
            .collect();
            move |name: &str| values.get(name).cloned()
        };
        for (public, private_value, subject) in [
            // Complete but the pair does not match.
            (
                other_public.as_str(),
                private.as_str(),
                "mailto:push@example.com",
            ),
            // Complete but the subject is refused.
            (other_public.as_str(), private.as_str(), "not-a-subject"),
            // Complete but the private key is not a scalar.
            (
                other_public.as_str(),
                "not-a-key",
                "mailto:push@example.com",
            ),
        ] {
            reset();
            let inputs = operator(public, private_value, subject);
            // A complete-but-unusable triple is *shape*-complete, so the reader
            // answers it and the sender refuses to sign: `VapidKeys::parse` is the
            // production gate that keeps a typo from becoming a channel.
            let material = super::vapid_material_with(&inputs)
                .expect("three variables are one complete shape");
            assert!(
                rovai_core::push_delivery::VapidKeys::parse(
                    &material.private,
                    &material.public,
                    &material.subject,
                )
                .is_err(),
                "an unusable triple must not be able to sign"
            );
            assert_eq!(
                super::delivery_inputs_with(&inputs).vapid_public.as_deref(),
                Some(public),
                "the sender is given the operator's triple verbatim, not a repaired one"
            );
            // The operator's environment is never sealed, so an unusable one
            // writes nothing at all: there is no copy of it to clean up later.
            assert!(slot_ciphertexts(c).is_empty(), "nothing was written");
            assert!(persist::read(c).unwrap().vapid.is_none());
            assert_eq!(super::vapid_keys(), None);
        }
        // The same environment in a signable shape is answered by the production
        // reader only: nothing is sealed behind the user's back.
        let (private, public) = vapid_material();
        let good = operator(&public, &private, "mailto:push@example.com");
        assert_eq!(
            super::vapid_material_with(&good).map(|material| (material.public, material.private)),
            Some((public.clone(), private.clone()))
        );
        assert!(
            slot_ciphertexts(c).is_empty(),
            "the environment is not sealed"
        );
        assert!(persist::read(c).unwrap().vapid.is_none());
        // The same reader answers it as the round's material, so the operator's
        // triple really reaches the sender without becoming stored state.
        assert_eq!(
            super::delivery_inputs_with(&good).vapid_public.as_deref(),
            Some(public.as_str())
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The production readers answer a complete operator environment for the round,
    // but it is never sealed: a link that already embeds its device key and a
    // half-exported VAPID triple are not channels either.
    #[test]
    fn only_a_complete_environment_is_used_and_none_of_it_is_persisted() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, public) = vapid_material();
        // One fixture environment per case, so no test mutates the process.
        let environment = |bark_url: Option<&str>,
                           bark_key: Option<&str>,
                           public: Option<&str>,
                           private: Option<&str>,
                           subject: Option<&str>| {
            let mut values = std::collections::BTreeMap::new();
            for (name, value) in [
                (super::BARK_URL_ENV, bark_url),
                (super::BARK_KEY_ENV, bark_key),
                (super::VAPID_PUBLIC_ENV, public),
                (super::VAPID_PRIVATE_ENV, private),
                (super::VAPID_SUBJECT_ENV, subject),
            ] {
                if let Some(value) = value {
                    values.insert(name.to_string(), value.to_string());
                }
            }
            move |name: &str| values.get(name).cloned()
        };

        let complete = environment(
            Some("https://bark.example.test"),
            Some(KEY),
            Some(&public),
            Some(&private),
            Some("mailto:push@example.com"),
        );
        // The environment is a run-time override: the production readers answer
        // it while it is set…
        assert_eq!(
            super::bark_link_with(&complete).as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key")
        );
        assert_eq!(
            super::vapid_material_with(&complete).map(|material| (
                material.public,
                material.private,
                material.subject
            )),
            Some((
                public.clone(),
                private.clone(),
                "mailto:push@example.com".to_string()
            ))
        );
        // …and leaves nothing behind in the slot. A restart without the variables
        // therefore has no channel, which is exactly what makes it revocable.
        assert!(
            slot_ciphertexts(c).is_empty(),
            "the environment is not sealed"
        );
        let empty = environment(None, None, None, None, None);
        reset();
        assert_eq!(super::bark_link_with(&empty), None);
        assert_eq!(super::vapid_material_with(&empty).map(|m| m.public), None);

        // A partially exported VAPID triple is not material and writes nothing.
        let partial = environment(None, None, Some(&public), None, None);
        assert_eq!(super::vapid_material_with(&partial).map(|m| m.public), None);
        assert_eq!(super::vapid_source(&partial), "settings");
        assert!(slot_ciphertexts(c).is_empty());

        // A Bark link that embeds its key in the query *is* complete: it is
        // parsed and split rather than rejected.
        reset();
        let embedded = environment(
            Some("https://bark.example.test/push?device_key=AbCdEf123456"),
            None,
            None,
            None,
            None,
        );
        assert_eq!(
            super::bark_link_with(&embedded).as_deref(),
            Some("https://bark.example.test/push?device_key=AbCdEf123456")
        );
        assert_eq!(super::bark_source(&embedded), "env");

        // A URL plus a key variable is composed and then parsed the same way.
        reset();
        let composed = environment(
            Some("https://composed.example.test/bark"),
            Some(KEY),
            None,
            None,
            None,
        );
        assert_eq!(
            super::bark_link_with(&composed).as_deref(),
            Some("https://composed.example.test/bark/push?device_key=fixture-bark-device-key")
        );
        assert_eq!(super::bark_source(&composed), "env");

        // A server without its key is not a pair either: the link is answered as
        // the operator wrote it, but it is not a channel and nothing is sealed.
        let orphan_server = environment(Some("https://bark.example.test"), None, None, None, None);
        assert_eq!(
            super::bark_link_with(&orphan_server).as_deref(),
            Some("https://bark.example.test")
        );
        assert_eq!(super::bark_source(&orphan_server), "settings");
        assert_eq!(super::vapid_source(&orphan_server), "settings");
        assert!(slot_ciphertexts(c).is_empty(), "nothing was ever written");
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // The operator still owns the channel: an environment value wins over a slot
    // that says something else.
    #[test]
    fn the_environment_wins_over_the_persisted_fallback() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        // Nothing in memory and nothing in the environment: the slot answers.
        reset();
        let empty = |_: &str| None;
        assert_eq!(super::bark_link_with(empty), None);
        call(c, "push.status.get", json!({}));
        assert_eq!(
            super::bark_link_with(empty).as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key")
        );
        // Now an operator environment turns up and must win over that slot.
        let (private, public) = vapid_material();
        let operator = |name: &str| match name {
            n if n == super::BARK_URL_ENV => Some("https://operator.example.test".to_string()),
            n if n == super::BARK_KEY_ENV => Some("Operatorkey123".to_string()),
            n if n == super::VAPID_PUBLIC_ENV => Some(public.clone()),
            n if n == super::VAPID_PRIVATE_ENV => Some(private.clone()),
            n if n == super::VAPID_SUBJECT_ENV => Some("mailto:operator@example.com".to_string()),
            _ => None,
        };
        assert_eq!(
            super::bark_link_with(operator).as_deref(),
            Some("https://operator.example.test/push?device_key=Operatorkey123")
        );
        assert_eq!(
            super::vapid_material_with(operator)
                .map(|material| (material.public, material.private)),
            Some((public.clone(), private.clone()))
        );
        assert_eq!(
            super::vapid_material_with(operator).map(|material| material.subject),
            Some("mailto:operator@example.com".to_string())
        );
        // One round's inputs carry the operator's channel, not the stored one.
        let inputs = super::delivery_inputs_with(operator);
        assert_eq!(
            inputs.bark_link.as_deref(),
            Some("https://operator.example.test/push?device_key=Operatorkey123")
        );
        assert_eq!(inputs.vapid_public.as_deref(), Some(public.as_str()));
        assert_eq!(
            inputs.vapid_subject.as_deref(),
            Some("mailto:operator@example.com")
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // An operator link is never echoed back as a server, whatever the slot says.
    #[test]
    fn an_operator_link_is_never_echoed_back_as_a_server() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        call(
            c,
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        let operator = |name: &str| match name {
            n if n == super::BARK_URL_ENV => Some("https://operator.example.test".to_string()),
            n if n == super::BARK_KEY_ENV => Some("Operatorkey123".to_string()),
            _ => None,
        };
        assert_eq!(super::bark_server(operator), None);
        assert_eq!(
            super::bark_server(|_: &str| None).as_deref(),
            Some("https://bark.example.test"),
            "a server recovered from the slot is answered like any stored server"
        );
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// One fixture environment per case, so no test mutates the process.
    fn environment(
        bark_url: Option<&str>,
        bark_key: Option<&str>,
    ) -> impl Fn(&str) -> Option<String> {
        let values: std::collections::BTreeMap<&'static str, String> = [
            (super::BARK_URL_ENV, bark_url),
            (super::BARK_KEY_ENV, bark_key),
        ]
        .into_iter()
        .filter_map(|(name, value)| Some((name, value?.to_string())))
        .collect();
        move |name: &str| values.get(name).cloned()
    }

    // The Bark app hands out one complete link, so an operator that exports that
    // link alone is a complete channel. It is a run-time channel: it delivers
    // while the variable is set and is deliberately not copied into the slot, so
    // unsetting it really turns the channel off.
    #[test]
    fn a_complete_bark_link_from_the_environment_is_used_but_never_sealed() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        // An operator link is passed through verbatim: it is the operator's own
        // value and already carries the key, so nothing is rewritten either.
        for link in [
            // Key in the path, the shape the app copies first.
            "https://api.day.app/AbCdEf123456",
            // Key in the query, with a self-hosted prefix.
            "https://bark.example.test/bark/push?device_key=AbCdEf123456",
        ] {
            reset();
            let operator = environment(Some(link), None);
            assert_eq!(
                super::bark_link_with(&operator).as_deref(),
                Some(link),
                "{link} is a complete channel"
            );
            assert_eq!(super::bark_source(&operator), "env", "{link}");
            assert_eq!(
                super::delivery_inputs_with(&operator).bark_link.as_deref(),
                Some(link),
                "{link}"
            );
            // Nothing was written, so there is no ciphertext to leak or to revive.
            assert!(slot_ciphertexts(c).is_empty(), "{link}");
            // The surface copy is not what the sender reads, so no channel is
            // kept: an empty environment really means "not configured".
            let none: super::persist::Values = std::collections::BTreeMap::new();
            assert_eq!(
                persist::values(None, None),
                none,
                "no channel is sealed for {link}"
            );
        }
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // A server without its key is not a channel, so nothing is answered.
    #[test]
    fn a_bare_bark_server_environment_is_not_a_channel() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let operator = environment(Some("https://bark.example.test"), None);
        // The reader answers the bare link verbatim (it is what the operator set),
        // but it is not a *channel*: no key travels with it, so the source stays
        // `settings` and the section is told nothing was adopted.
        assert_eq!(
            super::bark_link_with(&operator).as_deref(),
            Some("https://bark.example.test")
        );
        assert_eq!(super::bark_source(&operator), "settings");
        assert!(slot_ciphertexts(c).is_empty(), "nothing was written");
        assert_eq!(super::bark_link_with(environment(None, None)), None);
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    // A partial environment triple is not a pool to draw from: the encrypted slot
    // supplies the whole material or the round has no Web Push at all. Mixing an
    // environment value with a stored one would produce a pair that cannot sign.
    #[test]
    fn a_partial_vapid_environment_never_mixes_with_the_persisted_triple() {
        let _case = case();
        let (database, root) = database();
        let c = database.connection();
        let (private, public) = vapid_material();
        super::locked().vapid = Some(super::VapidSecret {
            public: public.clone(),
            private: private.clone(),
            subject: "mailto:stored@example.com".to_string(),
        });
        persist::store(c, &persist::current_values()).unwrap();
        reset();
        let status = call(c, "push.status.get", json!({}));
        assert_eq!(status["webPushEnabled"], true);
        assert_eq!(status["applicationServerKey"], public);

        // Only one or two of the three are exported: the slot is complete, but
        // pairing an environment value with stored ones would still be a mix.
        let (other_private, other_public) = vapid_material();
        let cases: Vec<(Option<&str>, Option<&str>, Option<&str>)> = vec![
            (Some(&other_public), None, None),
            (None, Some(&other_private), None),
            (None, None, Some("mailto:operator@example.com")),
            (Some(&other_public), Some(&other_private), None),
        ];
        for (public_value, private_value, subject_value) in cases {
            let partial = |name: &str| match name {
                n if n == super::VAPID_PUBLIC_ENV => public_value.map(str::to_string),
                n if n == super::VAPID_PRIVATE_ENV => private_value.map(str::to_string),
                n if n == super::VAPID_SUBJECT_ENV => subject_value.map(str::to_string),
                _ => None,
            };
            // No complete environment triple, so not even the stored triple is
            // used: the surface answers "Web Push off" rather than a mix.
            assert_eq!(super::vapid_material_with(partial).map(|m| m.subject), None);
            let inputs = super::delivery_inputs_with(partial);
            assert_eq!(inputs.vapid_public, None);
            assert_eq!(inputs.vapid_private, None);
            assert_eq!(inputs.vapid_subject, None);
            let resolved = rovai_core::push_delivery::PushDeliveryConfig::resolve(&inputs);
            assert!(
                resolved.config.web_push.is_empty(),
                "a mixed triple must not enable Web Push"
            );
        }
        drop(database);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A real P-256 pair, so a persisted triple is one the sender can sign with.
    fn vapid_material() -> (String, String) {
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = ring::signature::EcdsaKeyPair::generate_pkcs8(
            &ring::signature::ECDSA_P256_SHA256_FIXED_SIGNING,
            &rng,
        )
        .unwrap();
        let der = pkcs8.as_ref();
        let scalar_at = der
            .windows(2)
            .position(|window| window == [0x04, 0x20])
            .unwrap()
            + 2;
        let point_at = der
            .windows(4)
            .position(|window| window == [0xa1, 0x44, 0x03, 0x42])
            .unwrap()
            + 5;
        (
            base64url(&der[scalar_at..scalar_at + 32]),
            base64url(&der[point_at..point_at + 65]),
        )
    }

    fn base64url(bytes: &[u8]) -> String {
        use base64::Engine;
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    }
}
