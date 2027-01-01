//! Authentication/account/operator mail boundary adapted from Mikka's local MIT snapshot.
//! Source record, original copyright and MIT text: THIRD_PARTY_NOTICES.md §12.
use std::{fmt, time::Duration};

use crate::mail_config::MailConfigStore;

use lettre::{
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    message::{Mailbox, SinglePart},
    transport::smtp::{
        authentication::Credentials,
        client::{Certificate, Tls, TlsParameters},
    },
};

const DEADLINE: Duration = Duration::from_secs(10);

pub(crate) struct MailMessage<'a> {
    pub to: &'a str,
    pub subject: &'a str,
    pub text: &'a str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MailError {
    Unavailable,
    Failed,
}

impl fmt::Display for MailError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Unavailable => "mail_delivery_unavailable",
            Self::Failed => "mail_delivery_failed",
        })
    }
}
impl std::error::Error for MailError {}

#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    Smtp,
    Http,
    Auto,
}
pub(super) struct Smtp {
    pub(super) host: String,
    pub(super) port: u16,
    pub(super) ssl: bool,
    pub(super) credentials: Option<(String, String)>,
}
pub(super) struct Http {
    pub(super) url: url::Url,
    pub(super) key: String,
}
pub(super) struct Config {
    pub(super) from: Mailbox,
    pub(super) mode: Mode,
    pub(super) smtp: Option<Smtp>,
    pub(super) http: Option<Http>,
}

fn header_safe(value: &str) -> bool {
    !value.chars().any(|c| matches!(c, '\r' | '\n' | '\0'))
}

impl Config {
    pub(super) fn load(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let value = |key| get(key).filter(|s| !s.trim().is_empty());
        let mode = match value("LOOM_MAIL_TRANSPORT")
            .as_deref()
            .map(str::trim)
            .unwrap_or("auto")
        {
            "smtp" => Mode::Smtp,
            "http" => Mode::Http,
            "auto" => Mode::Auto,
            _ => return None,
        };
        let from = value("LOOM_MAIL_FROM")?;
        if !header_safe(&from) {
            return None;
        }
        let from = from.parse().ok()?;
        let smtp = (|| {
            let host = value("LOOM_SMTP_HOST")?.trim().to_owned();
            if !header_safe(&host) || url::Host::parse(&host).is_err() {
                return None;
            }
            let ssl = match value("LOOM_SMTP_SECURITY")
                .as_deref()
                .map(str::trim)
                .unwrap_or("starttls")
            {
                "starttls" => false,
                "ssl" => true,
                _ => return None,
            };
            let port = match value("LOOM_SMTP_PORT") {
                Some(port) => port.trim().parse::<u16>().ok().filter(|p| *p != 0)?,
                None => {
                    if ssl {
                        465
                    } else {
                        587
                    }
                }
            };
            let credentials = match (value("LOOM_SMTP_USER"), value("LOOM_SMTP_PASSWORD")) {
                (None, None) => None,
                (Some(user), Some(password)) => Some((user, password)),
                _ => return None,
            };
            Some(Smtp {
                host,
                port,
                ssl,
                credentials,
            })
        })();
        let http = (|| {
            let url = url::Url::parse(value("LOOM_MAIL_API_URL")?.trim()).ok()?;
            // Plain HTTP is only for the loopback Colab sink, never remote credentials.
            let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
            if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
                || url.query().is_some()
            {
                return None;
            }
            let key = value("LOOM_MAIL_API_KEY")?;
            reqwest::header::HeaderValue::from_str(&format!("Bearer {key}")).ok()?;
            Some(Http { url, key })
        })();
        let configured = match mode {
            Mode::Smtp => smtp.is_some(),
            Mode::Http => http.is_some(),
            Mode::Auto => smtp.is_some() || http.is_some(),
        };
        configured.then_some(Self {
            from,
            mode,
            smtp,
            http,
        })
    }
}

/// Configuration availability only; does not contact a provider or disclose configuration.
pub(crate) fn mail_available(store: &MailConfigStore) -> bool {
    store.current().is_some()
}

/// Returns only after provider acceptance. Never log the message or provider error.
pub(crate) async fn send_mail(
    store: &MailConfigStore,
    message: MailMessage<'_>,
) -> Result<(), MailError> {
    let config = store.current().ok_or(MailError::Unavailable)?;
    deliver(&config, message).await
}

// SSL_CERT_FILE may contain a public PEM CA certificate (not a credential).
// It extends trust for private SMTP/HTTP deployments and disposable Colab TLS;
// hostname verification and mandatory TLS remain enabled.
fn extra_ca() -> Result<Option<Vec<u8>>, MailError> {
    std::env::var_os("SSL_CERT_FILE")
        .map(std::fs::read)
        .transpose()
        .map_err(|_| MailError::Failed)
}

async fn deliver(config: &Config, message: MailMessage<'_>) -> Result<(), MailError> {
    if !header_safe(message.to) || !header_safe(message.subject) {
        return Err(MailError::Failed);
    }
    let to: Mailbox = message.to.parse().map_err(|_| MailError::Failed)?;
    let email = Message::builder()
        .from(config.from.clone())
        .to(to.clone())
        .subject(message.subject)
        .singlepart(SinglePart::plain(message.text.to_owned()))
        .map_err(|_| MailError::Failed)?;
    let ca = extra_ca()?;
    if config.mode != Mode::Http {
        if let Some(smtp) = &config.smtp {
            let result =
                tokio::time::timeout(DEADLINE, smtp_send(smtp, email, ca.as_deref())).await;
            if matches!(result, Ok(Ok(()))) {
                return Ok(());
            }
            if config.mode == Mode::Smtp {
                return Err(MailError::Failed);
            }
        }
    }
    if config.mode != Mode::Smtp {
        if let Some(http) = &config.http {
            return tokio::time::timeout(
                DEADLINE,
                http_send(http, &config.from, &to, &message, ca.as_deref()),
            )
            .await
            .map_err(|_| MailError::Failed)?;
        }
    }
    Err(MailError::Failed)
}

async fn smtp_send(smtp: &Smtp, message: Message, ca: Option<&[u8]>) -> Result<(), MailError> {
    let mut tls = TlsParameters::builder(smtp.host.clone());
    if let Some(ca) = ca {
        tls = tls.add_root_certificate(Certificate::from_pem(ca).map_err(|_| MailError::Failed)?);
    }
    let tls = tls.build().map_err(|_| MailError::Failed)?;
    let mut builder = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&smtp.host)
        .port(smtp.port)
        .timeout(Some(DEADLINE))
        .tls(if smtp.ssl {
            Tls::Wrapper(tls)
        } else {
            Tls::Required(tls)
        });
    if let Some((user, password)) = &smtp.credentials {
        builder = builder.credentials(Credentials::new(user.clone(), password.clone()));
    }
    builder
        .build()
        .send(message)
        .await
        .map(|_| ())
        .map_err(|_| MailError::Failed)
}

async fn http_send(
    http: &Http,
    from: &Mailbox,
    to: &Mailbox,
    message: &MailMessage<'_>,
    ca: Option<&[u8]>,
) -> Result<(), MailError> {
    let mut client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(DEADLINE)
        .connect_timeout(DEADLINE);
    if let Some(ca) = ca {
        client = client.add_root_certificate(
            reqwest::Certificate::from_pem(ca).map_err(|_| MailError::Failed)?,
        );
    }
    let mut response = client.build().map_err(|_| MailError::Failed)?
        .post(http.url.clone()).bearer_auth(&http.key)
        .json(&serde_json::json!({ "from": from.to_string(), "to": [to.email.to_string()], "subject": message.subject, "text": message.text }))
        .send().await.map_err(|_| MailError::Failed)?;
    if !response.status().is_success() {
        return Err(MailError::Failed);
    }
    if response.content_length().is_some_and(|len| len > 65_536) {
        return Err(MailError::Failed);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| MailError::Failed)? {
        if body.len() + chunk.len() > 65_536 {
            return Err(MailError::Failed);
        }
        body.extend_from_slice(&chunk);
    }
    let result: serde_json::Value = serde_json::from_slice(&body).map_err(|_| MailError::Failed)?;
    if result
        .get("id")
        .and_then(|v| v.as_str())
        .is_some_and(|id| !id.trim().is_empty())
    {
        Ok(())
    } else {
        Err(MailError::Failed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(pairs: &[(&str, &str)]) -> Option<Config> {
        Config::load(|key| {
            pairs
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| v.to_string())
        })
    }

    #[test]
    fn configuration_and_defaults() {
        assert!(config(&[]).is_none());
        let base = [
            ("LOOM_MAIL_FROM", "LOOM <sender@example.test>"),
            ("LOOM_SMTP_HOST", "localhost"),
        ];
        let c = config(&base).unwrap();
        assert!(c.mode == Mode::Auto);
        assert_eq!(c.smtp.unwrap().port, 587);
        let mut pairs = base.to_vec();
        pairs.push(("LOOM_SMTP_SECURITY", "ssl"));
        assert_eq!(config(&pairs).unwrap().smtp.unwrap().port, 465);
        for pair in [
            ("LOOM_MAIL_TRANSPORT", "bad"),
            ("LOOM_SMTP_PORT", "0"),
            ("LOOM_SMTP_SECURITY", "plain"),
            ("LOOM_SMTP_USER", "unpaired"),
        ] {
            let mut pairs = base.to_vec();
            pairs.push(pair);
            assert!(config(&pairs).is_none());
        }
    }

    #[test]
    fn http_configuration_and_header_validation() {
        let base = [
            ("LOOM_MAIL_FROM", "sender@example.test"),
            ("LOOM_MAIL_API_KEY", "dummy"),
            ("LOOM_MAIL_TRANSPORT", "http"),
        ];
        for (url, valid) in [
            ("http://127.0.0.1:8025/emails", true),
            ("https://api.resend.com/emails", true),
            ("http://example.test/emails", false),
            ("https://example.test/emails?x=1", false),
            ("https://user:pass@example.test/emails", false),
            ("https://example.test/emails#x", false),
        ] {
            let mut pairs = base.to_vec();
            pairs.push(("LOOM_MAIL_API_URL", url));
            assert_eq!(config(&pairs).is_some(), valid);
        }
        for value in ["x\rBcc: y", "x\ny", "x\0y"] {
            assert!(!header_safe(value));
        }
        assert_eq!(MailError::Failed.to_string(), "mail_delivery_failed");
        assert_eq!(
            MailError::Unavailable.to_string(),
            "mail_delivery_unavailable"
        );
    }

    #[test]
    fn auto_accepts_one_whole_channel_but_never_borrows_credentials() {
        let mut pairs = vec![
            ("LOOM_MAIL_FROM", "sender@example.test"),
            ("LOOM_SMTP_HOST", "smtp.example.test"),
            ("LOOM_SMTP_USER", "sender"),
            ("LOOM_MAIL_API_URL", "https://api.example.test/send"),
            ("LOOM_MAIL_API_KEY", "dummy"),
        ];
        let c = config(&pairs).unwrap();
        assert!(c.smtp.is_none() && c.http.is_some());
        pairs.push(("LOOM_MAIL_TRANSPORT", "smtp"));
        assert!(config(&pairs).is_none());
    }

    /// Colab-only: Python acceptance runner supplies isolated environment and TLS sink.
    #[tokio::test]
    #[ignore = "requires disposable Colab mail sink"]
    async fn acceptance_transport() {
        let subject = std::env::var("LOOM_MAIL_TEST_SUBJECT").unwrap();
        let to =
            std::env::var("LOOM_MAIL_TEST_TO").unwrap_or_else(|_| "recipient@example.test".into());
        let expected = std::env::var("LOOM_MAIL_TEST_EXPECT").unwrap();
        let store =
            MailConfigStore::open(&std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()));
        assert_eq!(mail_available(&store), expected != "unavailable");
        let result = send_mail(
            &store,
            MailMessage {
                to: &to,
                subject: &subject,
                text: "Disposable acceptance message",
            },
        )
        .await;
        match expected.as_str() {
            "sent" => assert_eq!(result, Ok(())),
            "failed" => assert_eq!(result, Err(MailError::Failed)),
            "unavailable" => assert_eq!(result, Err(MailError::Unavailable)),
            _ => panic!("invalid acceptance expectation"),
        }
    }
}
