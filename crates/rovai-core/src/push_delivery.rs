//! Outbound push delivery for the attention-worthy Notification Episodes.
//!
//! The Core already owns the Notification Episode graph: `notification` records
//! immutable occurrences and exposes a durable change journal through
//! [`NotificationEpisodeService::changes_since`]. This module is a read-only
//! consumer of that journal. It never writes a notification fact, never adds a
//! table or a column, and never touches the migration graph.
//!
//! Only the three user-facing event classes become a push message:
//!
//! | semantic | user meaning | preference switch |
//! | --- | --- | --- |
//! | `approval_pending` | 待你确认 | `heads_up_enabled` + `approval_heads_up_enabled` |
//! | `mission_needs_you` | 待你确认 | `heads_up_enabled` + `mission_needs_you_heads_up_enabled` |
//! | `turn_completed` | 任务完成 | `heads_up_enabled` + `turn_completed_heads_up_enabled` |
//! | `turn_failed` | 出错 | `heads_up_enabled` + `turn_incomplete_heads_up_enabled` |
//!
//! Every other semantic (`user_mention`, `turn_incomplete`, `run_stopped`,
//! `round_completed`, `single_chat_reply`, `mission_status_changed`,
//! `task_status_changed`) stays in the in-app inbox: a phone banner is a scarce
//! channel, and the per-status preference lists already own those statuses.
//!
//! # Providers
//!
//! * Bark — implemented. The user supplies their own server plus device key.
//! * Web Push — implemented for RFC 8291 (`aes128gcm`) bodies and RFC 8292
//!   (`ES256`) VAPID authorization with the `ring` dependency the Core already
//!   links; no new crate was added.
//! * APNs — interface only. [`ApnsProvider`] exists so the trait boundary and
//!   the configuration contract are fixed, and it always answers
//!   [`PushOutcome::Unsupported`] instead of opening an HTTP/2 connection.
//!
//! # Configuration
//!
//! [`PushDeliveryConfig::resolve`] merges two layers on every round: the
//! operator's environment and the settings surface
//! (`application::push::{bark_link, subscriptions, vapid_keys, vapid_subject}`).
//! An environment value wins; a value the user typed into the section is the
//! fallback, so the section is always the deciding input when no operator
//! configured the channel.
//!
//! Durability is split by kind, and this module owns only the shapes:
//!
//! * The Bark server plus its device key (`BarkTarget::storage_split`) and the
//!   complete VAPID triple are configuration, so the Host seals them into the
//!   encrypted `runtime_common_environment` slot it already uses for private
//!   values. A restart without the operator's environment still pushes, and the
//!   environment always wins over the stored copy.
//! * Browser subscriptions and the delivery ledger stay in the process: no
//!   table, no column and no migration is added for them, so a restart asks the
//!   browser to subscribe again and starts an empty ledger.
//!
//! Neither the Bark device key nor the VAPID private key or subject has a read
//! path outside the crate: no log, no ledger row and no `push.status.get`
//! answer carries one, and the stored copy is sealed rather than plaintext.
//!
//! | input | meaning |
//! | --- | --- |
//! | `ROVAI_PUSH_ENABLED` | `0` refuses all egress; defaults to "any channel configured" |
//! | `ROVAI_PUSH_BARK_URL` (+ `ROVAI_PUSH_BARK_KEY`) | the complete push link copied from the Bark app |
//! | `ROVAI_PUSH_BARK_ICON_URL` | optional icon for Bark banners |
//! | `ROVAI_PUSH_WEB_PUSH_SUBSCRIPTION` / `_ENDPOINT` + `_P256DH` + `_AUTH` | one browser subscription from the environment |
//! | `ROVAI_PUSH_VAPID_PRIVATE_KEY` / `_PUBLIC_KEY` / `_SUBJECT` | RFC 8292 key pair and contact |
//! | `ROVAI_PUSH_APNS_TOPIC` | reserved bundle id for the stub provider |
//! | `ROVAI_PUSH_DEEP_LINK_BASE` | absolute application URL used for click-through |
//! | `ROVAI_PUSH_POLL_SECONDS` | change journal poll interval, 5–3600 s, default 20 |
//!
//! A credential lives in [`Secret`], which redacts itself in `Debug`, has no
//! `Display` and no `Serialize`. Provider outcome text is built only from static
//! reasons and HTTP status codes; a provider response body is bounded, parsed for
//! its code and then dropped, because a Bark error body can echo the device key.
//! [`PushDeliveryRecord`] carries a host name and a key-free detail only, and the
//! caller owns the ledger: this module keeps no second, unreadable copy.
//!
//! # Egress
//!
//! Every request goes through a [`PushHttpTransport`]. The production
//! [`PinnedHttpTransport`] validates the endpoint (public host, no credentials),
//! resolves it once, refuses redirects and pins the verified address; tests
//! inject a transport instead of weakening that policy for a local mock.
//!
//! # Reference
//!
//! Behaviour was derived from the read-only reference in
//! `/home/ubuntu/rokbot-research` (logic re-implemented in Rust, not copied):
//! `src/host/server/push-config.mjs` — `isPublicPushHost` block list and
//! `parseBarkLink` key extraction; `src/host/server/push-transports.mjs` —
//! `pinnedPost` address pinning, redirect refusal, bounded response read and
//! "never retain response text that may contain the credential";
//! `src/host/tests/push-config-ssrf.test.mjs` — the SSRF boundary cases.

use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{
    aead, agreement, hmac,
    rand::{SecureRandom, SystemRandom},
    signature,
};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fmt,
    future::Future,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    pin::Pin,
    sync::Arc,
    time::Duration,
};
use url::Url;

use crate::{
    current_user::CURRENT_USER_ID,
    db::Database,
    notification::{
        NotificationChangeOperation, NotificationEpisodeChange, NotificationEpisodeService,
        NotificationPreference, NotificationSemantic,
    },
};

const CHANGE_PAGE_LIMIT: usize = 50;
const MAX_CHANGE_PAGES: usize = 4;
const MAX_EVENT_BURST: usize = 32;
const MAX_PUSH_BODY_CHARS: usize = 120;
const MAX_RESPONSE_BYTES: usize = 16 * 1024;
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);

/// RFC 8291 records carry at most 4096 octets including the 86-octet header.
const WEB_PUSH_RECORD_SIZE: u32 = 4096;
/// The largest plaintext that still fits one 4096-octet record:
/// 4096 − 86 (header) − 16 (GCM tag) − 1 (record delimiter).
const MAX_WEB_PUSH_PLAINTEXT: usize = 3993;
const VAPID_TOKEN_TTL_SECONDS: i64 = 12 * 60 * 60;
const WEB_PUSH_KEY_INFO_PREFIX: &[u8] = b"WebPush: info\0";
const WEB_PUSH_CEK_INFO: &[u8] = b"Content-Encoding: aes128gcm\0";
const WEB_PUSH_NONCE_INFO: &[u8] = b"Content-Encoding: nonce\0";
const WEB_PUSH_RECORD_DELIMITER: u8 = 0x02;

const ENV_ENABLED: &str = "ROVAI_PUSH_ENABLED";
const ENV_BARK_URL: &str = "ROVAI_PUSH_BARK_URL";
const ENV_BARK_KEY: &str = "ROVAI_PUSH_BARK_KEY";
const ENV_BARK_ICON_URL: &str = "ROVAI_PUSH_BARK_ICON_URL";
const ENV_WEB_PUSH_SUBSCRIPTION: &str = "ROVAI_PUSH_WEB_PUSH_SUBSCRIPTION";
const ENV_WEB_PUSH_ENDPOINT: &str = "ROVAI_PUSH_WEB_PUSH_ENDPOINT";
const ENV_WEB_PUSH_P256DH: &str = "ROVAI_PUSH_WEB_PUSH_P256DH";
const ENV_WEB_PUSH_AUTH: &str = "ROVAI_PUSH_WEB_PUSH_AUTH";
const ENV_VAPID_PRIVATE_KEY: &str = "ROVAI_PUSH_VAPID_PRIVATE_KEY";
const ENV_VAPID_PUBLIC_KEY: &str = "ROVAI_PUSH_VAPID_PUBLIC_KEY";
const ENV_VAPID_SUBJECT: &str = "ROVAI_PUSH_VAPID_SUBJECT";
const ENV_APNS_TOPIC: &str = "ROVAI_PUSH_APNS_TOPIC";
const ENV_DEEP_LINK_BASE: &str = "ROVAI_PUSH_DEEP_LINK_BASE";
const ENV_POLL_SECONDS: &str = "ROVAI_PUSH_POLL_SECONDS";

/// Reported when only part of `public`/`private`/`subject` is configured.
const VAPID_INCOMPLETE_ISSUE: &str = "VAPID public/private/subject 必须同时配置";

const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(20);
const MIN_POLL_INTERVAL: Duration = Duration::from_secs(5);
const MAX_POLL_INTERVAL: Duration = Duration::from_secs(3600);

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

/// A credential that must never reach a log, the ledger or the database.
///
/// Only [`Secret::fingerprint`] is safe to print: it is a truncated SHA-256 of
/// the value and cannot be replayed. Process memory is not zeroed on drop; the
/// value is bounded to the provider configuration lifetime.
#[derive(Clone)]
pub struct Secret(Vec<u8>);

impl Secret {
    pub fn from_text(value: impl Into<String>) -> Self {
        Self(value.into().into_bytes())
    }

    pub fn from_bytes(value: impl Into<Vec<u8>>) -> Self {
        Self(value.into())
    }

    /// Stable correlation label for support logs.
    pub fn fingerprint(&self) -> String {
        let digest = Sha256::digest(&self.0);
        digest[..8]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    fn expose_bytes(&self) -> &[u8] {
        &self.0
    }

    fn expose_text(&self) -> std::borrow::Cow<'_, str> {
        String::from_utf8_lossy(&self.0)
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Secret([redacted])")
    }
}

fn decode_base64url(value: &str) -> Result<Vec<u8>> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        bail!("base64url 值为空");
    }
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(trimmed))
        .map_err(|_| anyhow!("base64url 解码失败"))
}

fn truncated(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        return value.to_string();
    }
    let mut bounded: String = value.chars().take(limit.saturating_sub(1)).collect();
    bounded.push('…');
    bounded
}

// ---------------------------------------------------------------------------
// SSRF boundary
// ---------------------------------------------------------------------------

/// Whether a host literal may receive a push POST.
///
/// Mirrors the reference block list: no loopback, private, link-local, CGNAT,
/// documentation, multicast or reserved range, and no local-only name. A name
/// without a dot is rejected so a bare container or LAN label cannot resolve to
/// a neighbour.
pub fn is_public_push_host(raw_host: &str) -> bool {
    let trimmed = raw_host.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|character| {
            character.is_whitespace()
                || character.is_control()
                || matches!(character, '/' | '?' | '#' | '@' | '\\' | '%')
        })
    {
        return false;
    }
    let formatted = if !trimmed.starts_with('[') && trimmed.contains(':') {
        format!("[{trimmed}]")
    } else {
        trimmed.to_string()
    };
    let Ok(parsed) = Url::parse(&format!("http://{formatted}")) else {
        return false;
    };
    if parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
    {
        return false;
    }
    let hostname = parsed
        .host_str()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_string();
    if hostname.is_empty() || hostname.contains('%') {
        return false;
    }
    if let Ok(address) = hostname.parse::<IpAddr>() {
        return is_public_ip(address);
    }
    if !hostname.contains('.') {
        return false;
    }
    !(hostname == "localhost"
        || hostname == "metadata.goog"
        || hostname.ends_with(".localhost")
        || hostname.ends_with(".local")
        || hostname.ends_with(".localdomain")
        || hostname.ends_with(".internal")
        || hostname.ends_with(".arpa"))
}

fn is_public_ip(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => is_public_ipv4(address),
        IpAddr::V6(address) => is_public_ipv6(address),
    }
}

fn is_public_ipv4(address: Ipv4Addr) -> bool {
    let [a, b, c, _] = address.octets();
    !(a == 0
        || a == 10
        || (a == 100 && (64..=127).contains(&b))
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

fn is_public_ipv6(address: Ipv6Addr) -> bool {
    if let Some(mapped) = address.to_ipv4() {
        return is_public_ipv4(mapped);
    }
    let segments = address.segments();
    let head = segments[0];
    !(address.is_unspecified()
        || address.is_loopback()
        || address.is_multicast()
        || (head & 0xfe00) == 0xfc00
        || (head & 0xffc0) == 0xfe80
        || (head & 0xffc0) == 0xfec0
        // 64:ff9b::/32: the well-known /96 NAT64 prefix and the local-use
        // 64:ff9b:1::/48 NAT64 prefix a translator answers for.
        || (head == 0x0064 && segments[1] == 0xff9b)
        || (head == 0x0100 && segments[1] == 0 && segments[2] == 0 && segments[3] == 0)
        || (head == 0x2001 && matches!(segments[1], 0x0000 | 0x0002 | 0x0010 | 0x0020 | 0x0db8))
        || head == 0x2002
        || (head & 0xfff0) == 0x3ff0
        || head == 0x5f00)
}

/// Rejects a push endpoint that could reach this machine, its LAN or a metadata
/// service, or that embeds credentials.
pub fn validate_public_endpoint(endpoint: &Url, label: &str) -> Result<()> {
    if !matches!(endpoint.scheme(), "http" | "https") {
        bail!("{label} 必须是 HTTP(S) 地址");
    }
    if !endpoint.username().is_empty() || endpoint.password().is_some() {
        bail!("{label} 不能包含登录信息");
    }
    if endpoint.fragment().is_some() {
        bail!("{label} 不能包含片段");
    }
    let host = endpoint.host_str().context("推送端点缺少主机名")?;
    if !is_public_push_host(host) {
        bail!("{label} 不能使用本机、内网或保留地址");
    }
    Ok(())
}

/// One outbound request, already key-redacted: the body may carry a device key,
/// so no implementation may log or return it.
pub struct PushHttpRequest {
    pub endpoint: Url,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushHttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

/// The only network seam. Production uses [`PinnedHttpTransport`]; a test injects
/// its own implementation so it never has to weaken the SSRF policy to reach a
/// local mock.
pub trait PushHttpTransport: Send + Sync {
    fn post<'a>(
        &'a self,
        request: &'a PushHttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<PushHttpResponse>> + Send + 'a>>;
}

/// SSRF-safe production transport: public host only, one verified address, no
/// redirect, no proxy, bounded response.
#[derive(Debug, Default)]
pub struct PinnedHttpTransport;

impl PushHttpTransport for PinnedHttpTransport {
    fn post<'a>(
        &'a self,
        request: &'a PushHttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<PushHttpResponse>> + Send + 'a>> {
        Box::pin(async move {
            let (client, _address) = pinned_push_client(&request.endpoint, "推送端点").await?;
            let mut builder = client.post(request.endpoint.clone());
            for (name, value) in &request.headers {
                builder = builder.header(*name, value);
            }
            let mut response = builder
                .body(request.body.clone())
                .send()
                .await
                .context("推送连接失败")?;
            let status = response.status().as_u16();
            let body = read_bounded_body(&mut response).await?;
            Ok(PushHttpResponse { status, body })
        })
    }
}

/// Resolves an endpoint once, verifies every answer and pins the client to the
/// verified address. Redirects stay refused by the client itself, so a 30x from
/// the push server can never be replayed against an internal host.
async fn pinned_push_client(endpoint: &Url, label: &str) -> Result<(reqwest::Client, SocketAddr)> {
    validate_public_endpoint(endpoint, label)?;
    let literal = match endpoint.host() {
        Some(url::Host::Ipv4(address)) => Some(IpAddr::V4(address)),
        Some(url::Host::Ipv6(address)) => Some(IpAddr::V6(address)),
        _ => None,
    };
    let port = endpoint
        .port_or_known_default()
        .context("推送端点缺少端口")?;
    let (host, address) = match literal {
        Some(address) => {
            if !is_public_ip(address) {
                bail!("{label} 不能使用本机、内网或保留地址");
            }
            (
                endpoint.host_str().unwrap_or_default().to_string(),
                SocketAddr::new(address, port),
            )
        }
        None => {
            let host = endpoint
                .host_str()
                .context("推送端点缺少主机名")?
                .to_string();
            let resolved = tokio::net::lookup_host((host.as_str(), port))
                .await
                .with_context(|| format!("{label} 无法解析"))?;
            let mut verified = Vec::new();
            for candidate in resolved {
                if !is_public_ip(candidate.ip()) {
                    bail!("{label} 解析到本机、内网或保留地址");
                }
                verified.push(candidate);
            }
            let address = *verified.first().context("推送端点未解析到地址")?;
            (host, address)
        }
    };
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .user_agent("Rovai-Push/1")
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
        .timeout(HTTP_TIMEOUT);
    if literal.is_none() {
        builder = builder.resolve(&host, address);
    }
    let client = builder.build().context("推送 HTTP 客户端配置无效")?;
    Ok((client, address))
}

async fn read_bounded_body(response: &mut reqwest::Response) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.context("推送响应读取失败")? {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            bail!("推送响应过大");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

// ---------------------------------------------------------------------------
// Provider contract
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PushProviderKind {
    Bark,
    WebPush,
    Apns,
}

impl PushProviderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bark => "bark",
            Self::WebPush => "web_push",
            Self::Apns => "apns",
        }
    }

    /// The channel name the settings surface and its ledger use.
    pub fn channel(self) -> &'static str {
        match self {
            Self::Bark => "bark",
            Self::WebPush => "webpush",
            Self::Apns => "apns",
        }
    }
}

/// Result of one provider attempt. The detail text is key-free by construction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushOutcome {
    Accepted,
    Rejected {
        status: Option<u16>,
        detail: String,
        retryable: bool,
    },
    Unsupported {
        detail: String,
    },
}

impl PushOutcome {
    pub fn rejected(status: Option<u16>, detail: impl Into<String>, retryable: bool) -> Self {
        Self::Rejected {
            status,
            detail: detail.into(),
            retryable,
        }
    }

    pub fn unsupported(detail: impl Into<String>) -> Self {
        Self::Unsupported {
            detail: detail.into(),
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::Rejected { .. } => "rejected",
            Self::Unsupported { .. } => "unsupported",
        }
    }

    pub fn accepted(&self) -> bool {
        matches!(self, Self::Accepted)
    }

    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Rejected { status, .. } => *status,
            _ => None,
        }
    }

    pub fn detail(&self) -> Option<&str> {
        match self {
            Self::Rejected { detail, .. } | Self::Unsupported { detail } => Some(detail.as_str()),
            Self::Accepted => None,
        }
    }

    pub fn retryable(&self) -> bool {
        match self {
            Self::Rejected { retryable, .. } => *retryable,
            _ => false,
        }
    }
}

pub type PushDeliveryFuture<'a> = Pin<Box<dyn Future<Output = PushOutcome> + Send + 'a>>;

/// One transport. Implementations own everything provider-specific; the worker
/// only knows the notification event and the outcome.
pub trait PushProvider: Send + Sync {
    fn kind(&self) -> PushProviderKind;

    /// Host-only descriptor safe for logs and the ledger.
    fn target(&self) -> String;

    fn deliver<'a>(&'a self, event: &'a PushEvent) -> PushDeliveryFuture<'a>;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/// A notification change that deserves a phone banner.
#[derive(Debug, Clone)]
pub struct PushEvent {
    /// Ledger label: the semantic or `test`.
    pub event: String,
    pub episode_id: String,
    pub change_sequence: i64,
    pub semantic: NotificationSemantic,
    pub title: String,
    pub body: String,
    pub urgent: bool,
    pub thread_id: Option<String>,
    pub approval_id: Option<String>,
    pub agent_run_id: Option<String>,
    /// Absolute click-through URL; `None` when no base URL is configured.
    pub deep_link: Option<String>,
}

impl PushEvent {
    /// The fixed event a `push.test.send` gesture delivers on one channel.
    pub fn test_event(deep_link_base: Option<&Url>) -> Self {
        Self {
            event: "test".to_string(),
            episode_id: "test".to_string(),
            change_sequence: 0,
            semantic: NotificationSemantic::TurnCompleted,
            title: "推送测试".to_string(),
            body: "LOOM 推送通道测试".to_string(),
            urgent: false,
            thread_id: None,
            approval_id: None,
            agent_run_id: None,
            deep_link: deep_link_base.map(|base| base.to_string()),
        }
    }

    /// Collapse key: one banner per Episode, refined by `changeSequence`.
    pub fn tag(&self) -> String {
        format!("episode:{}", self.episode_id)
    }

    /// The single payload shape consumed by `push-sw.js` and by Bark.
    pub fn payload(&self) -> Value {
        json!({
            "title": self.title,
            "body": self.body,
            "tag": self.tag(),
            "url": self.deep_link,
            "data": {
                "episodeId": self.episode_id,
                "changeSequence": self.change_sequence,
                "semantic": self.event,
                "threadId": self.thread_id,
                "approvalId": self.approval_id,
                "agentRunId": self.agent_run_id,
            },
        })
    }
}

fn semantic_copy(semantic: NotificationSemantic) -> Option<(&'static str, bool)> {
    match semantic {
        NotificationSemantic::ApprovalPending => Some(("需要你确认", true)),
        NotificationSemantic::MissionNeedsYou => Some(("需要你确认", true)),
        NotificationSemantic::TurnCompleted => Some(("任务完成", false)),
        NotificationSemantic::TurnFailed => Some(("任务出错", true)),
        _ => None,
    }
}

fn push_event_label(semantic: NotificationSemantic) -> &'static str {
    match semantic {
        NotificationSemantic::ApprovalPending => "approval_pending",
        NotificationSemantic::MissionNeedsYou => "mission_needs_you",
        NotificationSemantic::TurnCompleted => "turn_completed",
        NotificationSemantic::TurnFailed => "turn_failed",
        _ => "notification",
    }
}

fn preference_admits(preference: &NotificationPreference, semantic: NotificationSemantic) -> bool {
    if !preference.heads_up_enabled {
        return false;
    }
    match semantic {
        NotificationSemantic::ApprovalPending => preference.approval_heads_up_enabled,
        NotificationSemantic::MissionNeedsYou => preference.mission_needs_you_heads_up_enabled,
        NotificationSemantic::TurnCompleted => preference.turn_completed_heads_up_enabled,
        // There is no dedicated failure switch; failures share the incomplete switch.
        NotificationSemantic::TurnFailed => preference.turn_incomplete_heads_up_enabled,
        _ => false,
    }
}

fn compose_body(thread_title: &str, subject_title: Option<&str>) -> String {
    let thread = thread_title.trim();
    let subject = subject_title.unwrap_or_default().trim();
    let text = if !thread.is_empty() && !subject.is_empty() && thread != subject {
        format!("{thread} · {subject}")
    } else if !thread.is_empty() {
        thread.to_string()
    } else if !subject.is_empty() {
        subject.to_string()
    } else {
        "LOOM".to_string()
    };
    truncated(&text, MAX_PUSH_BODY_CHARS)
}

fn episode_deep_link(
    base: &Url,
    episode_id: &str,
    thread_id: &str,
    approval_id: Option<&str>,
) -> String {
    let mut url = base.clone();
    url.set_fragment(None);
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("episode", episode_id);
        if !thread_id.is_empty() {
            pairs.append_pair("thread", thread_id);
        }
        if let Some(approval_id) = approval_id.filter(|value| !value.is_empty()) {
            pairs.append_pair("approval", approval_id);
        }
    }
    url.to_string()
}

/// Turns one journal change into a push event, or `None` when the change is not
/// a "task finished / waiting for you / error" attention event the user allowed.
pub fn push_event_from_change(
    change: &NotificationEpisodeChange,
    preference: &NotificationPreference,
    deep_link_base: Option<&Url>,
) -> Option<PushEvent> {
    if change.operation != NotificationChangeOperation::Upsert {
        return None;
    }
    let signal = change.heads_up_signal.as_ref()?;
    let (title, urgent) = semantic_copy(signal.semantic)?;
    if !preference_admits(preference, signal.semantic) {
        return None;
    }
    let episode = change.episode.as_ref()?;
    if episode.id != change.episode_id || episode.primary_semantic != signal.semantic {
        return None;
    }
    let action = &signal.action;
    let thread_id = action.camp_id.clone();
    let deep_link = deep_link_base.map(|base| {
        episode_deep_link(base, &episode.id, &thread_id, action.approval_id.as_deref())
    });
    Some(PushEvent {
        event: push_event_label(signal.semantic).to_string(),
        episode_id: episode.id.clone(),
        change_sequence: change.change_sequence,
        semantic: signal.semantic,
        title: title.to_string(),
        body: compose_body(
            &episode.camp.title,
            episode
                .primary_action
                .subject
                .as_ref()
                .map(|subject| subject.title.as_str()),
        ),
        urgent,
        thread_id: Some(thread_id).filter(|value| !value.is_empty()),
        approval_id: action.approval_id.clone(),
        agent_run_id: action.agent_run_id.clone(),
        deep_link,
    })
}

fn bounded_payload(event: &PushEvent, limit: usize) -> Result<Vec<u8>> {
    let mut event = event.clone();
    loop {
        let bytes = serde_json::to_vec(&event.payload()).context("推送载荷序列化失败")?;
        if bytes.len() <= limit {
            return Ok(bytes);
        }
        if event.body.is_empty() {
            bail!("推送载荷超过 {limit} 字节");
        }
        let keep = event.body.chars().count().saturating_sub(8);
        event.body = event.body.chars().take(keep).collect();
    }
}

// ---------------------------------------------------------------------------
// Bark
// ---------------------------------------------------------------------------

/// Self-hosted Bark server plus device key.
#[derive(Debug, Clone)]
pub struct BarkTarget {
    endpoint: Url,
    key: Secret,
    icon_url: Option<Url>,
}

impl BarkTarget {
    /// Accepts the complete push link copied from the Bark app, never executes it.
    pub fn parse(input: &str) -> Result<Self> {
        Self::parse_with_icon(input, None)
    }

    pub fn parse_with_icon(input: &str, icon_url: Option<&str>) -> Result<Self> {
        let trimmed = input.trim();
        if trimmed.is_empty() || trimmed.chars().count() > 4096 {
            bail!("Bark 链接长度无效");
        }
        let link = extract_http_url(trimmed).context("未找到 Bark 的 HTTP(S) 链接")?;
        let url = Url::parse(link).context("Bark 链接无效")?;
        // A Bark device key travels in that request, so the transport is HTTPS
        // only: no plain-HTTP server, public or private, is accepted.
        if url.scheme() != "https" {
            bail!("Bark 地址必须是 HTTPS 地址");
        }
        if !url.username().is_empty() || url.password().is_some() {
            bail!("Bark 链接不能包含登录信息");
        }
        if url.fragment().is_some() {
            bail!("Bark 链接不能包含片段");
        }
        validate_public_endpoint(&url, "Bark 地址")?;
        let query_key = url
            .query_pairs()
            .find(|(name, _)| name == "device_key")
            .map(|(_, value)| value.to_string());
        let segments: Vec<String> = url
            .path_segments()
            .map(|segments| {
                segments
                    .filter(|segment| !segment.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let (key, prefix) = match query_key {
            Some(key) => {
                let path = url.path().trim_end_matches('/');
                let prefix = path.strip_suffix("/push").unwrap_or(path);
                (key, prefix.trim_end_matches('/').to_string())
            }
            None => (
                segments
                    .first()
                    .cloned()
                    .context("无法识别 Bark Key，请复制应用提供的完整推送链接")?,
                String::new(),
            ),
        };
        if !is_bark_key(&key) {
            bail!("无法识别 Bark Key，请复制应用提供的完整推送链接");
        }
        let origin = url.origin().ascii_serialization();
        let endpoint = Url::parse(&format!("{origin}{prefix}/push")).context("Bark 端点无效")?;
        validate_public_endpoint(&endpoint, "Bark 地址")?;
        let icon_url = match icon_url.map(str::trim).filter(|value| !value.is_empty()) {
            Some(icon) => {
                let parsed = Url::parse(icon).map_err(|_| anyhow!("Bark 图标地址无效"))?;
                if !matches!(parsed.scheme(), "http" | "https")
                    || !parsed.username().is_empty()
                    || parsed.password().is_some()
                {
                    bail!("Bark 图标地址无效");
                }
                Some(parsed)
            }
            None => None,
        };
        Ok(Self {
            endpoint,
            key: Secret::from_text(key),
            icon_url,
        })
    }

    pub fn endpoint_host(&self) -> &str {
        self.endpoint.host_str().unwrap_or_default()
    }

    /// The `(server, device key)` split a persisted configuration stores: the
    /// endpoint without its `/push` suffix, and the key that never leaves the
    /// crate. A caller inside the Core seals this pair into the same encrypted
    /// slot it uses for any other private value; [`BarkTarget::parse`] remains
    /// the only reader, so a stored pair is re-validated exactly like a link.
    pub(crate) fn storage_split(&self) -> (String, String) {
        let path = self.endpoint.path().trim_end_matches('/');
        let prefix = path.strip_suffix("/push").unwrap_or(path);
        let origin = self.endpoint.origin().ascii_serialization();
        (
            format!("{origin}{}", prefix.trim_end_matches('/')),
            self.key.expose_text().into_owned(),
        )
    }

    fn body(&self, event: &PushEvent) -> Value {
        let mut payload = json!({
            "device_key": self.key.expose_text(),
            "title": event.title,
            "body": event.body,
            "group": "Rovai",
            "id": event.tag(),
            "isArchive": "1",
        });
        if let Some(object) = payload.as_object_mut() {
            if let Some(url) = &event.deep_link {
                object.insert("url".to_string(), json!(url));
            }
            if let Some(icon) = &self.icon_url {
                object.insert("icon".to_string(), json!(icon.as_str()));
            }
        }
        payload
    }
}

fn extract_http_url(input: &str) -> Option<&str> {
    let https = input.find("https://");
    let http = input.find("http://");
    let start = match (https, http) {
        (Some(left), Some(right)) => left.min(right),
        (Some(index), None) | (None, Some(index)) => index,
        (None, None) => return None,
    };
    let rest = &input[start..];
    let end = rest
        .find(|character: char| {
            character.is_whitespace() || matches!(character, '"' | '\'' | '<' | '>' | '`')
        })
        .unwrap_or(rest.len());
    Some(&rest[..end])
}

fn is_bark_key(value: &str) -> bool {
    (8..=256).contains(&value.len())
        && value.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '_' || character == '-'
        })
}

fn bark_outcome(status: u16, body: &[u8]) -> PushOutcome {
    if (300..400).contains(&status) {
        return PushOutcome::rejected(Some(status), "Bark 重定向被拒绝", false);
    }
    if !(200..300).contains(&status) {
        return PushOutcome::rejected(
            Some(status),
            format!("Bark 返回 {status}"),
            status == 429 || status >= 500,
        );
    }
    // The response body is parsed for its code and dropped: a Bark error body
    // may echo the device key, so nothing from it is retained.
    let code = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|value| value.get("code").and_then(Value::as_i64));
    match code {
        Some(200) => PushOutcome::Accepted,
        Some(code) => PushOutcome::rejected(Some(status), format!("Bark 拒绝({code})"), false),
        None => PushOutcome::rejected(Some(status), "Bark 响应缺少 code", false),
    }
}

pub struct BarkProvider {
    target: BarkTarget,
    transport: Arc<dyn PushHttpTransport>,
}

impl BarkProvider {
    pub fn new(target: BarkTarget) -> Self {
        Self::with_transport(target, Arc::new(PinnedHttpTransport))
    }

    pub fn with_transport(target: BarkTarget, transport: Arc<dyn PushHttpTransport>) -> Self {
        Self { target, transport }
    }
}

impl PushProvider for BarkProvider {
    fn kind(&self) -> PushProviderKind {
        PushProviderKind::Bark
    }

    fn target(&self) -> String {
        self.target.endpoint_host().to_string()
    }

    fn deliver<'a>(&'a self, event: &'a PushEvent) -> PushDeliveryFuture<'a> {
        Box::pin(async move {
            if let Err(error) = validate_public_endpoint(&self.target.endpoint, "Bark 地址") {
                return PushOutcome::rejected(None, format!("{error:#}"), false);
            }
            let body = match serde_json::to_vec(&self.target.body(event)) {
                Ok(body) => body,
                Err(_) => {
                    return PushOutcome::rejected(None, "Bark 载荷序列化失败", false);
                }
            };
            let request = PushHttpRequest {
                endpoint: self.target.endpoint.clone(),
                headers: vec![(
                    "content-type",
                    "application/json; charset=utf-8".to_string(),
                )],
                body,
            };
            let response = match self.transport.post(&request).await {
                Ok(response) => response,
                Err(error) => return PushOutcome::rejected(None, format!("{error:#}"), true),
            };
            bark_outcome(response.status, &response.body)
        })
    }
}

// ---------------------------------------------------------------------------
// Web Push (RFC 8291 payload, RFC 8292 VAPID authorization)
// ---------------------------------------------------------------------------

/// A browser `PushSubscription`: endpoint, user-agent P-256 key and auth secret.
#[derive(Debug, Clone)]
pub struct WebPushSubscription {
    endpoint: Url,
    p256dh: Vec<u8>,
    auth: Secret,
}

impl WebPushSubscription {
    pub fn parse(endpoint: &str, p256dh: &str, auth: &str) -> Result<Self> {
        let endpoint = Url::parse(endpoint.trim()).context("Web Push 端点不是有效 URL")?;
        if endpoint.scheme() != "https" {
            bail!("Web Push 端点必须是 HTTPS 地址");
        }
        validate_public_endpoint(&endpoint, "Web Push 端点")?;
        let p256dh = decode_base64url(p256dh).context("Web Push p256dh 不是有效的 base64url")?;
        if p256dh.len() != 65 || p256dh.first() != Some(&0x04) {
            bail!("Web Push p256dh 必须是 65 字节未压缩 P-256 公钥");
        }
        let auth = decode_base64url(auth).context("Web Push auth 不是有效的 base64url")?;
        if auth.len() != 16 {
            bail!("Web Push auth 必须是 16 字节");
        }
        Ok(Self {
            endpoint,
            p256dh,
            auth: Secret::from_bytes(auth),
        })
    }

    pub fn endpoint_host(&self) -> &str {
        self.endpoint.host_str().unwrap_or_default()
    }
}

/// A freshly generated P-256 VAPID triple, in the exact base64url shapes
/// [`VapidKeys::parse`] accepts.
///
/// Deliberately not `Debug`: it carries the private key, and no log line or
/// error chain may be able to format it by accident. Only [`Self::public_key`]
/// ever leaves the Host.
pub struct GeneratedVapid {
    private: String,
    public: String,
    subject: String,
}

impl GeneratedVapid {
    /// Generates one real P-256 key pair and pairs it with `subject`.
    ///
    /// The pair is generated by `ring`, then round-tripped through
    /// [`VapidKeys::parse`] before it is answered, so a triple that cannot sign
    /// is never handed to a caller: an unusable key would leave the browser on a
    /// subscription nobody can deliver to.
    pub fn generate(subject: &str) -> Result<Self> {
        let rng = SystemRandom::new();
        let pkcs8 = signature::EcdsaKeyPair::generate_pkcs8(
            &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
            &rng,
        )
        .map_err(|_| anyhow!("VAPID 密钥对生成失败"))?;
        let der = pkcs8.as_ref();
        // ring's P-256 PKCS#8 template is `ECPrivateKey(0x04, 0x20, scalar)`
        // followed by `[1] BIT STRING` wrapping the uncompressed public point.
        // Both offsets are asserted below and the pair is validated by
        // `VapidKeys::parse`, so a future template change fails loudly instead of
        // storing a triple that cannot sign.
        let scalar_at = der
            .windows(2)
            .position(|window| window == [0x04, 0x20])
            .context("VAPID 私钥模板未找到")?
            + 2;
        let point_at = der
            .windows(4)
            .position(|window| window == [0xa1, 0x44, 0x03, 0x42])
            .context("VAPID 公钥模板未找到")?
            + 5;
        let scalar = der
            .get(scalar_at..scalar_at + 32)
            .context("VAPID 私钥长度不足")?;
        let point = der
            .get(point_at..point_at + 65)
            .context("VAPID 公钥长度不足")?;
        if point.first() != Some(&0x04) {
            bail!("VAPID 公钥不是未压缩 P-256 点");
        }
        let generated = Self {
            private: URL_SAFE_NO_PAD.encode(scalar),
            public: URL_SAFE_NO_PAD.encode(point),
            subject: subject.trim().to_owned(),
        };
        VapidKeys::parse(&generated.private, &generated.public, &generated.subject)
            .context("生成的 VAPID 三元组无法签名")?;
        Ok(generated)
    }

    /// The only field that is ever answered: the browser's `applicationServerKey`.
    pub fn public_key(&self) -> &str {
        &self.public
    }

    /// Sealed into the encrypted slot; never answered, never logged.
    pub fn private_key(&self) -> &str {
        &self.private
    }

    /// Sealed alongside the pair; the sender requires it to sign.
    pub fn subject(&self) -> &str {
        &self.subject
    }
}

/// RFC 8292 application server identity.
#[derive(Debug, Clone)]
pub struct VapidKeys {
    private: Secret,
    public: Vec<u8>,
    subject: String,
}

impl VapidKeys {
    /// `private` is the base64url 32-octet P-256 scalar, `public` the base64url
    /// 65-octet uncompressed point, `subject` a `mailto:` or `https://` contact.
    pub fn parse(private: &str, public: &str, subject: &str) -> Result<Self> {
        let private = decode_base64url(private).context("VAPID 私钥不是有效的 base64url")?;
        if private.len() != 32 {
            bail!("VAPID 私钥必须是 32 字节 P-256 标量");
        }
        let public = decode_base64url(public).context("VAPID 公钥不是有效的 base64url")?;
        if public.len() != 65 || public.first() != Some(&0x04) {
            bail!("VAPID 公钥必须是 65 字节未压缩 P-256 公钥");
        }
        let subject = subject.trim();
        let subject_valid = (subject.starts_with("mailto:") && subject.len() > 7)
            || (subject.starts_with("https://") && subject.len() > 8);
        if !subject_valid {
            bail!("VAPID subject 必须是 mailto: 或 https:// 地址");
        }
        let keys = Self {
            private: Secret::from_bytes(private),
            public,
            subject: subject.to_string(),
        };
        keys.key_pair().context("VAPID 私钥与公钥不匹配")?;
        Ok(keys)
    }

    pub fn public_key_base64(&self) -> String {
        URL_SAFE_NO_PAD.encode(&self.public)
    }

    fn key_pair(&self) -> Result<signature::EcdsaKeyPair> {
        signature::EcdsaKeyPair::from_private_key_and_public_key(
            &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
            self.private.expose_bytes(),
            &self.public,
            &SystemRandom::new(),
        )
        .map_err(|_| anyhow!("VAPID 密钥无效"))
    }

    /// `Authorization: vapid t=<JWT>, k=<application server public key>`.
    fn authorization(&self, endpoint: &Url, now_unix: i64) -> Result<String> {
        let key_pair = self.key_pair()?;
        let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
            "aud": endpoint.origin().ascii_serialization(),
            "exp": now_unix.saturating_add(VAPID_TOKEN_TTL_SECONDS),
            "sub": self.subject,
        }))?);
        let signing_input = format!("{header}.{claims}");
        let signature = key_pair
            .sign(&SystemRandom::new(), signing_input.as_bytes())
            .map_err(|_| anyhow!("VAPID 签名失败"))?;
        Ok(format!(
            "vapid t={signing_input}.{}, k={}",
            URL_SAFE_NO_PAD.encode(signature.as_ref()),
            self.public_key_base64()
        ))
    }
}

fn hkdf_extract(salt: &[u8], ikm: &[u8]) -> Vec<u8> {
    hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, salt), ikm)
        .as_ref()
        .to_vec()
}

fn hkdf_expand(prk: &[u8], info: &[u8], length: usize) -> Vec<u8> {
    let key = hmac::Key::new(hmac::HMAC_SHA256, prk);
    let mut output = Vec::with_capacity(length);
    let mut previous: Vec<u8> = Vec::new();
    let mut counter = 1u8;
    while output.len() < length {
        let mut block = previous.clone();
        block.extend_from_slice(info);
        block.push(counter);
        previous = hmac::sign(&key, &block).as_ref().to_vec();
        output.extend_from_slice(&previous);
        counter = counter.wrapping_add(1);
        if counter == 0 {
            break;
        }
    }
    output.truncate(length);
    output
}

fn web_push_key_info(ua_public: &[u8], as_public: &[u8]) -> Vec<u8> {
    let mut info = Vec::with_capacity(WEB_PUSH_KEY_INFO_PREFIX.len() + 130);
    info.extend_from_slice(WEB_PUSH_KEY_INFO_PREFIX);
    info.extend_from_slice(ua_public);
    info.extend_from_slice(as_public);
    info
}

/// Builds an RFC 8291 `aes128gcm` body: `salt || rs || idlen || keyid || record`.
pub fn encrypt_web_push_payload(
    ua_public: &[u8],
    auth_secret: &[u8],
    plaintext: &[u8],
    rng: &dyn SecureRandom,
) -> Result<Vec<u8>> {
    if ua_public.len() != 65 || ua_public.first() != Some(&0x04) {
        bail!("Web Push p256dh 必须是 65 字节未压缩 P-256 公钥");
    }
    if plaintext.len() > MAX_WEB_PUSH_PLAINTEXT {
        bail!("Web Push 载荷超过 {MAX_WEB_PUSH_PLAINTEXT} 字节");
    }
    let ephemeral = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, rng)
        .map_err(|_| anyhow!("Web Push 临时密钥生成失败"))?;
    let as_public = ephemeral
        .compute_public_key()
        .map_err(|_| anyhow!("Web Push 临时公钥生成失败"))?
        .as_ref()
        .to_vec();
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, ua_public);
    let shared = agreement::agree_ephemeral(ephemeral, &peer, |material: &[u8]| material.to_vec())
        .map_err(|_| anyhow!("Web Push 共享密钥协商失败"))?;
    let mut salt = [0u8; 16];
    rng.fill(&mut salt)
        .map_err(|_| anyhow!("Web Push 盐值生成失败"))?;

    let prk_key = hkdf_extract(auth_secret, &shared);
    let ikm = hkdf_expand(&prk_key, &web_push_key_info(ua_public, &as_public), 32);
    let prk = hkdf_extract(&salt, &ikm);
    let cek = hkdf_expand(&prk, WEB_PUSH_CEK_INFO, 16);
    let nonce: [u8; 12] = hkdf_expand(&prk, WEB_PUSH_NONCE_INFO, 12)
        .try_into()
        .map_err(|_| anyhow!("Web Push 随机数长度无效"))?;

    let mut body = Vec::with_capacity(86 + plaintext.len() + 1 + 16);
    body.extend_from_slice(&salt);
    body.extend_from_slice(&WEB_PUSH_RECORD_SIZE.to_be_bytes());
    body.push(as_public.len() as u8);
    body.extend_from_slice(&as_public);

    let mut record = plaintext.to_vec();
    record.push(WEB_PUSH_RECORD_DELIMITER);
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_128_GCM, &cek)
            .map_err(|_| anyhow!("Web Push 内容密钥无效"))?,
    );
    key.seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(nonce),
        aead::Aad::empty(),
        &mut record,
    )
    .map_err(|_| anyhow!("Web Push 加密失败"))?;
    body.extend_from_slice(&record);
    Ok(body)
}

pub struct WebPushProvider {
    target: WebPushTarget,
    transport: Arc<dyn PushHttpTransport>,
}

impl WebPushProvider {
    pub fn new(target: WebPushTarget) -> Self {
        Self::with_transport(target, Arc::new(PinnedHttpTransport))
    }

    pub fn with_transport(target: WebPushTarget, transport: Arc<dyn PushHttpTransport>) -> Self {
        Self { target, transport }
    }
}

impl PushProvider for WebPushProvider {
    fn kind(&self) -> PushProviderKind {
        PushProviderKind::WebPush
    }

    fn target(&self) -> String {
        self.target.subscription.endpoint_host().to_string()
    }

    fn deliver<'a>(&'a self, event: &'a PushEvent) -> PushDeliveryFuture<'a> {
        Box::pin(async move {
            let endpoint = self.target.subscription.endpoint.clone();
            if let Err(error) = validate_public_endpoint(&endpoint, "Web Push 端点") {
                return PushOutcome::rejected(None, format!("{error:#}"), false);
            }
            let authorization = match self
                .target
                .vapid
                .authorization(&endpoint, chrono::Utc::now().timestamp())
            {
                Ok(authorization) => authorization,
                Err(_) => return PushOutcome::rejected(None, "VAPID 签名失败", false),
            };
            let payload = match bounded_payload(event, MAX_WEB_PUSH_PLAINTEXT) {
                Ok(payload) => payload,
                Err(_) => return PushOutcome::rejected(None, "Web Push 载荷过大", false),
            };
            let body = match encrypt_web_push_payload(
                &self.target.subscription.p256dh,
                self.target.subscription.auth.expose_bytes(),
                &payload,
                &SystemRandom::new(),
            ) {
                Ok(body) => body,
                Err(_) => return PushOutcome::rejected(None, "Web Push 加密失败", false),
            };
            let request = PushHttpRequest {
                endpoint,
                headers: vec![
                    ("authorization", authorization),
                    ("content-encoding", "aes128gcm".to_string()),
                    ("content-type", "application/octet-stream".to_string()),
                    ("ttl", "86400".to_string()),
                    (
                        "urgency",
                        if event.urgent { "high" } else { "normal" }.to_string(),
                    ),
                ],
                body,
            };
            let status = match self.transport.post(&request).await {
                Ok(response) => response.status,
                Err(error) => return PushOutcome::rejected(None, format!("{error:#}"), true),
            };
            match status {
                200..=299 => PushOutcome::Accepted,
                300..=399 => PushOutcome::rejected(Some(status), "Web Push 重定向被拒绝", false),
                404 | 410 => PushOutcome::rejected(Some(status), "Web Push 订阅已失效", false),
                413 => PushOutcome::rejected(Some(status), "Web Push 载荷过大", false),
                429 => PushOutcome::rejected(Some(status), "Web Push 限流", true),
                status if status >= 500 => {
                    PushOutcome::rejected(Some(status), "Web Push 服务端错误", true)
                }
                status => PushOutcome::rejected(Some(status), "Web Push 请求被拒绝", false),
            }
        })
    }
}

// ---------------------------------------------------------------------------
// APNs (interface only)
// ---------------------------------------------------------------------------

/// Reserved APNs identity.
///
/// Delivering requires HTTP/2 to `api.push.apple.com`, an ES256 provider token
/// and device tokens, none of which exist yet. The stub keeps the trait, the
/// configuration contract and the ledger vocabulary stable, and always reports
/// [`PushOutcome::Unsupported`] without opening a connection.
#[derive(Debug, Clone)]
pub struct ApnsTarget {
    topic: String,
}

impl ApnsTarget {
    pub fn parse(topic: &str) -> Result<Self> {
        let topic = topic.trim();
        let valid = (3..=255).contains(&topic.len())
            && topic
                .chars()
                .next()
                .is_some_and(|character| character.is_ascii_alphanumeric())
            && topic.chars().all(|character| {
                character.is_ascii_alphanumeric() || character == '.' || character == '-'
            });
        if !valid {
            bail!("APNs topic（Bundle ID）无效");
        }
        Ok(Self {
            topic: topic.to_string(),
        })
    }

    pub fn topic(&self) -> &str {
        &self.topic
    }
}

pub struct ApnsProvider {
    target: ApnsTarget,
}

impl ApnsProvider {
    pub fn new(target: ApnsTarget) -> Self {
        Self { target }
    }
}

impl PushProvider for ApnsProvider {
    fn kind(&self) -> PushProviderKind {
        PushProviderKind::Apns
    }

    fn target(&self) -> String {
        "api.push.apple.com".to_string()
    }

    fn deliver<'a>(&'a self, _event: &'a PushEvent) -> PushDeliveryFuture<'a> {
        let topic = self.target.topic().to_string();
        Box::pin(async move {
            PushOutcome::unsupported(format!(
                "APNs 仅保留接口：尚未实现 provider token 与 HTTP/2 投递（topic {topic}）"
            ))
        })
    }
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct WebPushTarget {
    pub subscription: WebPushSubscription,
    pub vapid: VapidKeys,
}

/// One browser subscription as the settings surface stores it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushSubscriptionInput {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
}

/// The raw layers [`PushDeliveryConfig::resolve`] reads: the environment and the
/// process-local settings surface. Values are unparsed on purpose so a bad one is
/// skipped with a key-free reason instead of killing the whole round.
#[derive(Debug, Clone, Default)]
pub struct PushInputs {
    pub enabled: bool,
    pub bark_link: Option<String>,
    pub bark_icon_url: Option<String>,
    pub vapid_public: Option<String>,
    pub vapid_private: Option<String>,
    pub vapid_subject: Option<String>,
    pub subscriptions: Vec<PushSubscriptionInput>,
    pub apns_topic: Option<String>,
    pub deep_link_base: Option<String>,
    pub poll_interval: Duration,
}

impl PushInputs {
    pub fn from_env() -> Self {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// Same reading as [`PushInputs::from_env`] over an injected source so tests
    /// never read or write the process environment.
    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let value = |name: &str| {
            lookup(name)
                .map(|raw| raw.trim().to_string())
                .filter(|raw| !raw.is_empty())
        };
        let bark_link = value(ENV_BARK_URL).map(|url| match value(ENV_BARK_KEY) {
            Some(key) if !url.contains("device_key=") => compose_bark_link(&url, &key),
            _ => url,
        });
        let subscriptions = match value(ENV_WEB_PUSH_SUBSCRIPTION) {
            Some(raw) => serde_json::from_str::<EnvSubscription>(&raw)
                .map(|subscription| {
                    vec![PushSubscriptionInput {
                        endpoint: subscription.endpoint,
                        p256dh: subscription.keys.p256dh,
                        auth: subscription.keys.auth,
                    }]
                })
                .unwrap_or_default(),
            None => match (
                value(ENV_WEB_PUSH_ENDPOINT),
                value(ENV_WEB_PUSH_P256DH),
                value(ENV_WEB_PUSH_AUTH),
            ) {
                (Some(endpoint), Some(p256dh), Some(auth)) => vec![PushSubscriptionInput {
                    endpoint,
                    p256dh,
                    auth,
                }],
                _ => Vec::new(),
            },
        };
        let enabled = !matches!(
            value(ENV_ENABLED),
            Some(raw) if matches!(raw.as_str(), "0" | "false" | "no" | "off")
        );
        let poll_interval = value(ENV_POLL_SECONDS)
            .and_then(|raw| raw.parse::<u64>().ok())
            .map(|seconds| Duration::from_secs(seconds).clamp(MIN_POLL_INTERVAL, MAX_POLL_INTERVAL))
            .unwrap_or(DEFAULT_POLL_INTERVAL);
        Self {
            enabled,
            bark_link,
            bark_icon_url: value(ENV_BARK_ICON_URL),
            vapid_public: value(ENV_VAPID_PUBLIC_KEY),
            vapid_private: value(ENV_VAPID_PRIVATE_KEY),
            vapid_subject: value(ENV_VAPID_SUBJECT),
            subscriptions,
            apns_topic: value(ENV_APNS_TOPIC),
            deep_link_base: value(ENV_DEEP_LINK_BASE),
            poll_interval,
        }
    }
}

#[derive(serde::Deserialize)]
struct EnvSubscription {
    endpoint: String,
    keys: EnvSubscriptionKeys,
}

#[derive(serde::Deserialize)]
struct EnvSubscriptionKeys {
    p256dh: String,
    auth: String,
}

/// `{server}/push?device_key={key}` — the link shape the Bark app hands out.
/// A self-hosted prefix (`https://host/bark`) stays in front of `/push`.
pub fn compose_bark_link(server: &str, key: &str) -> String {
    let server = server.trim_end_matches('/');
    if server.ends_with("/push") {
        format!("{server}?device_key={key}")
    } else {
        format!("{server}/push?device_key={key}")
    }
}

/// A Bark device key: the shape the app hands out, so the settings surface can
/// refuse an unusable key at save time instead of at delivery time.
pub fn is_bark_device_key(value: &str) -> bool {
    is_bark_key(value)
}

/// One round's channels, rebuilt from [`PushInputs`] before every poll.
#[derive(Clone)]
pub struct PushDeliveryConfig {
    pub enabled: bool,
    pub bark: Option<BarkTarget>,
    pub web_push: Vec<WebPushTarget>,
    pub apns: Option<ApnsTarget>,
    pub deep_link_base: Option<Url>,
    pub poll_interval: Duration,
    transport: Arc<dyn PushHttpTransport>,
}

impl fmt::Debug for PushDeliveryConfig {
    /// Channels and hosts only: a configuration never prints a key.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PushDeliveryConfig")
            .field("enabled", &self.enabled)
            .field("bark", &self.bark.as_ref().map(BarkTarget::endpoint_host))
            .field(
                "web_push",
                &self
                    .web_push
                    .iter()
                    .map(|target| target.subscription.endpoint_host())
                    .collect::<Vec<_>>(),
            )
            .field("apns", &self.apns.as_ref().map(ApnsTarget::topic))
            .field(
                "deep_link_base",
                &self.deep_link_base.as_ref().map(Url::as_str),
            )
            .field("poll_interval", &self.poll_interval)
            .finish()
    }
}

/// A resolved round plus the key-free reasons of every input that was skipped.
pub struct ResolvedPushDelivery {
    pub config: PushDeliveryConfig,
    pub issues: Vec<String>,
}

impl PushDeliveryConfig {
    /// Merges the environment and the settings surface. An invalid piece is
    /// dropped with a reason; it never disables the other channels.
    pub fn resolve(inputs: &PushInputs) -> ResolvedPushDelivery {
        let mut issues = Vec::new();
        let bark = match inputs.bark_link.as_deref() {
            Some(link) => {
                match BarkTarget::parse_with_icon(link, inputs.bark_icon_url.as_deref()) {
                    Ok(target) => Some(target),
                    Err(error) => {
                        issues.push(format!("Bark 未启用：{error:#}"));
                        None
                    }
                }
            }
            None => None,
        };
        let vapid = match (
            inputs.vapid_public.as_deref(),
            inputs.vapid_private.as_deref(),
            inputs.vapid_subject.as_deref(),
        ) {
            (Some(public), Some(private), Some(subject)) => {
                match VapidKeys::parse(private, public, subject) {
                    Ok(vapid) => Some(vapid),
                    Err(error) => {
                        issues.push(format!("Web Push 未启用：{error:#}"));
                        None
                    }
                }
            }
            (None, None, None) => None,
            // Web Push cannot sign without all three, so a partial set is
            // reported by name instead of being skipped in silence. The reason
            // never repeats a value.
            _ => {
                issues.push(format!("Web Push 未启用：{VAPID_INCOMPLETE_ISSUE}"));
                None
            }
        };
        let mut web_push = Vec::new();
        if let Some(vapid) = vapid {
            for subscription in &inputs.subscriptions {
                match WebPushSubscription::parse(
                    &subscription.endpoint,
                    &subscription.p256dh,
                    &subscription.auth,
                ) {
                    Ok(subscription) => web_push.push(WebPushTarget {
                        subscription,
                        vapid: vapid.clone(),
                    }),
                    Err(error) => issues.push(format!("Web Push 订阅已跳过：{error:#}")),
                }
            }
        }
        let apns = match inputs.apns_topic.as_deref() {
            Some(topic) => match ApnsTarget::parse(topic) {
                Ok(target) => Some(target),
                Err(error) => {
                    issues.push(format!("APNs 未启用：{error:#}"));
                    None
                }
            },
            None => None,
        };
        let deep_link_base = match inputs.deep_link_base.as_deref() {
            Some(base) => match Url::parse(base) {
                Ok(url)
                    if matches!(url.scheme(), "http" | "https")
                        && url.username().is_empty()
                        && url.password().is_none() =>
                {
                    Some(url)
                }
                _ => {
                    issues.push("深链接基址已跳过：需要不含登录信息的 HTTP(S) 地址".to_string());
                    None
                }
            },
            None => None,
        };
        ResolvedPushDelivery {
            config: Self {
                enabled: inputs.enabled,
                bark,
                web_push,
                apns,
                deep_link_base,
                poll_interval: inputs
                    .poll_interval
                    .clamp(MIN_POLL_INTERVAL, MAX_POLL_INTERVAL),
                transport: Arc::new(PinnedHttpTransport),
            },
            issues,
        }
    }

    /// Replaces the network seam. Tests inject a transport instead of weakening
    /// the production SSRF policy for a local mock.
    pub fn with_transport(mut self, transport: Arc<dyn PushHttpTransport>) -> Self {
        self.transport = transport;
        self
    }

    /// Enabled and holding at least one channel.
    pub fn is_active(&self) -> bool {
        self.enabled && (self.bark.is_some() || !self.web_push.is_empty() || self.apns.is_some())
    }

    /// Channel names with at least one provider.
    pub fn channels(&self) -> Vec<&'static str> {
        let mut channels = Vec::new();
        if self.bark.is_some() {
            channels.push(PushProviderKind::Bark.channel());
        }
        if !self.web_push.is_empty() {
            channels.push(PushProviderKind::WebPush.channel());
        }
        if self.apns.is_some() {
            channels.push(PushProviderKind::Apns.channel());
        }
        channels
    }

    /// One provider per configured browser subscription plus one Bark sender and
    /// the APNs stub. Rebuilt every round, so a subscription added in the settings
    /// surface applies to the next poll.
    pub fn providers(&self) -> Vec<Box<dyn PushProvider>> {
        let mut providers: Vec<Box<dyn PushProvider>> = Vec::new();
        if let Some(bark) = &self.bark {
            providers.push(Box::new(BarkProvider::with_transport(
                bark.clone(),
                self.transport.clone(),
            )));
        }
        for target in &self.web_push {
            providers.push(Box::new(WebPushProvider::with_transport(
                target.clone(),
                self.transport.clone(),
            )));
        }
        if let Some(apns) = &self.apns {
            providers.push(Box::new(ApnsProvider::new(apns.clone())));
        }
        providers
    }
}

// ---------------------------------------------------------------------------
// Delivery record
// ---------------------------------------------------------------------------

/// One attempt, already key-free: a host name and a static detail only. The
/// caller's ledger (`application::push::record_delivery`) is the only store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushDeliveryRecord {
    pub provider: PushProviderKind,
    /// Host only; a Bark path or any key is never copied here.
    pub target: String,
    /// Ledger label: the semantic (`turn_completed`) or `test`.
    pub event: String,
    pub episode_id: Option<String>,
    pub change_sequence: Option<i64>,
    pub outcome: PushOutcome,
}

impl PushDeliveryRecord {
    pub fn channel(&self) -> &'static str {
        self.provider.channel()
    }

    /// The ledger vocabulary the settings surface reads back.
    pub fn status(&self) -> &'static str {
        match self.outcome {
            PushOutcome::Accepted => "delivered",
            PushOutcome::Rejected { .. } => "failed",
            PushOutcome::Unsupported { .. } => "skipped",
        }
    }

    pub fn detail(&self) -> Option<&str> {
        self.outcome
            .detail()
            .map(str::trim)
            .filter(|detail| !detail.is_empty())
    }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/// How many `(episode, change_sequence)` pairs are remembered so one attention
/// fact can never become two banners.
const DELIVERED_MEMORY: usize = 512;

/// Background consumer of the Notification change journal.
///
/// The worker never writes notification facts: it advances a local cursor over
/// `NotificationEpisodeService::changes_since` and returns eligible events. The
/// caller owns the database lock (only around [`PushDeliveryWorker::collect_events`]),
/// the channel configuration (rebuilt every round) and the ledger.
#[derive(Debug)]
pub struct PushDeliveryWorker {
    cursor: Option<i64>,
    delivered: VecDeque<(String, i64)>,
}

impl Default for PushDeliveryWorker {
    fn default() -> Self {
        Self::new()
    }
}

impl PushDeliveryWorker {
    pub fn new() -> Self {
        Self {
            cursor: None,
            delivered: VecDeque::new(),
        }
    }

    /// Last journal sequence already considered; `None` before the first poll.
    pub fn cursor(&self) -> Option<i64> {
        self.cursor
    }

    /// Reads one bounded slug of the change journal and returns the events that
    /// pass the semantic and preference gates. The first poll only establishes a
    /// baseline so a Core upgrade or restart never replays old notifications as
    /// banners, and the cursor advances even while no channel is configured.
    pub fn collect_events(
        &mut self,
        database: &mut Database,
        deep_link_base: Option<&Url>,
    ) -> Result<Vec<PushEvent>> {
        let mut events = Vec::new();
        let service = NotificationEpisodeService::default();
        let Some(mut after) = self.cursor else {
            let baseline = service.changes_since(database, CURRENT_USER_ID, 0, 1)?;
            self.cursor = Some(baseline.through_change_sequence);
            return Ok(events);
        };
        let preference = service.preference(database)?;
        for _ in 0..MAX_CHANGE_PAGES {
            let batch =
                service.changes_since(database, CURRENT_USER_ID, after, CHANGE_PAGE_LIMIT)?;
            if batch.reset_required {
                self.cursor = Some(batch.next_change_sequence);
                return Ok(events);
            }
            for change in &batch.changes {
                self.cursor = Some(change.change_sequence);
                if let Some(event) = push_event_from_change(change, &preference, deep_link_base) {
                    if !self.already_delivered(&event) {
                        events.push(event);
                    }
                    if events.len() >= MAX_EVENT_BURST {
                        return Ok(events);
                    }
                }
            }
            self.cursor = Some(batch.next_change_sequence);
            after = batch.next_change_sequence;
            if !batch.has_more {
                break;
            }
        }
        Ok(events)
    }

    /// Delivers one event to every configured channel and returns the attempts
    /// the caller records in its ledger.
    ///
    /// An event is claimed once: a rejected attempt is recorded, never retried,
    /// because a banner is a collapsed attention signal rather than a queue.
    pub async fn deliver(
        &mut self,
        config: &PushDeliveryConfig,
        event: &PushEvent,
    ) -> Vec<PushDeliveryRecord> {
        if !config.is_active() || self.already_delivered(event) {
            return Vec::new();
        }
        self.mark_delivered(event);
        let providers = config.providers();
        Self::dispatch(&providers, event, None).await
    }

    /// Delivers the fixed test event on exactly the channels the gesture named.
    pub async fn deliver_test(
        &mut self,
        config: &PushDeliveryConfig,
        event: &PushEvent,
        channels: &[&str],
    ) -> Vec<PushDeliveryRecord> {
        if !config.is_active() {
            return Vec::new();
        }
        let providers = config.providers();
        Self::dispatch(&providers, event, Some(channels)).await
    }

    async fn dispatch(
        providers: &[Box<dyn PushProvider>],
        event: &PushEvent,
        channels: Option<&[&str]>,
    ) -> Vec<PushDeliveryRecord> {
        let mut records = Vec::with_capacity(providers.len());
        for provider in providers {
            if channels.is_some_and(|channels| !channels.contains(&provider.kind().channel())) {
                continue;
            }
            let outcome = provider.deliver(event).await;
            records.push(PushDeliveryRecord {
                provider: provider.kind(),
                target: truncated(&provider.target(), 64),
                event: event.event.clone(),
                episode_id: Some(event.episode_id.clone()),
                change_sequence: Some(event.change_sequence),
                outcome,
            });
        }
        records
    }

    fn already_delivered(&self, event: &PushEvent) -> bool {
        self.delivered.iter().any(|(episode, sequence)| {
            *episode == event.episode_id && *sequence == event.change_sequence
        })
    }

    fn mark_delivered(&mut self, event: &PushEvent) {
        if self.delivered.len() >= DELIVERED_MEMORY {
            self.delivered.pop_front();
        }
        self.delivered
            .push_back((event.episode_id.clone(), event.change_sequence));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    use crate::notification::{
        NotificationActionKind, NotificationActionView, NotificationChangeCause,
        NotificationEpisodeKind, NotificationEpisodeView, NotificationHeadsUpSignal,
        NotificationThreadView,
    };

    fn preference() -> NotificationPreference {
        NotificationPreference {
            heads_up_enabled: true,
            approval_heads_up_enabled: true,
            user_mention_heads_up_enabled: true,
            turn_completed_heads_up_enabled: true,
            turn_incomplete_heads_up_enabled: true,
            single_chat_heads_up_enabled: true,
            mission_needs_you_heads_up_enabled: true,
            mission_status_heads_up_enabled: true,
            task_status_heads_up_enabled: true,
            mission_statuses: vec!["completed".to_string()],
            task_statuses: vec!["completed".to_string()],
            version: 1,
            updated_at: "2026-01-01T00:00:00Z".to_string(),
        }
    }

    fn action(semantic: NotificationSemantic) -> NotificationActionView {
        NotificationActionView {
            action_id: "action-1".to_string(),
            kind: match semantic {
                NotificationSemantic::ApprovalPending => NotificationActionKind::OpenApproval,
                NotificationSemantic::MissionNeedsYou => NotificationActionKind::AcknowledgeOnly,
                _ => NotificationActionKind::OpenCampTurn,
            },
            available: true,
            camp_id: "thread-1".to_string(),
            camp_turn_id: Some("turn-1".to_string()),
            agent_run_id: Some("run-1".to_string()),
            message_id: None,
            approval_id: (semantic == NotificationSemantic::ApprovalPending)
                .then(|| "approval-1".to_string()),
            acknowledgement_id: None,
            observed_episode_version: 3,
            single_chat: None,
            subject: None,
        }
    }

    fn episode(semantic: NotificationSemantic) -> NotificationEpisodeView {
        NotificationEpisodeView {
            id: "episode-1".to_string(),
            kind: NotificationEpisodeKind::Approval,
            episode_version: 3,
            attention_revision: 2,
            change_sequence: 7,
            camp: NotificationThreadView {
                id: "thread-1".to_string(),
                title: "移动端推送".to_string(),
                channel_source: None,
            },
            camp_turn_id: Some("turn-1".to_string()),
            agent_run_id: Some("run-1".to_string()),
            primary_semantic: semantic,
            unread: true,
            resolved: false,
            satisfied: false,
            pending_approval_count: 1,
            mention_count: 0,
            unacknowledged_mention_count: 0,
            mention: None,
            reasons: Vec::new(),
            primary_action: action(semantic),
            secondary_actions: Vec::new(),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
        }
    }

    fn change(semantic: NotificationSemantic) -> NotificationEpisodeChange {
        NotificationEpisodeChange {
            change_sequence: 7,
            episode_id: "episode-1".to_string(),
            episode_version: 3,
            attention_revision: 2,
            operation: NotificationChangeOperation::Upsert,
            change_cause: NotificationChangeCause::OccurrenceAdmitted,
            heads_up_signal: Some(NotificationHeadsUpSignal {
                semantic,
                admitted_attention_revision: 2,
                action: action(semantic),
                mention: None,
            }),
            heads_up_invalidation: None,
            changed_at: "2026-01-01T00:00:00Z".to_string(),
            episode: Some(episode(semantic)),
        }
    }

    fn event() -> PushEvent {
        PushEvent {
            event: "turn_completed".to_string(),
            episode_id: "episode-1".to_string(),
            change_sequence: 7,
            semantic: NotificationSemantic::TurnCompleted,
            title: "任务完成".to_string(),
            body: "移动端推送".to_string(),
            urgent: false,
            thread_id: Some("thread-1".to_string()),
            approval_id: None,
            agent_run_id: Some("run-1".to_string()),
            deep_link: None,
        }
    }

    struct RecordingProvider {
        kind: PushProviderKind,
        target: String,
        outcome: PushOutcome,
    }

    impl PushProvider for RecordingProvider {
        fn kind(&self) -> PushProviderKind {
            self.kind
        }

        fn target(&self) -> String {
            self.target.clone()
        }

        fn deliver<'a>(&'a self, _event: &'a PushEvent) -> PushDeliveryFuture<'a> {
            let outcome = self.outcome.clone();
            Box::pin(async move { outcome })
        }
    }

    /// Endpoint, headers and raw body of one recorded request.
    type CapturedRequest = (Url, Vec<(&'static str, String)>, Vec<u8>);

    /// One recorded request plus the status the sender has to see.
    #[derive(Default)]
    struct MockTransport {
        requests: Mutex<Vec<PushHttpRequest>>,
        responder: Option<fn(&PushHttpRequest) -> PushHttpResponse>,
    }

    impl MockTransport {
        fn answering(responder: fn(&PushHttpRequest) -> PushHttpResponse) -> Arc<Self> {
            Arc::new(Self {
                requests: Mutex::new(Vec::new()),
                responder: Some(responder),
            })
        }

        fn captured(&self) -> Vec<CapturedRequest> {
            self.requests
                .lock()
                .expect("mock requests")
                .iter()
                .map(|request| {
                    (
                        request.endpoint.clone(),
                        request.headers.clone(),
                        request.body.clone(),
                    )
                })
                .collect()
        }
    }

    impl PushHttpTransport for MockTransport {
        fn post<'a>(
            &'a self,
            request: &'a PushHttpRequest,
        ) -> Pin<Box<dyn Future<Output = Result<PushHttpResponse>> + Send + 'a>> {
            let response = self
                .responder
                .map(|responder| responder(request))
                .unwrap_or(PushHttpResponse {
                    status: 200,
                    body: br#"{"code":200}"#.to_vec(),
                });
            self.requests
                .lock()
                .expect("mock requests")
                .push(PushHttpRequest {
                    endpoint: request.endpoint.clone(),
                    headers: request.headers.clone(),
                    body: request.body.clone(),
                });
            Box::pin(async move { Ok(response) })
        }
    }

    fn bark_inputs(transport: Arc<MockTransport>) -> PushDeliveryConfig {
        let inputs = PushInputs {
            enabled: true,
            bark_link: Some("https://api.day.app/AbCdEf123456".to_string()),
            poll_interval: DEFAULT_POLL_INTERVAL,
            ..PushInputs::default()
        };
        PushDeliveryConfig::resolve(&inputs)
            .config
            .with_transport(transport)
    }

    fn disabled_config() -> PushDeliveryConfig {
        PushDeliveryConfig::resolve(&PushInputs {
            enabled: false,
            poll_interval: DEFAULT_POLL_INTERVAL,
            ..PushInputs::default()
        })
        .config
    }

    // The reference owns this boundary in push-config.mjs; a private or reserved
    // answer here is an SSRF into the desktop's own services.
    #[test]
    fn public_push_hosts_exclude_loopback_private_and_reserved_answers() {
        for host in [
            "127.0.0.1",
            "0.0.0.0",
            "10.1.2.3",
            "100.64.0.1",
            "169.254.169.254",
            "172.20.0.1",
            "192.168.1.5",
            "198.18.0.7",
            "203.0.113.9",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fc00::1",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "64:ff9b::7f00:1",
            // 64:ff9b:1::/48 local-use NAT64: a translator would reach the v4 host.
            "64:ff9b:1::1",
            "64:ff9b:1:ffff::7f00:1",
            "2001:db8::1",
            "2002::1",
            "localhost",
            "app.local",
            "svc.internal",
            "metadata.goog",
            "service",
            "api.day.app:8080",
            "[::1]",
            "user@api.day.app",
        ] {
            assert!(!is_public_push_host(host), "{host} must not be a push host");
        }
        for host in [
            "api.day.app",
            "8.8.8.8",
            "1.1.1.1",
            "2606:4700:4700::1111",
            "fcm.googleapis.com",
        ] {
            assert!(is_public_push_host(host), "{host} must be a push host");
        }
    }

    // Bark link parsing owns key extraction: the endpoint that is stored and
    // logged never contains the device key, and a rejected link never echoes it.
    #[test]
    fn bark_links_separate_the_endpoint_from_the_device_key() {
        let cases = [
            (
                "https://api.day.app/AbCdEf123456",
                "https://api.day.app/push",
            ),
            (
                "https://api.day.app/AbCdEf123456/标题/内容",
                "https://api.day.app/push",
            ),
            (
                "https://bark.example.com/push?device_key=AbCdEf123456",
                "https://bark.example.com/push",
            ),
            (
                "https://bark.example.com/bark/push?device_key=AbCdEf123456",
                "https://bark.example.com/bark/push",
            ),
            (
                "复制这条链接：https://push.example.com/AbCdEf123456",
                "https://push.example.com/push",
            ),
        ];
        for (input, expected) in cases {
            let target = BarkTarget::parse(input).expect(input);
            assert_eq!(target.endpoint.as_str(), expected, "{input}");
            assert_eq!(target.key.expose_text(), "AbCdEf123456", "{input}");
            assert!(
                !target.endpoint.as_str().contains("AbCdEf123456"),
                "{input}"
            );
            // The persisted split is the server without `/push` plus the key, and
            // re-parsing their composition is the same channel: a stored pair is
            // round-tripped through the parser, never trusted as-is.
            let (server, key) = target.storage_split();
            assert_eq!(key, "AbCdEf123456", "{input}");
            assert!(!server.contains("AbCdEf123456"), "{input}");
            assert!(!server.ends_with("/push"), "{input}");
            let restored = BarkTarget::parse(&compose_bark_link(&server, &key)).expect("{input}");
            assert_eq!(restored.endpoint.as_str(), expected, "{input}");
            assert_eq!(restored.key.expose_text(), "AbCdEf123456", "{input}");
        }
        for rejected in [
            "https://127.0.0.1/AbCdEf123456",
            "https://localhost/AbCdEf123456",
            "https://192.168.1.5/AbCdEf123456",
            "https://user:pass@api.day.app/AbCdEf123456",
            "https://api.day.app/short",
            "https://api.day.app/AbCdEf123456#fragment",
            // A device key rides in the request: plain HTTP is never accepted,
            // not even for a public host.
            "http://api.day.app/AbCdEf123456",
            "http://8.8.8.8/push?device_key=AbCdEf123456",
            "没有链接",
        ] {
            let error = BarkTarget::parse(rejected).expect_err(rejected);
            assert!(!format!("{error:#}").contains("AbCdEf123456"), "{rejected}");
        }
    }

    #[test]
    fn web_push_subscriptions_require_https_public_endpoints_and_p256_keys() {
        let public_key = URL_SAFE_NO_PAD.encode([0x04u8; 65]);
        let auth = URL_SAFE_NO_PAD.encode([7u8; 16]);
        let valid = WebPushSubscription::parse(
            "https://fcm.googleapis.com/fcm/send/abc",
            &public_key,
            &auth,
        )
        .expect("a public HTTPS subscription is valid");
        assert_eq!(valid.endpoint_host(), "fcm.googleapis.com");

        for (endpoint, key, secret) in [
            (
                "http://fcm.googleapis.com/fcm/send/abc",
                public_key.clone(),
                auth.clone(),
            ),
            (
                "https://127.0.0.1/fcm/send/abc",
                public_key.clone(),
                auth.clone(),
            ),
            (
                "https://localhost/fcm/send/abc",
                public_key.clone(),
                auth.clone(),
            ),
            (
                "https://fcm.googleapis.com/fcm/send/abc",
                URL_SAFE_NO_PAD.encode([0x04u8; 64]),
                auth.clone(),
            ),
            (
                "https://fcm.googleapis.com/fcm/send/abc",
                public_key.clone(),
                URL_SAFE_NO_PAD.encode([7u8; 8]),
            ),
        ] {
            assert!(
                WebPushSubscription::parse(endpoint, &key, &secret).is_err(),
                "{endpoint} must be rejected"
            );
        }
    }

    // Only approval_pending / mission_needs_you / turn_completed / turn_failed
    // become banners, and each one is gated by the existing preference switches.
    #[test]
    fn push_events_follow_the_attention_semantics_and_the_preference_switches() {
        let base = preference();
        let delivered = [
            NotificationSemantic::ApprovalPending,
            NotificationSemantic::MissionNeedsYou,
            NotificationSemantic::TurnCompleted,
            NotificationSemantic::TurnFailed,
        ];
        for semantic in [
            NotificationSemantic::ApprovalPending,
            NotificationSemantic::UserMention,
            NotificationSemantic::TurnCompleted,
            NotificationSemantic::TurnFailed,
            NotificationSemantic::TurnIncomplete,
            NotificationSemantic::RunStopped,
            NotificationSemantic::RoundCompleted,
            NotificationSemantic::SingleChatReply,
            NotificationSemantic::MissionNeedsYou,
            NotificationSemantic::MissionStatusChanged,
            NotificationSemantic::TaskStatusChanged,
        ] {
            let event = push_event_from_change(&change(semantic), &base, None);
            assert_eq!(
                event.is_some(),
                delivered.contains(&semantic),
                "{semantic:?} must follow the banner policy"
            );
        }

        let gated = [
            NotificationSemantic::ApprovalPending,
            NotificationSemantic::MissionNeedsYou,
            NotificationSemantic::TurnCompleted,
            NotificationSemantic::TurnFailed,
        ];
        for semantic in gated {
            let mut global_off = preference();
            global_off.heads_up_enabled = false;
            assert!(
                push_event_from_change(&change(semantic), &global_off, None).is_none(),
                "{semantic:?} must respect the global switch"
            );
            let mut narrow_off = preference();
            match semantic {
                NotificationSemantic::ApprovalPending => {
                    narrow_off.approval_heads_up_enabled = false;
                }
                NotificationSemantic::MissionNeedsYou => {
                    narrow_off.mission_needs_you_heads_up_enabled = false;
                }
                NotificationSemantic::TurnCompleted => {
                    narrow_off.turn_completed_heads_up_enabled = false;
                }
                NotificationSemantic::TurnFailed => {
                    narrow_off.turn_incomplete_heads_up_enabled = false;
                }
                _ => unreachable!(),
            }
            assert!(
                push_event_from_change(&change(semantic), &narrow_off, None).is_none(),
                "{semantic:?} must respect its own switch"
            );
        }
    }

    #[test]
    fn push_events_carry_copy_deep_link_and_ignore_a_removed_episode() {
        let base_url = Url::parse("https://app.example.com/").expect("base url");
        let event = push_event_from_change(
            &change(NotificationSemantic::ApprovalPending),
            &preference(),
            Some(&base_url),
        )
        .expect("approval event");
        assert_eq!(event.title, "需要你确认");
        assert!(event.urgent);
        assert_eq!(event.body, "移动端推送");
        assert_eq!(event.tag(), "episode:episode-1");
        assert_eq!(event.approval_id.as_deref(), Some("approval-1"));
        assert_eq!(
            event.deep_link.as_deref(),
            Some("https://app.example.com/?episode=episode-1&thread=thread-1&approval=approval-1")
        );
        let payload = event.payload();
        assert_eq!(payload["data"]["semantic"], json!("approval_pending"));
        assert_eq!(payload["url"], json!(event.deep_link));

        let mut removed = change(NotificationSemantic::ApprovalPending);
        removed.operation = NotificationChangeOperation::Remove;
        removed.episode = None;
        assert!(push_event_from_change(&removed, &preference(), None).is_none());

        let mut mismatched = change(NotificationSemantic::ApprovalPending);
        if let Some(episode) = mismatched.episode.as_mut() {
            episode.primary_semantic = NotificationSemantic::TurnFailed;
        }
        assert!(push_event_from_change(&mismatched, &preference(), None).is_none());
    }

    // RFC 8291 encryption is proven from the user agent side: the test holds the
    // subscription private key, so a wrong label, salt or header offset fails.
    #[test]
    fn web_push_encrypts_rfc8291_aes128gcm_records() {
        let rng = SystemRandom::new();
        let ua_private =
            agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).expect("ua key");
        let ua_public = ua_private
            .compute_public_key()
            .expect("ua public")
            .as_ref()
            .to_vec();
        let auth = [7u8; 16];
        let plaintext: &[u8] = br#"{"title":"turn_completed","body":"payload"}"#;
        let body =
            encrypt_web_push_payload(&ua_public, &auth, plaintext, &rng).expect("encrypted body");

        assert_eq!(body.len(), 86 + plaintext.len() + 1 + 16);
        assert_eq!(&body[16..20], &WEB_PUSH_RECORD_SIZE.to_be_bytes());
        assert_eq!(body[20], 65);
        let salt = &body[..16];
        let as_public = &body[21..86];
        assert_eq!(as_public[0], 0x04);

        let shared = agreement::agree_ephemeral(
            ua_private,
            &agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, as_public),
            |material| material.to_vec(),
        )
        .expect("shared secret");
        let prk_key = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, &auth), &shared);
        let mut info = b"WebPush: info\0".to_vec();
        info.extend_from_slice(&ua_public);
        info.extend_from_slice(as_public);
        let mut block = Vec::new();
        block.extend_from_slice(&info);
        block.push(1);
        let ikm = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, prk_key.as_ref()), &block);
        let prk = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, salt), ikm.as_ref());
        let mut cek_info = b"Content-Encoding: aes128gcm\0".to_vec();
        cek_info.push(1);
        let cek = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, prk.as_ref()), &cek_info);
        let mut nonce_info = b"Content-Encoding: nonce\0".to_vec();
        nonce_info.push(1);
        let nonce = hmac::sign(
            &hmac::Key::new(hmac::HMAC_SHA256, prk.as_ref()),
            &nonce_info,
        );

        let mut record = body[86..].to_vec();
        let key = aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_128_GCM, &cek.as_ref()[..16]).expect("cek"),
        );
        let nonce: [u8; 12] = nonce.as_ref()[..12].try_into().expect("nonce");
        let opened = key
            .open_in_place(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::empty(),
                &mut record,
            )
            .expect("the record must authenticate");
        assert_eq!(opened.last(), Some(&WEB_PUSH_RECORD_DELIMITER));
        assert_eq!(&opened[..opened.len() - 1], plaintext);
    }

    #[test]
    fn web_push_rejects_oversized_plaintext_and_malformed_keys() {
        let rng = SystemRandom::new();
        let ua_private =
            agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).expect("ua key");
        let ua_public = ua_private
            .compute_public_key()
            .expect("ua public")
            .as_ref()
            .to_vec();
        let exact = vec![b'a'; MAX_WEB_PUSH_PLAINTEXT];
        let body = encrypt_web_push_payload(&ua_public, &[7u8; 16], &exact, &rng)
            .expect("the largest plaintext still fits one record");
        assert_eq!(body.len(), WEB_PUSH_RECORD_SIZE as usize);
        let oversized = vec![b'a'; MAX_WEB_PUSH_PLAINTEXT + 1];
        assert!(
            encrypt_web_push_payload(&ua_public, &[7u8; 16], &oversized, &rng).is_err(),
            "one octet more cannot fit the record"
        );
        assert!(
            encrypt_web_push_payload(&[0x04u8; 64], &[7u8; 16], b"{}", &rng).is_err(),
            "an uncompressed P-256 point is required"
        );
    }

    /// `(base64url private, base64url public)` VAPID material for tests.
    fn vapid_material() -> (String, String) {
        let rng = SystemRandom::new();
        let pkcs8 = signature::EcdsaKeyPair::generate_pkcs8(
            &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
            &rng,
        )
        .expect("vapid key pair");
        let der = pkcs8.as_ref();
        // ring's P-256 PKCS#8 template carries ECPrivateKey(0x04,0x20,scalar)
        // followed by the uncompressed public point. Both offsets are asserted by
        // VapidKeys::parse, which rejects a private key that does not match.
        let scalar_at = der
            .windows(2)
            .position(|window| window == [0x04, 0x20])
            .expect("ec private key octet string")
            + 2;
        let scalar = &der[scalar_at..scalar_at + 32];
        let point_at = der
            .windows(4)
            .position(|window| window == [0xa1, 0x44, 0x03, 0x42])
            .expect("ec public key octet string")
            + 5;
        let public = &der[point_at..point_at + 65];
        assert_eq!(public[0], 0x04);
        (
            URL_SAFE_NO_PAD.encode(scalar),
            URL_SAFE_NO_PAD.encode(public),
        )
    }

    /// One valid browser subscription: a real P-256 point and a 16-byte secret.
    fn subscription_material() -> (Url, String, String) {
        let ua_private =
            agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &SystemRandom::new())
                .expect("ua key");
        let point = ua_private
            .compute_public_key()
            .expect("ua public")
            .as_ref()
            .to_vec();
        (
            Url::parse("https://fcm.googleapis.com/fcm/send/fixture").expect("endpoint"),
            URL_SAFE_NO_PAD.encode(point),
            URL_SAFE_NO_PAD.encode([7u8; 16]),
        )
    }

    // RFC 8292 authorization is an ES256 JWT whose audience is the subscription
    // origin; the signature is verified with the public key from the same value.
    #[test]
    fn vapid_authorization_signs_a_verifiable_es256_jwt() {
        let (private, public) = vapid_material();
        let public = public.as_str();
        let keys = VapidKeys::parse(&private, public, "mailto:push@example.com")
            .expect("a consistent VAPID key pair");
        let endpoint = Url::parse("https://fcm.googleapis.com/fcm/send/abc").expect("endpoint");
        let authorization = keys
            .authorization(&endpoint, 1_700_000_000)
            .expect("authorization");
        let value = authorization
            .strip_prefix("vapid t=")
            .expect("RFC 8292 v2 authorization");
        let (token, advertised_key) = value.split_once(", k=").expect("public key parameter");
        assert_eq!(advertised_key, keys.public_key_base64());

        let mut parts = token.split('.');
        let header = parts.next().expect("header");
        let claims_segment = parts.next().expect("claims");
        let signature_part = parts.next().expect("signature");
        assert_eq!(
            serde_json::from_slice::<Value>(&decode_base64url(header).expect("header b64"))
                .expect("header json"),
            json!({"typ": "JWT", "alg": "ES256"})
        );
        let claims: Value =
            serde_json::from_slice(&decode_base64url(claims_segment).expect("claims b64"))
                .expect("json");
        assert_eq!(claims["aud"], json!("https://fcm.googleapis.com"));
        assert_eq!(
            claims["exp"],
            json!(1_700_000_000 + VAPID_TOKEN_TTL_SECONDS)
        );
        assert_eq!(claims["sub"], json!("mailto:push@example.com"));

        signature::UnparsedPublicKey::new(
            &signature::ECDSA_P256_SHA256_FIXED,
            &decode_base64url(public).expect("public key b64"),
        )
        .verify(
            format!("{header}.{claims_segment}").as_bytes(),
            &decode_base64url(signature_part).expect("signature b64"),
        )
        .expect("ES256 signature over the signing input");
    }

    // A browser subscription registered in the settings surface is what Web Push
    // encrypts for: the request carries the RFC 8292 authorization, the RFC 8188
    // `aes128gcm` body and the endpoint the user's browser registered.
    #[tokio::test]
    async fn a_registered_subscription_is_the_web_push_destination() {
        let (private, public) = vapid_material();
        let (endpoint, p256dh, auth) = subscription_material();
        let inputs = PushInputs {
            enabled: true,
            vapid_public: Some(public),
            vapid_private: Some(private),
            vapid_subject: Some("mailto:push@example.com".to_string()),
            subscriptions: vec![PushSubscriptionInput {
                endpoint: endpoint.to_string(),
                p256dh,
                auth,
            }],
            poll_interval: DEFAULT_POLL_INTERVAL,
            ..PushInputs::default()
        };
        let resolved = PushDeliveryConfig::resolve(&inputs);
        assert!(resolved.issues.is_empty(), "{:?}", resolved.issues);
        assert_eq!(resolved.config.channels(), vec!["webpush"]);
        let transport = MockTransport::answering(|_request| PushHttpResponse {
            status: 201,
            body: Vec::new(),
        });
        let config = resolved.config.with_transport(transport.clone());

        let mut worker = PushDeliveryWorker::new();
        let records = worker.deliver(&config, &event()).await;
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].channel(), "webpush");
        assert_eq!(records[0].status(), "delivered");
        assert_eq!(records[0].target, "fcm.googleapis.com");

        let captured = transport.captured();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].0, endpoint);
        let headers: std::collections::HashMap<_, _> = captured[0]
            .1
            .iter()
            .map(|(name, value)| (*name, value.as_str()))
            .collect();
        assert!(
            headers["authorization"].starts_with("vapid t="),
            "{headers:?}"
        );
        assert_eq!(headers["content-encoding"], "aes128gcm");
        assert_eq!(headers["ttl"], "86400");
        assert_eq!(headers["urgency"], "normal");
        // salt(16) + rs(4) + idlen(1) + keyid(65) + record(> tag)
        assert!(captured[0].2.len() > 86);
        assert_eq!(&captured[0].2[16..20], &WEB_PUSH_RECORD_SIZE.to_be_bytes());

        // A dead subscription is a failure the section can show, not a silent drop.
        let expired = MockTransport::answering(|_request| PushHttpResponse {
            status: 410,
            body: Vec::new(),
        });
        let mut worker = PushDeliveryWorker::new();
        let failed = worker
            .deliver(&config.clone().with_transport(expired), &event())
            .await;
        assert_eq!(failed[0].status(), "failed");
        assert_eq!(failed[0].detail(), Some("Web Push 订阅已失效"));
    }

    // A test gesture delivers the fixed event on exactly the channels it named,
    // through an injected transport: the production SSRF policy stays untouched
    // and no bytes leave the process.
    #[tokio::test]
    async fn a_test_gesture_delivers_one_fixed_event_per_named_channel() {
        let transport = MockTransport::answering(|_request| PushHttpResponse {
            status: 200,
            body: br#"{"code":200,"message":"success"}"#.to_vec(),
        });
        let config = bark_inputs(transport.clone());
        let mut worker = PushDeliveryWorker::new();
        let test_event = PushEvent::test_event(None);

        let records = worker.deliver_test(&config, &test_event, &["bark"]).await;
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].channel(), "bark");
        assert_eq!(records[0].status(), "delivered");
        assert_eq!(records[0].event, "test");
        assert!(records[0].detail().is_none());

        // The Bark request carries the device key in its body only, and the
        // endpoint the sender uses never contains it.
        let captured = transport.captured();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].0.as_str(), "https://api.day.app/push");
        let body: Value = serde_json::from_slice(&captured[0].2).expect("bark body");
        assert_eq!(body["device_key"], json!("AbCdEf123456"));
        assert_eq!(body["title"], json!("推送测试"));

        // A gesture naming a channel that is not configured sends nothing.
        assert!(
            worker
                .deliver_test(&config, &test_event, &["webpush"])
                .await
                .is_empty()
        );
        assert_eq!(transport.captured().len(), 1);
    }

    // One attention fact is one banner: the same episode and change sequence is
    // delivered once even when the journal is read again, and a disabled or
    // unconfigured channel delivers nothing.
    #[tokio::test]
    async fn one_attention_fact_is_delivered_once_and_never_without_a_channel() {
        let transport = MockTransport::answering(|_request| PushHttpResponse {
            status: 200,
            body: br#"{"code":200}"#.to_vec(),
        });
        let config = bark_inputs(transport.clone());
        let mut worker = PushDeliveryWorker::new();
        let event = event();

        let first = worker.deliver(&config, &event).await;
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].status(), "delivered");
        assert_eq!(first[0].event, "turn_completed");
        // The same fact again, and a different change sequence for the same episode.
        assert!(worker.deliver(&config, &event).await.is_empty());
        assert_eq!(transport.captured().len(), 1);
        let mut next = event.clone();
        next.change_sequence = event.change_sequence + 1;
        assert_eq!(worker.deliver(&config, &next).await.len(), 1);
        assert_eq!(transport.captured().len(), 2);

        // Nothing configured: the fact is not marked as delivered either.
        let mut idle = PushDeliveryWorker::new();
        assert!(idle.deliver(&disabled_config(), &event).await.is_empty());
        assert_eq!(idle.deliver(&config, &event).await.len(), 1);
    }

    // A restart never replays history: the first poll only records the durable
    // high-water mark, and a disabled channel still advances it so enabling push
    // later cannot burst older notifications. This is a cursor/restart contract,
    // so it owns a real schema instead of a pure function.
    #[test]
    fn the_first_poll_only_establishes_a_baseline_and_advances_while_idle() {
        let directory =
            std::env::temp_dir().join(format!("rovai-push-delivery-{}", uuid::Uuid::new_v4()));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        let mut worker = PushDeliveryWorker::new();
        assert_eq!(worker.cursor(), None);
        assert!(
            worker
                .collect_events(&mut database, None)
                .expect("baseline poll")
                .is_empty(),
            "the first poll never replays the journal"
        );
        assert_eq!(
            worker.cursor(),
            Some(0),
            "the baseline is the current sequence"
        );
        assert!(
            worker
                .collect_events(&mut database, None)
                .expect("idle poll")
                .is_empty()
        );
        assert_eq!(worker.cursor(), Some(0));
        drop(database);
        std::fs::remove_dir_all(&directory).ok();
    }

    #[tokio::test]
    async fn dispatch_records_every_provider_without_credentials() {
        let providers: Vec<Box<dyn PushProvider>> = vec![
            Box::new(RecordingProvider {
                kind: PushProviderKind::Bark,
                target: "api.day.app".to_string(),
                outcome: PushOutcome::rejected(Some(429), "Bark 限流", true),
            }),
            Box::new(RecordingProvider {
                kind: PushProviderKind::Apns,
                target: "api.push.apple.com".to_string(),
                outcome: PushOutcome::unsupported("APNs 仅保留接口"),
            }),
        ];
        let records = PushDeliveryWorker::dispatch(&providers, &event(), None).await;
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].provider, PushProviderKind::Bark);
        assert_eq!(records[0].status(), "failed");
        assert_eq!(records[0].outcome.status(), Some(429));
        assert!(records[0].outcome.retryable());
        assert_eq!(records[0].detail(), Some("Bark 限流"));
        assert_eq!(records[1].status(), "skipped");
        assert_eq!(records[1].channel(), "apns");
        assert_eq!(records[1].episode_id.as_deref(), Some("episode-1"));
    }

    // A key must never be printable: Debug is redacted and the only safe
    // correlation value is a truncated digest.
    #[test]
    fn secrets_are_redacted_and_errors_never_echo_them() {
        let secret = Secret::from_text("AbCdEf123456");
        assert_eq!(format!("{secret:?}"), "Secret([redacted])");
        assert_eq!(secret.fingerprint().len(), 16);
        assert_ne!(secret.fingerprint(), "AbCdEf123456");

        let target = BarkTarget::parse("https://api.day.app/AbCdEf123456").expect("bark target");
        let debug = format!("{target:?}");
        assert!(!debug.contains("AbCdEf123456"), "{debug}");
        assert!(debug.contains("[redacted]"), "{debug}");

        let resolved = PushDeliveryConfig::resolve(&PushInputs {
            enabled: true,
            bark_link: Some("https://api.day.app/AbCdEf123456".to_string()),
            poll_interval: DEFAULT_POLL_INTERVAL,
            ..PushInputs::default()
        });
        assert!(resolved.issues.is_empty());
        assert!(resolved.config.is_active());
        let debug = format!("{:?}", resolved.config);
        assert!(!debug.contains("AbCdEf123456"), "{debug}");
        assert!(debug.contains("api.day.app"), "{debug}");
        assert!(
            resolved
                .config
                .bark
                .as_ref()
                .is_some_and(|bark| bark.endpoint.as_str() == "https://api.day.app/push"),
            "the stored endpoint never carries the key"
        );
    }

    // Environment first, settings surface second: a bad layer is skipped with a
    // key-free reason instead of disabling the channels that are valid.
    #[test]
    fn environment_and_surface_layers_resolve_independently() {
        let inputs = PushInputs::from_lookup(|name| match name {
            ENV_ENABLED => Some("0".to_string()),
            ENV_BARK_URL => Some("https://api.day.app/AbCdEf123456".to_string()),
            ENV_POLL_SECONDS => Some("9999".to_string()),
            _ => None,
        });
        assert!(!inputs.enabled, "an explicit switch wins");
        assert_eq!(inputs.poll_interval, MAX_POLL_INTERVAL);
        assert_eq!(
            inputs.bark_link.as_deref(),
            Some("https://api.day.app/AbCdEf123456")
        );

        let resolved = PushDeliveryConfig::resolve(&inputs);
        assert!(!resolved.config.is_active(), "the global switch wins");

        // A surface link that the sender would refuse is reported, not fatal, and
        // the reason never repeats the key.
        let refused = PushDeliveryConfig::resolve(&PushInputs {
            enabled: true,
            bark_link: Some("https://192.168.1.5/AbCdEf123456".to_string()),
            apns_topic: Some("../escape".to_string()),
            vapid_public: Some("not-a-key".to_string()),
            vapid_private: Some("not-a-key".to_string()),
            vapid_subject: Some("mailto:push@example.com".to_string()),
            poll_interval: DEFAULT_POLL_INTERVAL,
            ..PushInputs::default()
        });
        assert!(refused.config.bark.is_none());
        assert!(refused.config.web_push.is_empty());
        assert!(refused.config.apns.is_none());
        assert!(refused.issues.len() >= 3, "{:?}", refused.issues);
        for issue in &refused.issues {
            assert!(!issue.contains("AbCdEf123456"), "{issue}");
        }

        // The link composer is the one shape the sender understands.
        assert_eq!(
            compose_bark_link("https://bark.example.test/bark/", "AbCdEf123456"),
            "https://bark.example.test/bark/push?device_key=AbCdEf123456"
        );
        assert!(is_bark_device_key("AbCdEf123456"));
        assert!(!is_bark_device_key("short"));
    }

    // Web Push needs all three VAPID values. A partial set is reported by field
    // name and never silently treated as "no Web Push": the operator has to see
    // that a value they already exported is being ignored.
    #[test]
    fn a_partial_vapid_triple_is_reported_instead_of_skipped() {
        let (private, public) = vapid_material();
        let subject = "mailto:push@example.com".to_string();
        let resolved = PushDeliveryConfig::resolve(&PushInputs {
            enabled: true,
            vapid_public: Some(public.clone()),
            vapid_private: Some(private.clone()),
            vapid_subject: None,
            poll_interval: DEFAULT_POLL_INTERVAL,
            ..PushInputs::default()
        });
        assert!(resolved.config.web_push.is_empty());
        assert_eq!(
            resolved.issues,
            vec![format!("Web Push 未启用：{VAPID_INCOMPLETE_ISSUE}")]
        );
        for missing in [
            PushInputs {
                vapid_public: None,
                vapid_private: Some(private.clone()),
                vapid_subject: Some(subject.clone()),
                ..PushInputs::default()
            },
            PushInputs {
                vapid_public: Some(public.clone()),
                vapid_private: None,
                vapid_subject: Some(subject.clone()),
                ..PushInputs::default()
            },
        ] {
            let resolved = PushDeliveryConfig::resolve(&missing);
            assert_eq!(
                resolved.issues,
                vec![format!("Web Push 未启用：{VAPID_INCOMPLETE_ISSUE}")]
            );
            assert!(resolved.config.web_push.is_empty());
            // The reason names the fields and repeats no value.
            for issue in &resolved.issues {
                assert!(!issue.contains(&private), "{issue}");
                assert!(!issue.contains(&public), "{issue}");
                assert!(!issue.contains(&subject), "{issue}");
            }
        }
        // The complete triple stays silent.
        let complete = PushDeliveryConfig::resolve(&PushInputs {
            enabled: true,
            vapid_public: Some(public),
            vapid_private: Some(private),
            vapid_subject: Some(subject),
            poll_interval: DEFAULT_POLL_INTERVAL,
            ..PushInputs::default()
        });
        assert_eq!(complete.issues, Vec::<String>::new());
    }

    // No Bark server, public or private, is reachable over plain HTTP: the device
    // key travels in that request.
    #[test]
    fn bark_servers_are_https_only() {
        for rejected in [
            "http://api.day.app/AbCdEf123456",
            "http://bark.example.test/push?device_key=AbCdEf123456",
        ] {
            let error = BarkTarget::parse(rejected).expect_err(rejected);
            assert!(
                format!("{error:#}").contains("HTTPS"),
                "{rejected} must be refused for a plain-HTTP transport"
            );
            assert!(!format!("{error:#}").contains("AbCdEf123456"), "{rejected}");
        }
        let resolved = PushDeliveryConfig::resolve(&PushInputs {
            enabled: true,
            bark_link: Some("http://api.day.app/AbCdEf123456".to_string()),
            poll_interval: DEFAULT_POLL_INTERVAL,
            ..PushInputs::default()
        });
        assert!(resolved.config.bark.is_none());
        assert!(
            resolved
                .issues
                .iter()
                .any(|issue| issue.starts_with("Bark 未启用")),
            "{:?}",
            resolved.issues
        );
        for issue in &resolved.issues {
            assert!(!issue.contains("AbCdEf123456"), "{issue}");
        }
    }
}
