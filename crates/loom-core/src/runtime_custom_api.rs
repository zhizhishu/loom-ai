//! Read-only native connection evidence for host compatibility and secret redaction.
//! The connection editor is retired; legacy frozen snapshots remain readable.
use crate::{agent_profile::AdapterKind, command::canonical_json_digest};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub mod codex_source;
pub mod native;
pub(crate) mod native_file;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionMode {
    OfficialLogin,
    CustomApi,
}
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClaudeApiModels {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub reasoning_model: String,
    #[serde(default)]
    pub haiku_model: String,
    #[serde(default)]
    pub sonnet_model: String,
    #[serde(default)]
    pub opus_model: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomApiModel {
    /// Editor identity only; never written into a native model catalog.
    #[serde(default)]
    pub row_id: String,
    pub id: String,
    #[serde(default)]
    pub display_name: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum CustomApiConfiguration {
    #[serde(rename = "claude-code-cli")]
    ClaudeCode {
        mode: Option<ConnectionMode>,
        base_url: String,
        models: ClaudeApiModels,
    },
    #[serde(rename = "codex-cli")]
    Codex {
        mode: Option<ConnectionMode>,
        base_url: String,
        models: Vec<CustomApiModel>,
        default_model: String,
        default_row_id: Option<String>,
    },
}
impl CustomApiConfiguration {
    pub fn kind(&self) -> AdapterKind {
        match self {
            Self::ClaudeCode { .. } => AdapterKind::ClaudeCodeCli,
            Self::Codex { .. } => AdapterKind::CodexCli,
        }
    }
    pub fn mode(&self) -> Option<ConnectionMode> {
        match self {
            Self::ClaudeCode { mode, .. } | Self::Codex { mode, .. } => *mode,
        }
    }
    pub fn enabled(&self) -> bool {
        self.mode() == Some(ConnectionMode::CustomApi)
    }
    pub fn base_url(&self) -> &str {
        match self {
            Self::ClaudeCode { base_url, .. } | Self::Codex { base_url, .. } => base_url,
        }
    }
    pub fn default_model(&self) -> Option<&str> {
        if !self.enabled() {
            return None;
        }
        let value = match self {
            Self::ClaudeCode { models, .. } => &models.model,
            Self::Codex { default_model, .. } => default_model,
        };
        (!value.is_empty()).then_some(value.as_str())
    }
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomApiSnapshot {
    pub configuration: CustomApiConfiguration,
    /// Legacy catalog identity participates in compatibility, never model admission.
    #[serde(default)]
    pub configured_model_ids: Option<Vec<String>>,
    pub context: native::NativeContext,
    pub native_revision: String,
    pub credential_version: String,
    pub credential_source: native::CredentialSource,
    pub provider_id: String,
    /// Compatibility for already-frozen records; never used to select a connection.
    #[serde(default, skip_serializing)]
    pub explicit_mode: bool,
}
impl std::fmt::Debug for CustomApiSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NativeConnectionSnapshot")
            .field("kind", &self.configuration.kind())
            .field("mode", &self.configuration.mode())
            .finish_non_exhaustive()
    }
}
impl CustomApiSnapshot {
    pub fn identity(&self) -> Result<String> {
        canonical_json_digest(&json!({
            "kind": self.configuration.kind(), "mode": self.configuration.mode(),
            "directory": self.context.directory, "connection": self.native_revision,
            "api": self.configuration.enabled().then(|| native::execution_configuration(&self.configuration)),
            "credential": self.configuration.enabled().then_some(&self.credential_version),
            "provider": self.configuration.enabled().then_some(&self.provider_id),
            "models": self.configured_model_ids,
        }))
    }
    pub fn key(&self) -> Result<Option<String>> {
        let (value, version) = native::credential_value(&self.credential_source, &self.context)?;
        ensure!(
            version == self.credential_version,
            "原生凭据已变化，此执行需要重新建立连接；未使用其他 Key。"
        );
        Ok(value)
    }
    pub fn redactor(&self) -> Result<CredentialRedactor> {
        let key = native::credential_value(&self.credential_source, &self.context)?.0;
        let mut secrets: Vec<_> = key.into_iter().collect();
        if self.context.kind == AdapterKind::ClaudeCodeCli {
            let settings = native::read_json(&self.context.path())?;
            if let Some(token) = settings
                .pointer("/env/CLAUDE_CODE_OAUTH_TOKEN")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| self.context.env("CLAUDE_CODE_OAUTH_TOKEN"))
            {
                secrets.push(token);
            }
        }
        Ok(CredentialRedactor::from_values(secrets))
    }
    pub fn assert_current(&self) -> Result<()> {
        let Ok(current) = native::read(&self.context, None) else {
            return Ok(());
        };
        ensure!(
            current.connection_revision == self.native_revision,
            "原生连接已变化，此执行需要重新建立连接；未恢复旧接口。"
        );
        Ok(())
    }
}
/// Exact scrubbing at private native output boundaries; secrets never enter Debug or serialized state.
///
/// Masking rules are a thin Rust port of Mikka's MIT-licensed `lib/secrets/mask.ts`
/// (commit a7d2d4c8932a09993ccf1daa88065df73b000746). Copyright (c) Mikka contributors,
/// MIT license. `mask` is the canonical marker; `text`/`redacted_value` keep the legacy
/// lowercase marker for existing consumers, and both run the same precise engine.
#[derive(Clone)]
pub struct CredentialRedactor {
    values: Vec<String>,
    needles: Vec<String>,
}
impl std::fmt::Debug for CredentialRedactor {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CredentialRedactor")
            .field("count", &self.values.len())
            .finish()
    }
}
impl CredentialRedactor {
    pub fn from_values(mut values: Vec<String>) -> Self {
        values.retain(|value| !value.is_empty());
        values.sort();
        values.dedup();
        values.sort_by_key(|value| std::cmp::Reverse(value.chars().count()));
        let mut needles = Vec::new();
        for value in &values {
            for form in credential_forms(value) {
                if !form.is_empty() && !needles.contains(&form) {
                    needles.push(form);
                }
            }
        }
        needles.sort_by_key(|needle| std::cmp::Reverse(needle.len()));
        Self { values, needles }
    }
    pub fn extend(mut self, other: Self) -> Self {
        self.values.extend(other.values);
        Self::from_values(self.values)
    }
    /// Legacy marker: existing tests and projections assert `[redacted]`.
    pub fn text(&self, text: &str) -> String {
        self.mask_scan(text, "[redacted]").text
    }
    /// Canonical marker used by new surfaces and streamed output.
    pub fn mask(&self, text: &str) -> String {
        self.mask_scan(text, "[REDACTED]").text
    }
    /// Produce a display/log copy. Protocol routing and execution must keep the original value.
    pub fn redacted_value(&self, value: &Value) -> Value {
        let mut copy = value.clone();
        self.scrub_value(&mut copy);
        copy
    }
    fn scrub_value(&self, value: &mut Value) {
        match value {
            Value::String(text) => *text = self.text(text),
            Value::Array(items) => items.iter_mut().for_each(|item| self.scrub_value(item)),
            Value::Object(object) => {
                let old = std::mem::take(object);
                for (name, mut item) in old {
                    self.scrub_value(&mut item);
                    object.insert(self.text(&name), item);
                }
            }
            _ => {}
        }
    }
    pub(crate) fn mask_scan(&self, text: &str, replacement: &str) -> MaskScan {
        let bytes = text.as_bytes();
        let mut output = String::with_capacity(text.len());
        let mut index = 0usize;
        let mut open = false;
        while index < bytes.len() {
            let mut known = None;
            for needle in &self.needles {
                if text[index..].starts_with(needle.as_str()) {
                    known = Some(needle.len());
                    break;
                }
            }
            if let Some(length) = known {
                output.push_str(replacement);
                index += length;
                continue;
            }
            if !bytes[index].is_ascii() {
                let character = text[index..].chars().next().expect("char boundary");
                output.push(character);
                index += character.len_utf8();
                continue;
            }
            if let Some(found) = generic_match(text, index) {
                output.push_str(&text[index..found.keep_until]);
                output.push_str(replacement);
                open = found.open;
                index = found.end;
                continue;
            }
            let character = text[index..].chars().next().expect("char boundary");
            output.push(character);
            index += character.len_utf8();
        }
        MaskScan { text: output, open }
    }
    /// Characters at the end of already-masked text that could still be the start of a form.
    pub(crate) fn masked_holdback(&self, text: &str) -> usize {
        let mut start = text.len().saturating_sub(self.max_form_len());
        while start < text.len() && !text.is_char_boundary(start) {
            start += 1;
        }
        let suffix = &text[start..];
        let mut hold = 0usize;
        for needle in &self.needles {
            let upper = (needle.len() - 1).min(suffix.len());
            for length in (1..=upper).rev() {
                if needle.is_char_boundary(length) && suffix.ends_with(&needle[..length]) {
                    hold = hold.max(length);
                    break;
                }
            }
        }
        hold
    }
    /// Characters at the end of raw text that could still grow into a credential.
    pub(crate) fn raw_holdback(&self, text: &str) -> usize {
        let bytes = text.as_bytes();
        let mut tail_start = bytes.len();
        while tail_start > 0 && is_token_byte(bytes[tail_start - 1]) {
            tail_start -= 1;
        }
        let tail = &text[tail_start..];
        let mut hold = 0usize;
        for prefix in CREDENTIAL_STARTS {
            let prefix = *prefix;
            if let Some(start) = tail.find(prefix) {
                hold = hold.max(tail.len() - start);
            }
            let upper = (prefix.len() - 1).min(tail.len());
            for length in (1..=upper).rev() {
                if tail.ends_with(&prefix[..length]) {
                    hold = hold.max(length);
                    break;
                }
            }
        }
        hold.max(label_holdback(text))
            .max(header_value_holdback(text))
            .max(self.masked_holdback(text))
    }
    pub(crate) fn max_form_len(&self) -> usize {
        self.needles.iter().map(String::len).max().unwrap_or(0)
    }
}

pub(crate) struct MaskScan {
    pub(crate) text: String,
    pub(crate) open: bool,
}

fn credential_forms(value: &str) -> Vec<String> {
    use base64::Engine as _;
    let mut forms = vec![value.to_owned()];
    let encoded: String = url::form_urlencoded::byte_serialize(value.as_bytes()).collect();
    forms.push(encoded.clone());
    if encoded.contains('+') {
        forms.push(encoded.replace('+', "%20"));
    }
    for engine in [
        &base64::engine::general_purpose::STANDARD,
        &base64::engine::general_purpose::STANDARD_NO_PAD,
        &base64::engine::general_purpose::URL_SAFE,
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
    ] {
        forms.push(engine.encode(value.as_bytes()));
    }
    forms
}

const CREDENTIAL_STARTS: &[&str] = &[
    "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "eyJ", "sk-",
];
const ASSIGNMENT_LABELS: &[&str] = &[
    "authorization",
    "proxyauthorization",
    "xapikey",
    "apikey",
    "accesskey",
    "secretkey",
    "privatekey",
    "clientsecret",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "authtoken",
    "bearertoken",
    "token",
    "secret",
    "password",
    "passwd",
    "credential",
    "credentials",
    "cookie",
    "setcookie",
];

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')
}
fn is_jwt_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')
}
fn is_value_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(byte, b'_' | b'-' | b'.' | b'~' | b'+' | b'/' | b'=')
}
fn is_value_terminator(byte: u8) -> bool {
    byte.is_ascii_whitespace()
        || matches!(
            byte,
            b'"' | b'\'' | b',' | b';' | b'}' | b']' | b')' | b'&' | b'#' | b'<' | b'>'
        )
}
fn boundary_before(text: &str, index: usize) -> bool {
    text[..index]
        .chars()
        .next_back()
        .map_or(true, |character| {
            !(character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
        })
}
fn boundary_before_label(text: &str, index: usize) -> bool {
    text[..index]
        .chars()
        .next_back()
        .map_or(true, |character| !character.is_ascii_alphanumeric())
}
fn starts_with_ascii_ci(text: &str, index: usize, word: &str) -> bool {
    text.as_bytes()
        .get(index..index + word.len())
        .is_some_and(|slice| slice.eq_ignore_ascii_case(word.as_bytes()))
}
fn normalize_label(value: &str) -> String {
    value
        .chars()
        .filter(|character| !matches!(character, '_' | '-'))
        .map(|character| character.to_ascii_lowercase())
        .collect()
}
fn label_name(value: &str) -> bool {
    let normalized = normalize_label(value);
    !normalized.is_empty() && ASSIGNMENT_LABELS.iter().any(|label| *label == normalized)
}

struct GenericMatch {
    end: usize,
    open: bool,
    keep_until: usize,
}

fn generic_match(text: &str, index: usize) -> Option<GenericMatch> {
    let bytes = text.as_bytes();
    if boundary_before(text, index) {
        if text[index..].starts_with("sk-") {
            let mut end = index + 3;
            while end < bytes.len() && is_jwt_byte(bytes[end]) {
                end += 1;
            }
            if end - (index + 3) >= 12 {
                return Some(GenericMatch {
                    end,
                    open: end == bytes.len(),
                    keep_until: index,
                });
            }
        }
        for prefix in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"] {
            if text[index..].starts_with(prefix) {
                let mut end = index + prefix.len();
                while end < bytes.len() && is_token_byte(bytes[end]) {
                    end += 1;
                }
                if end - (index + prefix.len()) >= 16 {
                    return Some(GenericMatch {
                        end,
                        open: end == bytes.len(),
                        keep_until: index,
                    });
                }
            }
        }
        if text[index..].starts_with("github_pat_") {
            let mut end = index + 11;
            while end < bytes.len() && is_token_byte(bytes[end]) {
                end += 1;
            }
            if end - (index + 11) >= 20 {
                return Some(GenericMatch {
                    end,
                    open: end == bytes.len(),
                    keep_until: index,
                });
            }
        }
        if text[index..].starts_with("eyJ") {
            let mut first_end = index + 3;
            while first_end < bytes.len() && is_jwt_byte(bytes[first_end]) {
                first_end += 1;
            }
            if first_end - (index + 3) >= 8
                && first_end < bytes.len()
                && bytes[first_end] == b'.'
            {
                let second_start = first_end + 1;
                let mut second_end = second_start;
                while second_end < bytes.len() && is_jwt_byte(bytes[second_end]) {
                    second_end += 1;
                }
                if second_end - second_start >= 8 {
                    let mut end = second_end;
                    if end < bytes.len() && bytes[end] == b'.' {
                        end += 1;
                        while end < bytes.len() && is_jwt_byte(bytes[end]) {
                            end += 1;
                        }
                    }
                    return Some(GenericMatch {
                        end,
                        open: end == bytes.len(),
                        keep_until: index,
                    });
                }
            }
        }
    }
    if let Some((value_start, end)) = scheme_value(text, index) {
        return Some(GenericMatch {
            end,
            open: end == bytes.len(),
            keep_until: value_start,
        });
    }
    assignment_match(text, index)
}

fn scheme_value(text: &str, index: usize) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    let (scheme_len, bearer) = if starts_with_ascii_ci(text, index, "bearer") {
        (6, true)
    } else if starts_with_ascii_ci(text, index, "basic") {
        (5, false)
    } else {
        return None;
    };
    if !boundary_before(text, index) {
        return None;
    }
    let mut cursor = index + scheme_len;
    if cursor >= bytes.len() || !bytes[cursor].is_ascii_whitespace() {
        return None;
    }
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    let start = cursor;
    while cursor < bytes.len() && is_value_byte(bytes[cursor]) {
        cursor += 1;
    }
    if cursor == start {
        return None;
    }
    let value = &text[start..cursor];
    let confident = if bearer {
        value.len() >= 8
            && (value.len() >= 16
                || value
                    .bytes()
                    .any(|byte| byte.is_ascii_digit() || !byte.is_ascii_alphanumeric()))
    } else {
        value.len() >= 8 && (basic_credential(value) || (cursor == bytes.len() && value.len() >= 24))
    };
    confident.then_some((start, cursor))
}

fn basic_credential(value: &str) -> bool {
    use base64::Engine as _;
    for engine in [
        &base64::engine::general_purpose::STANDARD,
        &base64::engine::general_purpose::STANDARD_NO_PAD,
        &base64::engine::general_purpose::URL_SAFE,
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
    ] {
        if let Ok(decoded) = engine.decode(value)
            && decoded.contains(&b':')
        {
            return true;
        }
    }
    false
}

fn match_normalized_label(bytes: &[u8], start: usize, label: &[u8]) -> Option<usize> {
    let mut index = start;
    let mut position = 0usize;
    while position < label.len() {
        let byte = *bytes.get(index)?;
        if byte.eq_ignore_ascii_case(&label[position]) {
            position += 1;
            index += 1;
        } else if matches!(byte, b'_' | b'-') && position > 0 {
            index += 1;
        } else {
            return None;
        }
    }
    if bytes
        .get(index)
        .is_some_and(|byte| byte.is_ascii_alphanumeric())
    {
        return None;
    }
    Some(index)
}

fn assignment_match(text: &str, index: usize) -> Option<GenericMatch> {
    let bytes = text.as_bytes();
    for label in ASSIGNMENT_LABELS {
        let Some(label_end) = match_normalized_label(bytes, index, label.as_bytes()) else {
            continue;
        };
        if !boundary_before_label(text, index) {
            continue;
        }
        let mut cursor = label_end;
        if cursor < bytes.len() && matches!(bytes[cursor], b'"' | b'\'') {
            cursor += 1;
        }
        while cursor < bytes.len() && matches!(bytes[cursor], b' ' | b'\t') {
            cursor += 1;
        }
        if cursor >= bytes.len() || !matches!(bytes[cursor], b':' | b'=') {
            continue;
        }
        cursor += 1;
        while cursor < bytes.len() && matches!(bytes[cursor], b' ' | b'\t') {
            cursor += 1;
        }
        if cursor >= bytes.len() {
            return None;
        }
        if matches!(bytes[cursor], b'"' | b'\'') {
            cursor += 1;
        }
        let value_start = cursor;
        if value_start >= bytes.len() {
            return None;
        }
        if starts_with_ascii_ci(text, value_start, "bearer")
            || starts_with_ascii_ci(text, value_start, "basic")
        {
            let scheme_len = if starts_with_ascii_ci(text, value_start, "bearer") {
                6
            } else {
                5
            };
            let mut cursor = value_start + scheme_len;
            if cursor >= bytes.len() || !bytes[cursor].is_ascii_whitespace() {
                return None;
            }
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            let inner_start = cursor;
            while cursor < bytes.len() && is_value_byte(bytes[cursor]) {
                cursor += 1;
            }
            if cursor == inner_start {
                return None;
            }
            return Some(GenericMatch {
                end: cursor,
                open: cursor == bytes.len(),
                keep_until: inner_start,
            });
        }
        let rest = &text[value_start..];
        if rest.starts_with("[REDACTED]") || rest.starts_with("[redacted]") {
            return None;
        }
        let mut end = value_start;
        while end < bytes.len() && !is_value_terminator(bytes[end]) {
            end += 1;
        }
        if end == value_start {
            return None;
        }
        return Some(GenericMatch {
            end,
            open: end == bytes.len(),
            keep_until: value_start,
        });
    }
    None
}

fn label_holdback(text: &str) -> usize {
    let limit = text.len().min(64);
    let mut hold = 0usize;
    for start in (text.len() - limit..text.len()).rev() {
        if !text.is_char_boundary(start) {
            continue;
        }
        let suffix = &text[start..];
        if !suffix.is_ascii() {
            continue;
        }
        if label_suffix_awaits_value(suffix) || partial_label(suffix) || partial_scheme(suffix) {
            hold = hold.max(suffix.len());
        }
    }
    hold
}

fn label_suffix_awaits_value(suffix: &str) -> bool {
    let mut core = suffix.trim_end_matches([' ', '\t']);
    if let Some(stripped) = core.strip_suffix('"').or_else(|| core.strip_suffix('\'')) {
        core = stripped;
    }
    let core = core.trim_end_matches([' ', '\t']);
    let Some(name) = core.strip_suffix(':').or_else(|| core.strip_suffix('=')) else {
        return false;
    };
    label_name(name.trim_end_matches([' ', '\t']))
}

fn partial_label(suffix: &str) -> bool {
    for (start, _) in suffix.char_indices() {
        let candidate = &suffix[start..];
        if candidate.is_empty()
            || !candidate
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            continue;
        }
        let normalized = normalize_label(candidate);
        if !normalized.is_empty()
            && ASSIGNMENT_LABELS
                .iter()
                .any(|label| label.starts_with(&normalized))
        {
            return true;
        }
    }
    false
}

fn partial_scheme(suffix: &str) -> bool {
    let lower = suffix.to_ascii_lowercase();
    let trimmed = lower.trim_end_matches([' ', '\t']);
    ["bearer", "basic"].iter().any(|keyword| {
        keyword.starts_with(&lower)
            || (!trimmed.is_empty() && trimmed != lower && keyword.starts_with(trimmed))
            || trimmed == *keyword
    })
}

fn header_value_holdback(text: &str) -> usize {
    let bytes = text.as_bytes();
    let mut start = bytes.len();
    while start > 0 && is_value_byte(bytes[start - 1]) {
        start -= 1;
    }
    if start == bytes.len() {
        return 0;
    }
    let mut cursor = start;
    while cursor > 0 && matches!(bytes[cursor - 1], b'"' | b'\'') {
        cursor -= 1;
    }
    while cursor > 0 && matches!(bytes[cursor - 1], b' ' | b'\t') {
        cursor -= 1;
    }
    let mut separator = false;
    if cursor > 0 && matches!(bytes[cursor - 1], b':' | b'=') {
        separator = true;
        cursor -= 1;
        while cursor > 0 && matches!(bytes[cursor - 1], b' ' | b'\t') {
            cursor -= 1;
        }
    }
    let word_end = cursor;
    while cursor > 0
        && (bytes[cursor - 1].is_ascii_alphanumeric() || matches!(bytes[cursor - 1], b'_' | b'-'))
    {
        cursor -= 1;
    }
    let word = &text[cursor..word_end];
    let scheme = word.eq_ignore_ascii_case("bearer") || word.eq_ignore_ascii_case("basic");
    if scheme || (separator && label_name(word)) {
        bytes.len() - cursor
    } else {
        0
    }
}

pub fn storage_root(database_path: &Path, kind: AdapterKind) -> Result<PathBuf> {
    Ok(database_path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("本机数据目录不可用。"))?
        .join("runtime-api")
        .join(kind.as_str())
        .join("artifacts"))
}

#[cfg(test)]
mod credential_mask_tests {
    use super::*;
    use serde_json::json;

    fn empty() -> CredentialRedactor {
        CredentialRedactor::from_values(Vec::new())
    }

    #[test]
    fn masks_known_forms_with_both_markers_and_longest_first() {
        use base64::Engine as _;
        let value = "sk_live_a+b/c=d?e&f";
        let redactor = CredentialRedactor::from_values(vec![value.to_string()]);
        let encoded: String = url::form_urlencoded::byte_serialize(value.as_bytes()).collect();
        let forms = [
            value.to_string(),
            encoded.clone(),
            encoded.replace('+', "%20"),
            base64::engine::general_purpose::STANDARD.encode(value),
            base64::engine::general_purpose::STANDARD_NO_PAD.encode(value),
            base64::engine::general_purpose::URL_SAFE.encode(value),
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value),
        ];
        for form in forms {
            assert_eq!(redactor.mask(&format!("a {form} b")), "a [REDACTED] b");
            assert_eq!(redactor.text(&format!("a {form} b")), "a [redacted] b");
        }
        let longest =
            CredentialRedactor::from_values(vec!["abcdefgh".into(), "abcdefgh-ijkl".into()]);
        assert_eq!(
            longest.mask("abcdefgh-ijkl abcdefgh"),
            "[REDACTED] [REDACTED]"
        );
        assert_eq!(redactor.text("plain"), "plain");
        assert!(!format!("{redactor:?}").contains(value));
    }

    #[test]
    fn masks_generic_credentials_and_preserves_diagnostics() {
        let redactor = empty();
        let installation = "ghs_1234567_eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.abcdefghij";
        for (input, expected) in [
            ("a sk-live-abcdefghijkl b", "a [REDACTED] b"),
            ("ghp_0123456789abcdef", "[REDACTED]"),
            (
                "github_pat_11AAAAAAA0yyyyyyyyyyyyyyyyyyyy",
                "[REDACTED]",
            ),
            (
                "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.signature_part",
                "[REDACTED]",
            ),
            (
                "Authorization: Bearer abcdefghijklmnop",
                "Authorization: Bearer [REDACTED]",
            ),
            (
                "Authorization: Bearer authentication scheme",
                "Authorization: Bearer [REDACTED] scheme",
            ),
            ("authorization: denied", "authorization: [REDACTED]"),
            ("Authorization: Bearer abc", "Authorization: Bearer [REDACTED]"),
            ("{\"api_key\":\"opaque-value\"}", "{\"api_key\":\"[REDACTED]\"}"),
            ("api_key=fixture-secret-value", "api_key=[REDACTED]"),
            ("OPENAI_API_KEY=abc", "OPENAI_API_KEY=[REDACTED]"),
            (
                "{\"accessToken\":\"opaque-value\"}",
                "{\"accessToken\":\"[REDACTED]\"}",
            ),
            ("Basic dXNlcjpwYXNz", "Basic [REDACTED]"),
        ] {
            assert_eq!(redactor.mask(input), expected, "{input}");
        }
        assert_eq!(
            redactor.mask(&format!("token {installation} ok")),
            "token [REDACTED] ok"
        );
        for preserved in [
            "GET https://api.anthropic.com/v1/messages 401 invalid_request_error",
            "BASE_URL=https://api.example.com/v1",
            "HTTP 429 code=rate_limit_error",
            "at /Users/echo/project/src/main.rs:42:13",
            "Error: ECONNRESET at connect (src/net.rs:88:13)",
            "ghost_town and ghp_short and github_pat_ docs eyJ alone",
            "sha 508682a1924a607ff19617e58efb58fb76550fa1",
            "Bearer authentication scheme",
        ] {
            assert_eq!(redactor.mask(preserved), preserved, "{preserved}");
        }
    }

    #[test]
    fn masks_utf8_and_redacted_value_without_touching_plain_text() {
        let secret = "密钥-中文秘密-12345678";
        let redactor = CredentialRedactor::from_values(vec![secret.to_string()]);
        assert_eq!(
            redactor.mask(&format!("失败 {secret} 结束 路径 /tmp/项目/main.rs:42")),
            "失败 [REDACTED] 结束 路径 /tmp/项目/main.rs:42"
        );
        let value = json!({"Authorization": format!("Bearer {secret}"), "secret": "x"});
        let displayed = redactor.redacted_value(&value);
        assert!(!displayed.to_string().contains(secret));
        assert!(displayed.to_string().contains("[redacted]"));
        assert_eq!(redactor.text("中文 没有 密钥"), "中文 没有 密钥");
    }
}

#[cfg(test)]
mod tests;
