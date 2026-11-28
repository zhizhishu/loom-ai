//! Process-local Push surface for the shared notification settings section.
//!
//! Two audiences share one small state. The browser names its own Web Push
//! subscription and the user's Bark server here; the delivery worker
//! (`rovai_core::push_delivery`) owns egress and reads the same state through
//! `bark_link`, `subscriptions`, `vapid_keys` and `take_pending_tests`, and
//! writes every attempt back with `record_delivery`. Neither the
//! Bark device key nor a VAPID private key has a read path: `key` is write-only,
//! `push.status.get` answers `keyConfigured` instead, and no arm below logs a
//! request body.
//!
//! Nothing here is durable on purpose. Subscriptions and the delivery ledger
//! live in this process only — no table, no migration, no plaintext file — so a
//! restart simply asks the browser to subscribe again (the standard Web Push
//! semantic) and starts an empty ledger. Configuration is environment first
//! (`ROVAI_PUSH_BARK_URL` alone, or a server plus `ROVAI_PUSH_BARK_KEY`, and the
//! VAPID triple `ROVAI_PUSH_VAPID_PUBLIC_KEY`/`_PRIVATE_KEY`/`_SUBJECT`, usable
//! only complete); a value the
//! user types into the section is kept in memory for this process only. The
//! worker asks `bark_link` for one push link rather than for the key itself.
//!
//! The wire shapes are owned by the Renderer contract
//! `apps/desktop/src/renderer/src/push-notification-contract.ts`, and the
//! service worker that receives a delivery is `apps/web/public/push-sw.js`
//! (payload `{title, body, url, tag}`; it never caches).

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
    time::Duration,
};

use anyhow::{Context, Result, bail};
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
struct BarkConfig {
    server: String,
    key: String,
}

#[derive(Default)]
struct Surface {
    bark: Option<BarkConfig>,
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

/// One admitted operation. Every answer matches the Renderer contract, so the
/// section never has to reinterpret a shape per channel.
pub(crate) fn dispatch(method: &str, params: Value) -> Result<Value> {
    match method {
        "push.status.get" => status(params),
        "push.subscription.upsert" => upsert(params),
        "push.subscription.remove" => remove(params),
        "push.config.save" => save(params),
        "push.test.send" => test(),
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
    bark: BarkPatch,
}

#[derive(Deserialize)]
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

fn status(params: Value) -> Result<Value> {
    let params: StatusParams = serde_json::from_value(params).context("push status parameters")?;
    let this_device = params
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|endpoint| !endpoint.is_empty());
    let public_key = vapid_keys().map(|(public, _)| public);
    let bark_server = bark_server();
    let key_configured = bark_link().is_some();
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
        "subscriptionCount": subscription_count,
        "thisDeviceSubscribed": this_device_subscribed,
        "bark": {"server": bark_server, "keyConfigured": key_configured},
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

fn save(params: Value) -> Result<Value> {
    let params: SaveParams = serde_json::from_value(params).context("push config")?;
    let patch = params.bark;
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
    {
        let mut surface = locked();
        let next = match server {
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
            None => None,
        };
        surface.bark = next;
    }
    // The answer repeats the state, never the key it just accepted.
    status(json!({}))
}

fn test() -> Result<Value> {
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
/// server and key the section stored here are composed into the same shape.
pub(crate) fn bark_link() -> Option<String> {
    if let Some(url) = env_value(BARK_URL_ENV) {
        return Some(match env_value(BARK_KEY_ENV) {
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
/// `keyConfigured: true` instead.
fn bark_server() -> Option<String> {
    if env_value(BARK_URL_ENV).is_some() {
        return None;
    }
    locked().bark.as_ref().map(|bark| bark.server.clone())
}

/// `(public, private)` VAPID material, environment only.
///
/// All three values are required: a subscription cannot be signed without the
/// subject, so a partial set means "Web Push is not available" here as well as
/// in [`PushDeliveryConfig::resolve`], which reports the missing fields.
pub(crate) fn vapid_keys() -> Option<(String, String)> {
    vapid_triple(
        env_value(VAPID_PUBLIC_ENV),
        env_value(VAPID_PRIVATE_ENV),
        env_value(VAPID_SUBJECT_ENV),
    )
}

/// The surface's own reading of the triple: a half-exported environment never
/// claims an enabled Web Push channel in `push.status.get` or `push.test.send`.
/// The subject stays inside the Host; only the public key is answered.
fn vapid_triple(
    public: Option<String>,
    private: Option<String>,
    subject: Option<String>,
) -> Option<(String, String)> {
    let public = public?;
    let private = private?;
    subject?;
    Some((public, private))
}

/// Browser subscriptions the delivery worker encrypts for.
pub(crate) fn subscriptions() -> Vec<PushSubscription> {
    locked().subscriptions.clone()
}

/// Test gestures waiting for egress. Draining is the worker's claim on them.
pub(crate) fn take_pending_tests() -> Vec<PendingTest> {
    locked().tests.drain(..).collect()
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
/// and a value the user typed into the section is used when no operator set one.
/// An endpoint that both layers name is delivered once, for the operator's copy.
fn delivery_inputs() -> PushInputs {
    let mut inputs = PushInputs::from_env();
    inputs.bark_link = bark_link();
    if let Some((public, private)) = vapid_keys() {
        inputs.vapid_public = Some(public);
        inputs.vapid_private = Some(private);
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
        LEDGER_CAPACITY, PendingTest, bark_device_key, bark_link, dedupe_subscriptions, dispatch,
        record_attempts, record_delivery, subscription_endpoint, take_pending_tests,
        validated_bark_server, vapid_triple,
    };
    use rovai_core::push_delivery::{
        PushDeliveryRecord, PushOutcome, PushProviderKind, PushSubscriptionInput,
    };
    use serde_json::{Value, json};
    use std::sync::{Mutex, MutexGuard};

    /// One process-wide surface: the tests serialize on it and reset it, so a
    /// ledger or subscription written by one case never leaks into the next.
    fn case() -> MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        let guard = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *super::surface()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = super::Surface::default();
        guard
    }

    fn call(method: &str, params: Value) -> Value {
        dispatch(method, params).unwrap_or_else(|error| panic!("{method}: {error:#}"))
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
        let page = call("push.ledger.list", json!({"limit": 5}));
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
        let saved = call(
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test/", "key": KEY}}),
        );
        assert_eq!(saved["bark"]["server"], "https://bark.example.test");
        assert_eq!(saved["bark"]["keyConfigured"], true);
        // A later save without a key keeps the stored one, and still reads it back
        // as a flag only.
        let kept = call(
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test"}}),
        );
        assert_eq!(kept["bark"]["keyConfigured"], true);
        // A different server without a key is refused: the stored key belongs to
        // the old host and must never be forwarded to a new one.
        let refused = dispatch(
            "push.config.save",
            json!({"bark": {"server": "https://other.example.test"}}),
        )
        .expect_err("a new server without a key must be refused");
        assert!(
            format!("{refused:#}").contains("设备 key"),
            "{refused:#}"
        );
        let unchanged = call("push.status.get", json!({}));
        assert_eq!(unchanged["bark"]["server"], "https://bark.example.test");
        assert_eq!(unchanged["bark"]["keyConfigured"], true);
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/push?device_key=fixture-bark-device-key")
        );
        // The same refresh with a new key does move the channel.
        let moved = call(
            "push.config.save",
            json!({"bark": {"server": "https://other.example.test", "key": "ZzYyXx654321"}}),
        );
        assert_eq!(moved["bark"]["server"], "https://other.example.test");
        assert_eq!(
            bark_link().as_deref(),
            Some("https://other.example.test/push?device_key=ZzYyXx654321")
        );
        for answer in [saved, kept, moved, call("push.status.get", json!({}))] {
            let text = answer.to_string();
            assert!(
                !text.contains(KEY),
                "the Bark device key must never be answered: {text}"
            );
        }
        // Clearing the server forgets the key with it.
        let cleared = call("push.config.save", json!({"bark": {"server": null}}));
        assert_eq!(cleared["bark"]["server"], Value::Null);
        assert_eq!(cleared["bark"]["keyConfigured"], false);
        assert_eq!(bark_link(), None);
    }

    #[test]
    fn the_worker_receives_one_push_link_not_a_stored_key() {
        let _case = case();
        assert_eq!(bark_link(), None);
        call(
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
            dispatch(
                "push.config.save",
                json!({"bark": {"server": "https://bark.example.test"}}),
            )
            .is_err()
        );
        assert_eq!(
            bark_link().as_deref(),
            Some("https://bark.example.test/bark/push?device_key=AbCdEf123456")
        );
    }

    #[test]
    fn a_bark_server_is_never_saved_without_a_key_for_that_server() {
        let _case = case();
        // Nothing is stored yet: a server on its own could never receive a push.
        let refused = dispatch(
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test"}}),
        )
        .expect_err("a first save without a key must be refused");
        assert!(
            format!("{refused:#}").contains("必须同时填写设备 key"),
            "{refused:#}"
        );
        let status = call("push.status.get", json!({}));
        assert_eq!(status["bark"]["server"], Value::Null);
        assert_eq!(status["bark"]["keyConfigured"], false);
        assert_eq!(bark_link(), None);
    }

    #[test]
    fn a_subscription_is_stored_once_and_removed_by_its_endpoint() {
        let _case = case();
        let endpoint = "https://push.example.test/subscription/fixture";
        let record = json!({"subscription": {"endpoint": endpoint,
            "expirationTime": 4_102_444_800_000i64,
            "keys": {"p256dh": "fixture-p256dh", "auth": "fixture-auth"}}});
        assert_eq!(
            call("push.subscription.upsert", record.clone())["subscriptionCount"],
            1
        );
        assert_eq!(
            call("push.subscription.upsert", record)["subscriptionCount"],
            1
        );
        let status = call("push.status.get", json!({"endpoint": endpoint}));
        assert_eq!(status["subscriptionCount"], 1);
        assert_eq!(status["thisDeviceSubscribed"], true);
        let other = call(
            "push.status.get",
            json!({"endpoint": "https://push.example.test/other"}),
        );
        assert_eq!(other["thisDeviceSubscribed"], false);
        let removed = call("push.subscription.remove", json!({"endpoint": endpoint}));
        assert_eq!(removed["removed"], true);
        assert_eq!(removed["subscriptionCount"], 0);
        assert_eq!(call("push.status.get", json!({}))["subscriptionCount"], 0);
    }

    #[test]
    fn a_bark_server_must_be_an_absolute_https_url_without_credentials() {
        let _case = case();
        for server in [
            "bark.example.test",
            "ftp://bark.example.test",
            "http://bark.example.test",
            "http://8.8.8.8/bark",
            "https://user:key@bark.example.test",
            "https://bark.example.test/a b",
        ] {
            assert!(
                dispatch("push.config.save", json!({"bark": {"server": server}})).is_err(),
                "{server} must be refused"
            );
        }
        assert!(dispatch("push.config.save", json!({"server": "https://x"})).is_err());
        assert!(dispatch("push.subscription.upsert", json!({"endpoint": "https://x"})).is_err());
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
            Some(("pub".to_string(), "priv".to_string()))
        );
        for (public, private, subject) in [
            (Some("pub"), Some("priv"), None),
            (Some("pub"), None, Some("mailto:push@example.com")),
            (None, Some("priv"), Some("mailto:push@example.com")),
        ] {
            assert_eq!(triple(public, private, subject), None, "{public:?}/{private:?}");
        }
        assert_eq!(triple(None, None, None), None);
        // Without the operator's triple the surface reports Web Push as off, and
        // `push.test.send` has no Web Push channel to queue.
        let status = call("push.status.get", json!({}));
        assert_eq!(status["webPushEnabled"], false);
        assert_eq!(status["applicationServerKey"], Value::Null);
        assert!(!status.to_string().contains("subject"), "{status}");
        assert_eq!(call("push.test.send", json!({}))["detail"], "push_not_configured");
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
        for index in 0..(LEDGER_CAPACITY + 4) {
            record_delivery(
                "turn_completed",
                "bark",
                "delivered",
                Some(&index.to_string()),
            );
        }
        let page = call("push.ledger.list", json!({"limit": 3}));
        let entries = page["entries"].as_array().expect("entries");
        assert_eq!(entries.len(), 3);
        assert_eq!(page["size"], LEDGER_CAPACITY);
        assert_eq!(page["capacity"], LEDGER_CAPACITY);
        // Newest first, and the oldest entries are the ones that were dropped.
        assert_eq!(entries[0]["detail"], (LEDGER_CAPACITY + 3).to_string());
        assert_eq!(entries[2]["detail"], (LEDGER_CAPACITY + 1).to_string());
        assert_eq!(
            call("push.ledger.list", json!({"limit": 0}))["entries"]
                .as_array()
                .expect("entries")
                .len(),
            1
        );
    }

    #[test]
    fn a_test_gesture_is_queued_for_the_delivery_worker() {
        let _case = case();
        let unconfigured = call("push.test.send", json!({}));
        assert_eq!(unconfigured["ok"], false);
        assert_eq!(unconfigured["detail"], "push_not_configured");
        call(
            "push.config.save",
            json!({"bark": {"server": "https://bark.example.test", "key": KEY}}),
        );
        let queued = call("push.test.send", json!({}));
        assert_eq!(queued["ok"], true);
        assert_eq!(queued["results"][0]["channel"], "bark");
        assert_eq!(queued["results"][0]["detail"], "queued");
        let taken: Vec<PendingTest> = take_pending_tests();
        assert_eq!(taken.len(), 1);
        assert_eq!(taken[0].channels, vec!["bark"]);
        // The gesture is claimed once; the ledger keeps the queued row.
        assert!(take_pending_tests().is_empty());
        assert_eq!(
            call("push.ledger.list", json!({"limit": 5}))["entries"][0]["status"],
            "queued"
        );
    }
}
