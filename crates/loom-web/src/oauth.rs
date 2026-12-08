//! Provider code exchange. Only verified profile data leaves this module;
//! neither the access token nor the local browser proof is a Loom session.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Response, redirect::Policy};
use serde::{Deserialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fmt,
    sync::Mutex,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use url::Url;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OAuthProvider {
    Github,
    Google,
}
impl OAuthProvider {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "github" => Some(Self::Github),
            "google" => Some(Self::Google),
            _ => None,
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Google => "google",
        }
    }
}
pub enum OAuthIntent {
    Login,
    ClaimOwner { bootstrap_code: Option<String> },
    BindSelf { user_id: String },
    RedeemInvite { invite_token: String },
}
pub struct VerifiedOAuthIdentity {
    pub provider: OAuthProvider,
    pub subject: String,
    pub display_name: String,
    pub login: Option<String>,
    pub email: Option<String>,
    pub email_verified: bool,
    pub avatar_url: Option<String>,
}
pub struct StartOAuthResult {
    pub redirect_url: String,
    pub set_cookie: String,
}
#[derive(Clone, Copy, Debug)]
pub struct OAuthError(pub &'static str);
impl OAuthError {
    pub fn code(&self) -> &'static str {
        self.0
    }
}
impl fmt::Display for OAuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for OAuthError {}
type Result<T> = std::result::Result<T, OAuthError>;
struct ProviderConfig {
    id: String,
    secret: String,
    authorization: Url,
    token: Url,
    identity: Url,
}
pub struct OAuthConfig {
    github: Option<ProviderConfig>,
    google: Option<ProviderConfig>,
    origin: Option<String>,
}
fn nonempty(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|v| !v.trim().is_empty())
}
fn loopback(url: &Url) -> bool {
    matches!(url.host(), Some(url::Host::Ipv4(ip)) if ip.is_loopback())
        || matches!(url.host(), Some(url::Host::Ipv6(ip)) if ip.is_loopback())
        || url.host_str() == Some("localhost")
}
fn clean_origin(url: &Url) -> bool {
    url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path() == "/"
}
impl OAuthConfig {
    pub fn from_env() -> Self {
        fn config(provider: OAuthProvider) -> Option<ProviderConfig> {
            let name = provider.name().to_ascii_uppercase();
            let local = nonempty("LOOM_OAUTH_ALLOW_TEST_ENDPOINTS").as_deref() == Some("1");
            fn endpoint(key: &str, default: &str, local: bool, suffix: &str) -> Option<Url> {
                if let Some(raw) = nonempty(key) {
                    let url = Url::parse(&raw).ok()?;
                    if !local
                        || !clean_origin(&url)
                        || !loopback(&url)
                        || !matches!(url.scheme(), "http" | "https")
                    {
                        return None;
                    }
                    return url.join(suffix).ok();
                }
                Url::parse(default).ok()
            }
            let (authorize, token, profile, ap, tp, pp) = match provider {
                OAuthProvider::Github => (
                    "https://github.com/login/oauth/authorize",
                    "https://github.com/login/oauth/access_token",
                    "https://api.github.com/user",
                    "/login/oauth/authorize",
                    "/login/oauth/access_token",
                    "/user",
                ),
                OAuthProvider::Google => (
                    "https://accounts.google.com/o/oauth2/v2/auth",
                    "https://oauth2.googleapis.com/token",
                    "https://openidconnect.googleapis.com/v1/userinfo",
                    "/o/oauth2/v2/auth",
                    "/token",
                    "/oauth2/v3/userinfo",
                ),
            };
            let base = format!("LOOM_{name}_OAUTH_BASE_URL");
            Some(ProviderConfig {
                id: nonempty(&format!("LOOM_{name}_CLIENT_ID"))?,
                secret: nonempty(&format!("LOOM_{name}_CLIENT_SECRET"))?,
                authorization: endpoint(&base, authorize, local, ap)?,
                token: endpoint(&base, token, local, tp)?,
                identity: endpoint(&format!("LOOM_{name}_API_BASE_URL"), profile, local, pp)?,
            })
        }
        Self {
            github: config(OAuthProvider::Github),
            google: config(OAuthProvider::Google),
            origin: nonempty("LOOM_OAUTH_CALLBACK_ORIGIN"),
        }
    }
}
struct Pending {
    provider: OAuthProvider,
    intent: OAuthIntent,
    expires: Instant,
    verifier: String,
    callback: String,
    browser_hash: [u8; 32],
}
pub struct OAuthManager {
    config: OAuthConfig,
    client: Option<Client>,
    pending: Mutex<HashMap<String, Pending>>,
}
fn random() -> Result<String> {
    let mut b = [0; 32];
    getrandom::fill(&mut b).map_err(|_| OAuthError("oauth_rng_unavailable"))?;
    Ok(URL_SAFE_NO_PAD.encode(b))
}
fn cookie_name(state: &str) -> String {
    format!("loom_oauth_{state}")
}
async fn json<T: DeserializeOwned>(mut response: Response) -> Result<T> {
    if !response.status().is_success() {
        return Err(OAuthError("oauth_provider_rejected"));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| OAuthError("oauth_response_failed"))?
    {
        if bytes.len() + chunk.len() > 64 * 1024 {
            return Err(OAuthError("oauth_response_too_large"));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| OAuthError("oauth_invalid_response"))
}
impl OAuthManager {
    pub fn new(config: OAuthConfig) -> Self {
        let client = Client::builder()
            .user_agent("Loom-Cloud-Auth")
            .redirect(Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .ok();
        Self {
            config,
            client,
            pending: Mutex::new(HashMap::new()),
        }
    }
    fn provider(&self, p: OAuthProvider) -> Result<&ProviderConfig> {
        match p {
            OAuthProvider::Github => self.config.github.as_ref(),
            OAuthProvider::Google => self.config.google.as_ref(),
        }
        .ok_or(OAuthError("oauth_provider_disabled"))
    }
    pub fn providers_enabled(&self) -> (bool, bool) {
        (
            self.client.is_some() && self.config.github.is_some(),
            self.client.is_some() && self.config.google.is_some(),
        )
    }
    pub fn start(
        &self,
        provider: OAuthProvider,
        intent: OAuthIntent,
        callback_origin: &str,
        secure_cookie: bool,
    ) -> Result<StartOAuthResult> {
        let config = self.provider(provider)?;
        if self.client.is_none() {
            return Err(OAuthError("oauth_client_unavailable"));
        }
        if matches!(&intent, OAuthIntent::ClaimOwner { .. }) && provider != OAuthProvider::Github {
            return Err(OAuthError("owner_requires_github"));
        }
        let origin = Url::parse(self.config.origin.as_deref().unwrap_or(callback_origin))
            .map_err(|_| OAuthError("oauth_invalid_origin"))?;
        let secure = origin.scheme() == "https";
        if !clean_origin(&origin)
            || !(secure || origin.scheme() == "http" && loopback(&origin) && !secure_cookie)
        {
            return Err(OAuthError("oauth_https_required"));
        }
        let callback = origin
            .join(&format!("/api/v1/auth/oauth/{}/callback", provider.name()))
            .map_err(|_| OAuthError("oauth_invalid_origin"))?
            .to_string();
        let state = random()?;
        let verifier = random()?;
        let browser = random()?;
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let mut redirect = config.authorization.clone();
        redirect
            .query_pairs_mut()
            .append_pair("client_id", &config.id)
            .append_pair("response_type", "code")
            .append_pair("redirect_uri", &callback)
            .append_pair(
                "scope",
                match provider {
                    OAuthProvider::Github => "read:user",
                    OAuthProvider::Google => "openid email profile",
                },
            )
            .append_pair("state", &state)
            .append_pair("code_challenge_method", "S256")
            .append_pair("code_challenge", &challenge);
        let now = Instant::now();
        let mut entries = self
            .pending
            .lock()
            .map_err(|_| OAuthError("oauth_unavailable"))?;
        entries.retain(|_, v| v.expires > now);
        if entries.len() >= 256 {
            return Err(OAuthError("oauth_capacity"));
        }
        let set_cookie = format!(
            "{}={browser}; HttpOnly; SameSite=Lax; Path=/api/v1/auth/oauth; Max-Age=600{}",
            cookie_name(&state),
            if secure { "; Secure" } else { "" }
        );
        entries.insert(
            state,
            Pending {
                provider,
                intent,
                expires: now + Duration::from_secs(600),
                callback,
                verifier,
                browser_hash: Sha256::digest(browser.as_bytes()).into(),
            },
        );
        Ok(StartOAuthResult {
            redirect_url: redirect.into(),
            set_cookie,
        })
    }
    pub async fn complete(
        &self,
        provider: OAuthProvider,
        code: &str,
        state: &str,
        cookie_header: Option<&str>,
    ) -> Result<(OAuthIntent, VerifiedOAuthIdentity)> {
        if state.len() != 43
            || !state
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            || code.is_empty()
            || code.len() > 2048
        {
            return Err(OAuthError("oauth_invalid_state"));
        }
        let key = cookie_name(state);
        let mut candidates = cookie_header
            .unwrap_or("")
            .split(';')
            .filter_map(|part| part.trim().split_once('='))
            .filter(|(k, _)| *k == key);
        let proof = candidates
            .next()
            .map(|(_, v)| v)
            .filter(|v| v.len() == 43)
            .ok_or(OAuthError("oauth_invalid_state"))?;
        if candidates.next().is_some() {
            return Err(OAuthError("oauth_invalid_state"));
        }
        let pending = {
            let mut entries = self
                .pending
                .lock()
                .map_err(|_| OAuthError("oauth_unavailable"))?;
            let value = entries
                .get(state)
                .ok_or(OAuthError("oauth_invalid_state"))?;
            let digest: [u8; 32] = Sha256::digest(proof.as_bytes()).into();
            if value.expires <= Instant::now()
                || value.provider != provider
                || !bool::from(value.browser_hash.ct_eq(&digest))
            {
                return Err(OAuthError("oauth_invalid_state"));
            }
            entries
                .remove(state)
                .ok_or(OAuthError("oauth_invalid_state"))?
        };
        let config = self.provider(provider)?;
        let client = self
            .client
            .as_ref()
            .ok_or(OAuthError("oauth_unavailable"))?;
        let response = client
            .post(config.token.clone())
            .header("Accept", "application/json")
            .form(&[
                ("client_id", config.id.as_str()),
                ("client_secret", config.secret.as_str()),
                ("code", code),
                ("code_verifier", pending.verifier.as_str()),
                ("redirect_uri", pending.callback.as_str()),
                ("grant_type", "authorization_code"),
            ])
            .send()
            .await
            .map_err(|_| OAuthError("oauth_exchange_failed"))?;
        #[derive(Deserialize)]
        struct Token {
            access_token: String,
            token_type: String,
        }
        let token: Token = json(response).await?;
        if token.access_token.is_empty() || !token.token_type.eq_ignore_ascii_case("bearer") {
            return Err(OAuthError("oauth_invalid_token"));
        }
        let response = client
            .get(config.identity.clone())
            .bearer_auth(token.access_token)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|_| OAuthError("oauth_profile_failed"))?;
        let profile = match provider {
            OAuthProvider::Github => {
                #[derive(Deserialize)]
                struct Profile {
                    id: u64,
                    login: String,
                    name: Option<String>,
                    email: Option<String>,
                    avatar_url: Option<String>,
                }
                let p: Profile = json(response).await?;
                if p.id == 0 || p.login.is_empty() {
                    return Err(OAuthError("oauth_invalid_profile"));
                }
                VerifiedOAuthIdentity {
                    provider,
                    subject: p.id.to_string(),
                    display_name: p.name.unwrap_or_else(|| p.login.clone()),
                    login: Some(p.login),
                    email: p.email,
                    email_verified: false,
                    avatar_url: p.avatar_url,
                }
            }
            OAuthProvider::Google => {
                #[derive(Deserialize)]
                struct Profile {
                    sub: String,
                    email: String,
                    email_verified: bool,
                    name: Option<String>,
                    picture: Option<String>,
                }
                let p: Profile = json(response).await?;
                if !p.email_verified || p.email.is_empty() || p.sub.is_empty() || p.sub.len() > 255
                {
                    return Err(OAuthError("oauth_unverified_profile"));
                }
                VerifiedOAuthIdentity {
                    provider,
                    subject: p.sub,
                    display_name: p.name.unwrap_or_else(|| p.email.clone()),
                    login: None,
                    email: Some(p.email),
                    email_verified: true,
                    avatar_url: p.picture,
                }
            }
        };
        Ok((pending.intent, profile))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> OAuthManager {
        let url = Url::parse("http://127.0.0.1:1/").unwrap();
        OAuthManager::new(OAuthConfig {
            github: Some(ProviderConfig {
                id: "app".into(),
                secret: "fixture".into(),
                authorization: url.clone(),
                token: url.clone(),
                identity: url,
            }),
            google: None,
            origin: None,
        })
    }
    #[test]
    fn secure_pkce_cookie() {
        let m = fixture();
        let start = m
            .start(
                OAuthProvider::Github,
                OAuthIntent::Login,
                "https://example.test",
                true,
            )
            .unwrap();
        let u = Url::parse(&start.redirect_url).unwrap();
        assert!(
            u.query_pairs()
                .any(|(k, v)| k == "code_challenge_method" && v == "S256")
        );
        assert!(start.set_cookie.contains("; Secure"));
        assert!(!start.redirect_url.contains("fixture"));
    }
    #[test]
    fn rejects_plain_lan_origin() {
        assert!(
            fixture()
                .start(
                    OAuthProvider::Github,
                    OAuthIntent::Login,
                    "http://192.0.2.1",
                    false
                )
                .is_err()
        );
    }
    #[tokio::test]
    async fn rejects_foreign_browser_before_exchange() {
        let m = fixture();
        let start = m
            .start(
                OAuthProvider::Github,
                OAuthIntent::Login,
                "http://127.0.0.1",
                false,
            )
            .unwrap();
        let u = Url::parse(&start.redirect_url).unwrap();
        let state = u.query_pairs().find(|(k, _)| k == "state").unwrap().1;
        assert!(matches!(
            m.complete(OAuthProvider::Github, "test", &state, None)
                .await,
            Err(OAuthError("oauth_invalid_state"))
        ));
    }
}
