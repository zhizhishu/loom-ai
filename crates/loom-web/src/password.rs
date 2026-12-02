//! Password hashing and identifier normalization for the Web identity store.
//!
//! This module is the only place where a password exists as anything other than
//! a PHC string. Two properties are load-bearing for `identity_store`:
//!
//! - **One shape leaves here.** [`hash_password`] returns
//!   `$pbkdf2-sha256$i=<iterations>$<b64 salt>$<b64 digest>` (PHC, standard
//!   base64 alphabet, no padding) and nothing else. No plaintext, no raw
//!   salt+digest pair, no password-derived value crosses this boundary in a
//!   printable form, so a caller cannot accidentally persist or log one.
//! - **One normalization leaves here.** [`normalize_identifier`] is the single
//!   rule for a username-or-email credential subject, so the store's uniqueness
//!   key and the login lookup can never disagree about case or padding.
//!
//! Work factor: new hashes always use [`PBKDF2_ITERATIONS`]. An existing hash is
//! verified with the count it records, but only inside
//! `MIN_PBKDF2_ITERATIONS..=MAX_PBKDF2_ITERATIONS`; a tampered document must not
//! be able to pin a CPU for minutes. Verification goes through
//! `ring::pbkdf2::verify`, which compares in constant time.
//!
//! No function here logs, prints, or returns an error message that contains the
//! password, the salt or the digest.

use anyhow::{Context, ensure};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use ring::pbkdf2;
use std::num::NonZeroU32;

/// Work factor for every newly produced hash.
pub const PBKDF2_ITERATIONS: u32 = 310_000;
/// Oldest work factor this boundary still verifies.
const MIN_PBKDF2_ITERATIONS: u32 = 100_000;
/// Highest work factor this boundary will perform for one login.
const MAX_PBKDF2_ITERATIONS: u32 = 1_000_000;
/// Salt length in bytes.
const SALT_BYTES: usize = 16;
/// Derived key length in bytes (SHA-256 output).
const DIGEST_BYTES: usize = 32;
/// Largest password this boundary hashes or verifies. Longer input is refused
/// instead of being silently truncated.
pub const MAX_PASSWORD_BYTES: usize = 256;
/// Largest accepted identifier (RFC 5321 path limit).
const MAX_IDENTIFIER_BYTES: usize = 254;
/// Largest accepted bare username.
const MAX_USERNAME_BYTES: usize = 64;
/// PHC identifier for this algorithm.
const PHC_ID: &str = "pbkdf2-sha256";

/// Hashes one password into a PHC string using `ring` PBKDF2-HMAC-SHA256, a
/// fresh 16-byte system-random salt and [`PBKDF2_ITERATIONS`].
///
/// The returned string is the only supported persistence form; it contains no
/// plaintext. Errors never carry the password.
pub fn hash_password(password: &str) -> anyhow::Result<String> {
    validate_password_shape(password)?;
    let mut salt = [0u8; SALT_BYTES];
    getrandom::fill(&mut salt).map_err(|_| anyhow::anyhow!("system random source unavailable"))?;
    let iterations =
        NonZeroU32::new(PBKDF2_ITERATIONS).context("pbkdf2 iteration count is zero")?;
    let mut digest = [0u8; DIGEST_BYTES];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        iterations,
        &salt,
        password.as_bytes(),
        &mut digest,
    );
    Ok(format!(
        "${}$i={}${}${}",
        PHC_ID,
        PBKDF2_ITERATIONS,
        STANDARD_NO_PAD.encode(salt),
        STANDARD_NO_PAD.encode(digest)
    ))
}

/// Verifies `password` against a PHC string produced by [`hash_password`].
///
/// Constant time in the compared bytes: the derived key is compared by
/// `ring::pbkdf2::verify`, never with `==`. A malformed or out-of-window stored
/// string is a plain `false` — the caller cannot tell it apart from a wrong
/// password, which is what the login path needs.
pub fn verify_password(password: &str, encoded: &str) -> bool {
    if password.len() > MAX_PASSWORD_BYTES {
        return false;
    }
    let Some((iterations, salt, digest)) = parse_phc(encoded) else {
        return false;
    };
    let Some(iterations) = NonZeroU32::new(iterations) else {
        return false;
    };
    pbkdf2::verify(
        pbkdf2::PBKDF2_HMAC_SHA256,
        iterations,
        &salt,
        password.as_bytes(),
        &digest,
    )
    .is_ok()
}

/// Parses a stored PHC string into `(iterations, salt, digest)`.
///
/// Strict on purpose: exactly our algorithm id, exactly one `i=` parameter, the
/// exact salt/digest lengths, an iteration count inside the accepted window, and
/// no trailing fields.
fn parse_phc(encoded: &str) -> Option<(u32, Vec<u8>, Vec<u8>)> {
    if encoded.len() > 256 {
        return None;
    }
    let mut fields = encoded.split('$');
    if !fields.next()?.is_empty() {
        return None;
    }
    if fields.next()? != PHC_ID {
        return None;
    }
    let iterations = fields.next()?.strip_prefix("i=")?.parse::<u32>().ok()?;
    let salt = STANDARD_NO_PAD.decode(fields.next()?).ok()?;
    let digest = STANDARD_NO_PAD.decode(fields.next()?).ok()?;
    if fields.next().is_some() {
        return None;
    }
    if salt.len() != SALT_BYTES || digest.len() != DIGEST_BYTES {
        return None;
    }
    if !(MIN_PBKDF2_ITERATIONS..=MAX_PBKDF2_ITERATIONS).contains(&iterations) {
        return None;
    }
    Some((iterations, salt, digest))
}

/// Normalizes a username-or-email credential subject.
///
/// One rule for both the uniqueness key and the login lookup: surrounding
/// whitespace is trimmed, ASCII/Unicode case is folded to lowercase, the
/// character set is closed (`a-z 0-9 . _ - + @`), at most one `@` is allowed and
/// an email-shaped value must have a plausible local part and domain. Anything
/// else is refused rather than repaired, so two different inputs can never
/// collapse into one identity by accident — and, deliberately, an address is
/// *never* used to merge accounts: this is a key, not a join.
pub fn normalize_identifier(identifier: &str) -> anyhow::Result<String> {
    let trimmed = identifier.trim();
    ensure!(!trimmed.is_empty(), "identifier must not be empty");
    let lowered = trimmed.to_lowercase();
    ensure!(
        lowered.len() <= MAX_IDENTIFIER_BYTES,
        "identifier is too long"
    );
    ensure!(
        lowered.chars().all(|c| c.is_ascii_alphanumeric()
            || matches!(c, '.' | '_' | '-' | '+' | '@')),
        "identifier contains unsupported characters"
    );
    ensure!(
        lowered.chars().any(|c| c.is_ascii_alphanumeric()),
        "identifier must contain a letter or digit"
    );
    let at_signs = lowered.matches('@').count();
    ensure!(at_signs <= 1, "identifier may contain at most one @");
    if at_signs == 1 {
        let (local, domain) = lowered.split_once('@').expect("exactly one @ is present");
        ensure!(
            !local.is_empty() && local.len() <= MAX_USERNAME_BYTES,
            "email local part is invalid"
        );
        ensure!(
            !domain.is_empty() && domain.len() <= MAX_IDENTIFIER_BYTES,
            "email domain is invalid"
        );
        ensure!(
            !domain.starts_with('.') && !domain.ends_with('.') && !domain.contains(".."),
            "email domain is invalid"
        );
        ensure!(domain.contains('.'), "email domain is invalid");
        ensure!(
            domain
                .split('.')
                .all(|label| !label.is_empty()
                    && !label.starts_with('-')
                    && !label.ends_with('-')),
            "email domain is invalid"
        );
    } else {
        ensure!(
            lowered.len() <= MAX_USERNAME_BYTES,
            "username is too long"
        );
    }
    Ok(lowered)
}

/// Structural bounds only: this is not a strength policy. The identity store
/// owns the minimum length so the two modules cannot disagree about it.
fn validate_password_shape(password: &str) -> anyhow::Result<()> {
    ensure!(!password.is_empty(), "password must not be empty");
    ensure!(
        password.len() <= MAX_PASSWORD_BYTES,
        "password is too long for this boundary"
    );
    ensure!(
        !password.chars().any(char::is_control),
        "password must not contain control characters"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_are_phc_shaped_and_verify_only_the_same_password() {
        let encoded = hash_password("correct horse battery").unwrap();
        assert!(encoded.starts_with("$pbkdf2-sha256$i=310000$"));
        assert!(!encoded.contains("correct horse battery"));
        // Two hashes of one password differ: the salt is random per hash.
        assert_ne!(encoded, hash_password("correct horse battery").unwrap());
        assert!(verify_password("correct horse battery", &encoded));
        assert!(!verify_password("correct horse batterY", &encoded));
        assert!(!verify_password("", &encoded));
    }

    #[test]
    fn malformed_or_out_of_window_hashes_are_rejected_without_panicking() {
        let encoded = hash_password("correct horse battery").unwrap();
        assert!(!verify_password("correct horse battery", ""));
        assert!(!verify_password("correct horse battery", "plaintext"));
        assert!(!verify_password(
            "correct horse battery",
            "$pbkdf2-sha256$i=1$AAAA$AAAA"
        ));
        assert!(!verify_password(
            "correct horse battery",
            "$pbkdf2-sha256$i=310000$AAAA$AAAA"
        ));
        // A trailing field is not a shape this boundary writes.
        let trailing = format!("{encoded}$extra");
        assert!(!verify_password("correct horse battery", &trailing));
    }

    #[test]
    fn identifiers_normalize_once_and_the_character_set_is_closed() {
        assert_eq!(
            normalize_identifier("  Guest@Example.COM ").unwrap(),
            "guest@example.com"
        );
        assert_eq!(normalize_identifier("Owner").unwrap(), "owner");
        assert!(normalize_identifier("").is_err());
        assert!(normalize_identifier("   ").is_err());
        assert!(normalize_identifier("a b@example.com").is_err());
        assert!(normalize_identifier("guest@@example.com").is_err());
        assert!(normalize_identifier("guest@example").is_err());
        assert!(normalize_identifier("guest@-example.com").is_err());
        assert!(normalize_identifier("guést@example.com").is_err());
        assert!(normalize_identifier(&"a".repeat(65)).is_err());
    }
}
