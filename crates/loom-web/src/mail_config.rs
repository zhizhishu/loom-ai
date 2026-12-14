//! Web-managed mail is one encrypted, host-local profile. Never overlay a partial
//! environment onto it; only the redacted projection below crosses the HTTP boundary.
use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use loom_private_storage::{
    atomic_write_private_bytes, open_private_read_file, publish_private_new_temporary_file,
};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::mail::{Config, Mode};

const AAD: &[u8] = b"loom-web/mail-config/v1";
const MAX_BYTES: usize = 65_536;
const INVALID: &str = "mail_config_invalid";
const STORAGE: &str = "mail_config_storage";
type Result<T> = std::result::Result<T, &'static str>;

// Same keys as Config::load, but this is a private map, not process environment.
type Profile = BTreeMap<String, String>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MailPatch {
    transport: Mode,
    from: String,
    smtp: Option<SmtpInput>,
    http: Option<HttpInput>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SmtpInput {
    host: String,
    port: u16,
    security: String,
    #[serde(default)]
    user: String,
    password: Credential,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HttpInput {
    url: String,
    key: Credential,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
enum Credential {
    Retain {},
    Replace { value: String },
    Clear {},
}

impl Credential {
    fn apply(self, next: &mut Profile, old: &Profile, name: &str, endpoint: &[&str]) -> Result<()> {
        let value = match self {
            Self::Clear {} => return Ok(()),
            Self::Replace { value } if !value.trim().is_empty() => value,
            Self::Replace { .. } => return Err(INVALID),
            Self::Retain {} => {
                if old.get("LOOM_MAIL_TRANSPORT") != next.get("LOOM_MAIL_TRANSPORT")
                    || endpoint.iter().any(|&k| old.get(k) != next.get(k))
                {
                    return Err("mail_config_reenter");
                }
                old.get(name).cloned().ok_or("mail_config_reenter")?
            }
        };
        next.insert(name.to_owned(), value);
        Ok(())
    }
}

impl MailPatch {
    fn resolve(self, old: &Profile) -> Result<(Profile, Config)> {
        let mode = match self.transport {
            Mode::Smtp => "smtp",
            Mode::Http => "http",
            Mode::Auto => "auto",
        };
        let mut next = Profile::from([
            ("LOOM_MAIL_TRANSPORT".into(), mode.into()),
            ("LOOM_MAIL_FROM".into(), self.from.trim().into()),
        ]);
        if let Some(smtp) = self.smtp {
            if self.transport == Mode::Http
                || !matches!(smtp.security.as_str(), "ssl" | "starttls")
                || smtp.host.trim().chars().any(char::is_whitespace)
            {
                return Err(INVALID);
            }
            next.insert("LOOM_SMTP_HOST".into(), smtp.host.trim().into());
            next.insert("LOOM_SMTP_PORT".into(), smtp.port.to_string());
            next.insert("LOOM_SMTP_SECURITY".into(), smtp.security);
            next.insert("LOOM_SMTP_USER".into(), smtp.user.trim().into());
            smtp.password.apply(
                &mut next,
                old,
                "LOOM_SMTP_PASSWORD",
                &[
                    "LOOM_SMTP_HOST",
                    "LOOM_SMTP_PORT",
                    "LOOM_SMTP_SECURITY",
                    "LOOM_SMTP_USER",
                ],
            )?;
        }
        if let Some(http) = self.http {
            let url = url::Url::parse(http.url.trim()).map_err(|_| INVALID)?;
            if self.transport == Mode::Smtp || url.scheme() != "https" || url.query().is_some() {
                return Err(INVALID);
            }
            next.insert("LOOM_MAIL_API_URL".into(), url.to_string());
            http.key
                .apply(&mut next, old, "LOOM_MAIL_API_KEY", &["LOOM_MAIL_API_URL"])?;
        }
        let config = parse(&next)?;
        Ok((next, config))
    }
}

fn parse(profile: &Profile) -> Result<Config> {
    let config = Config::load(|key| profile.get(key).cloned()).ok_or(INVALID)?;
    // Environment auto mode tolerates one unavailable channel. A form submission
    // must not silently drop one of the channels the owner explicitly supplied.
    if config.smtp.is_some() != profile.contains_key("LOOM_SMTP_HOST")
        || config.http.is_some() != profile.contains_key("LOOM_MAIL_API_URL")
    {
        return Err(INVALID);
    }
    Ok(config)
}

fn projection(config: Option<&Config>, source: &str, origin_ready: bool) -> Value {
    let smtp = config.and_then(|c| c.smtp.as_ref()).map(|s| {
        json!({
            "host": s.host, "port": s.port, "security": if s.ssl { "ssl" } else { "starttls" },
            "user": s.credentials.as_ref().map_or("", |(u, _)| u.as_str()),
            "passwordSet": s.credentials.is_some(),
        })
    });
    let http = config.and_then(|c| c.http.as_ref()).map(|h| {
        let mut url = h.url.clone();
        url.set_query(None);
        json!({"url": url.as_str(), "keySet": !h.key.is_empty()})
    });
    json!({
        "source": source, "transport": config.map_or(Mode::Smtp, |c| c.mode),
        "from": config.map(|c| c.from.to_string()).unwrap_or_default(),
        "smtp": smtp, "http": http, "originReady": origin_ready,
        "mailEnabled": config.is_some() && origin_ready,
    })
}

pub(super) struct MailConfigStore {
    root: PathBuf,
    env: Option<Arc<Config>>,
    key: Result<Option<[u8; 32]>>,
    stored: Mutex<Result<Option<Arc<Config>>>>,
}

impl MailConfigStore {
    pub(super) fn open(root: &Path) -> Self {
        let key = match std::env::var("LOOM_MAIL_CONFIG_KEY") {
            Ok(value) => decode_key(&value).map(Some),
            Err(std::env::VarError::NotPresent) => Ok(None),
            Err(_) => Err(STORAGE),
        };
        Self::with_env(root, Config::load(|key| std::env::var(key).ok()), key)
    }

    fn with_env(root: &Path, env: Option<Config>, key: Result<Option<[u8; 32]>>) -> Self {
        let stored = if env.is_some() {
            Ok(None)
        } else {
            key.and_then(|k| read_profile(root, k)).and_then(|profile| {
                profile
                    .map(|p| parse(&p).map(Arc::new).map_err(|_| STORAGE))
                    .transpose()
            })
        };
        Self {
            root: root.to_owned(),
            key,
            env: env.map(Arc::new),
            stored: Mutex::new(stored),
        }
    }

    pub(super) fn current(&self) -> Option<Arc<Config>> {
        self.env
            .clone()
            .or_else(|| self.stored.lock().ok()?.as_ref().ok()?.clone())
    }

    pub(super) fn view(&self, origin_ready: bool) -> Result<Value> {
        if let Some(config) = &self.env {
            return Ok(projection(Some(config), "env", origin_ready));
        }
        let guard = self.stored.lock().map_err(|_| STORAGE)?;
        let stored = guard.as_ref().map_err(|_| STORAGE)?;
        Ok(projection(
            stored.as_deref(),
            if stored.is_some() { "stored" } else { "none" },
            origin_ready,
        ))
    }

    pub(super) fn save(&self, input: MailPatch, origin_ready: bool) -> Result<Value> {
        if self.env.is_some() {
            return Err("mail_config_env");
        }
        let mut guard = self.stored.lock().map_err(|_| STORAGE)?;
        // Authenticate the previous file again, including damage since startup.
        let old = read_profile(&self.root, self.key?)?;
        let first = old.is_none();
        if old.is_none() && !matches!(&*guard, Ok(None)) {
            return Err(STORAGE);
        }
        let (profile, config) = input.resolve(&old.unwrap_or_default())?;
        let mut data = serde_json::to_vec(&profile).map_err(|_| INVALID)?;
        if data.len() + 12 + AES_256_GCM.tag_len() > MAX_BYTES {
            return Err(INVALID);
        }
        let key = encryption_key(&self.root, self.key?, first)?;
        let mut nonce = [0u8; 12];
        getrandom::fill(&mut nonce).map_err(|_| STORAGE)?;
        key.seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(AAD),
            &mut data,
        )
        .map_err(|_| STORAGE)?;
        let mut bytes = nonce.to_vec();
        bytes.extend(data);
        atomic_write_private_bytes(&self.root.join("mail-config.enc"), &bytes)
            .map_err(|_| STORAGE)?;
        let view = projection(Some(&config), "stored", origin_ready);
        *guard = Ok(Some(Arc::new(config)));
        Ok(view)
    }
}

fn read_private(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    open_private_read_file(path)
        .map_err(|_| STORAGE)?
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| STORAGE)?;
    if data.len() > limit {
        return Err(STORAGE);
    }
    Ok(data)
}

fn read_profile(root: &Path, key: Option<[u8; 32]>) -> Result<Option<Profile>> {
    let path = root.join("mail-config.enc");
    if !path.try_exists().map_err(|_| STORAGE)? {
        return Ok(None);
    }
    let mut data = read_private(&path, MAX_BYTES)?;
    if data.len() < 12 + AES_256_GCM.tag_len() {
        return Err(STORAGE);
    }
    let (nonce, sealed) = data.split_at_mut(12);
    let body = encryption_key(root, key, false)?
        .open_in_place(
            Nonce::try_assume_unique_for_key(nonce).map_err(|_| STORAGE)?,
            Aad::from(AAD),
            sealed,
        )
        .map_err(|_| STORAGE)?;
    serde_json::from_slice(body).map(Some).map_err(|_| STORAGE)
}

fn decode_key(text: &str) -> Result<[u8; 32]> {
    let text = text.trim();
    if text.len() == 64 && text.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut key = [0; 32];
        for (i, byte) in key.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&text[2 * i..2 * i + 2], 16).map_err(|_| STORAGE)?;
        }
        return Ok(key);
    }
    STANDARD
        .decode(text)
        .or_else(|_| STANDARD_NO_PAD.decode(text))
        .map_err(|_| STORAGE)?
        .try_into()
        .map_err(|_| STORAGE)
}

fn encryption_key(root: &Path, key: Option<[u8; 32]>, create: bool) -> Result<LessSafeKey> {
    let bytes = match key {
        Some(bytes) => bytes,
        None => local_key(root, create)?,
    };
    Ok(LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, &bytes).map_err(|_| STORAGE)?,
    ))
}

fn local_key(root: &Path, create: bool) -> Result<[u8; 32]> {
    let path = root.join("mail-config.key");
    if create && !path.try_exists().map_err(|_| STORAGE)? {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| STORAGE)?;
        let temp = root.join(format!(".mail-key-{}.tmp", uuid::Uuid::new_v4()));
        atomic_write_private_bytes(&temp, &bytes).map_err(|_| STORAGE)?;
        // First writer wins, even if two host processes start at the same time.
        if publish_private_new_temporary_file(&temp, &path).is_err() {
            let _ = std::fs::remove_file(&temp);
        }
    }
    read_private(&path, 32)?.try_into().map_err(|_| STORAGE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn smtp() -> Value {
        json!({"from":"me@example.test", "transport":"smtp", "smtp":{
            "host":"smtp.example.test", "port":587, "security":"starttls", "user":"alice",
            "password":{"action":"replace","value":"private-test-password"}
        }})
    }

    fn patch(value: Value) -> MailPatch {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn first_save_reload_and_corruption_do_not_leak_or_overwrite() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let open = || MailConfigStore::with_env(&root, None, Ok(None));
        let store = open();
        assert_eq!(store.view(false).unwrap()["source"], "none");
        let key = root.join("mail-config.key");
        let file = root.join("mail-config.enc");
        assert!(!key.exists());
        let view = store.save(patch(smtp()), false).unwrap();
        assert_eq!(view["smtp"]["passwordSet"], true);
        assert_eq!(view["mailEnabled"], false);
        assert!(!view.to_string().contains("private-test-password"));
        assert!(crate::mail::mail_available(&store));
        assert_eq!(std::fs::read(&key).unwrap().len(), 32);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(key.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        let first = std::fs::read(&file).unwrap();
        assert!(!String::from_utf8_lossy(&first).contains("private-test-password"));
        assert_eq!(open().view(true).unwrap()["mailEnabled"], true);
        store.save(patch(smtp()), true).unwrap();
        let mut damaged = std::fs::read(&file).unwrap();
        assert_ne!(first[..12], damaged[..12]);
        damaged[12] ^= 1;
        atomic_write_private_bytes(&file, &damaged).unwrap();
        assert!(open().view(true).is_err());
        assert!(store.save(patch(smtp()), true).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), damaged);
        std::fs::remove_file(&key).unwrap();
        assert!(open().save(patch(smtp()), true).is_err());
        assert!(!key.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn retain_is_bound_to_mode_and_endpoint_and_clear_removes_credentials() {
        let (old, _) = patch(smtp()).resolve(&Profile::new()).unwrap();
        let mut v = smtp();
        v["smtp"]["password"] = json!({"action":"retain"});
        assert!(patch(v.clone()).resolve(&old).is_ok());
        for (k, value) in [
            ("host", json!("other.example")),
            ("port", json!(465)),
            ("security", json!("ssl")),
            ("user", json!("bob")),
        ] {
            let mut changed = v.clone();
            changed["smtp"][k] = value;
            assert!(patch(changed).resolve(&old).is_err());
        }
        v["transport"] = json!("auto");
        assert!(patch(v.clone()).resolve(&old).is_err());
        v["smtp"]["password"] = json!({"action":"clear"});
        v["smtp"]["user"] = json!("");
        let (updated, _) = patch(v).resolve(&old).unwrap();
        assert!(!updated.contains_key("LOOM_SMTP_PASSWORD"));
    }

    #[test]
    fn external_key_and_complete_environment_take_precedence() {
        let key = decode_key(&"ab".repeat(32)).unwrap();
        assert_eq!(decode_key(&STANDARD.encode(key)).unwrap(), key);
        assert!(decode_key("short").is_err());
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = MailConfigStore::with_env(&root, None, Ok(Some(key)));
        let mut v = json!({"transport":"http", "from":"me@example.test",
            "http":{"url":"https://example.test/send","key":{"action":"replace","value":"test-token"}}});
        let view = store.save(patch(v.clone()), true).unwrap();
        assert_eq!(view["http"]["keySet"], true);
        assert!(!view.to_string().contains("test-token"));
        assert!(!root.join("mail-config.key").exists());
        v["http"]["url"] = json!("https://other.test/send");
        v["http"]["key"] = json!({"action":"retain"});
        assert!(store.save(patch(v), true).is_err());
        let (_, env) = patch(smtp()).resolve(&Profile::new()).unwrap();
        let managed = MailConfigStore::with_env(&root, Some(env), Ok(None));
        assert_eq!(managed.view(true).unwrap()["source"], "env");
        assert!(managed.save(patch(smtp()), true).is_err());
        assert_eq!(store.view(true).unwrap()["transport"], "http");
        std::fs::remove_dir_all(root).unwrap();
    }
}
