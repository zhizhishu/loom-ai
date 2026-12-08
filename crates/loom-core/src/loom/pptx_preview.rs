// Office output validation/cache adapted from deepseek-harness (MIT), Copyright (c) 2026 DeepSeek.
// Source revision: 3a3519f292c0a15a2567c56c48adc314d8177cbf,
// packages/document/office-kit/src/{output,queue}.ts; full notice: skills/office-docx/LICENSE.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use flate2::Compression;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    ffi::OsString,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, OnceLock},
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomArtifactPptxSlide {
    pub label: String,
    pub hidden: bool,
    pub jpeg_base64: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomArtifactPptxPreview {
    pub status: String,
    pub missing_dependency: Option<String>,
    pub error: Option<String>,
    pub slides: Vec<LoomArtifactPptxSlide>,
}

fn which(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths).find_map(|dir| {
            let path = dir.join(name);
            if path.is_file() {
                return Some(path);
            }
            if cfg!(windows) {
                for suffix in [".exe", ".bat", ".cmd"] {
                    let path = dir.join(format!("{name}{suffix}"));
                    if path.is_file() {
                        return Some(path);
                    }
                }
            }
            None
        })
    })
}

fn bundled_office_command(name: &str) -> Option<PathBuf> {
    let root = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let candidates: &[&str] = if cfg!(windows) {
        match name {
            "soffice" => &["runtime/office/windows-x64/libreoffice/program/soffice.exe"],
            _ => &[
                "runtime/office/windows-x64/poppler/bin/pdftoppm.exe",
                "runtime/office/windows-x64/poppler/pdftoppm.exe",
            ],
        }
    } else {
        match name {
            "soffice" => &["runtime/office/linux-x64/libreoffice/program/soffice"],
            _ => &["runtime/office/linux-x64/poppler/bin/pdftoppm"],
        }
    };
    candidates
        .iter()
        .map(|relative| root.join(relative))
        .find(|path| path.is_file())
}

fn office_command(name: &str) -> Option<PathBuf> {
    bundled_office_command(name).or_else(|| which(name))
}

fn poppler_ld_library_path() -> Option<std::ffi::OsString> {
    if cfg!(windows) {
        return None;
    }
    let root = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let office = root.join("runtime/office/linux-x64");
    if !office.join("poppler/bin/pdftoppm").is_file() {
        return std::env::var_os("LD_LIBRARY_PATH");
    }
    let mut paths = vec![office.join("poppler/lib")];
    if let Some(existing) = std::env::var_os("LD_LIBRARY_PATH") {
        paths.extend(std::env::split_paths(&existing))
    }
    std::env::join_paths(paths).ok()
}

fn zip_entries(bytes: &[u8]) -> Option<Vec<(String, Vec<u8>)>> {
    let eocd_pos = bytes
        .windows(22)
        .rev()
        .position(|w| w[..4] == [0x50, 0x4b, 0x05, 0x06])
        .map(|back| bytes.len() - back - 22)?;
    let eocd = bytes.get(eocd_pos..eocd_pos + 22)?;
    let count = (eocd[10] as usize) | ((eocd[11] as usize) << 8);
    let mut pos = u32::from_le_bytes(eocd[16..20].try_into().ok()?) as usize;
    let mut entries = Vec::new();
    // Bound expanded OOXML, not just the compressed archived input.
    let mut remaining = 64 * 1024 * 1024usize;
    for _ in 0..count {
        if bytes.get(pos..pos + 46)?[..4] != [0x50, 0x4b, 0x01, 0x02] {
            return None;
        }
        let method = u16::from_le_bytes(bytes[pos + 10..pos + 12].try_into().ok()?);
        let compressed = u32::from_le_bytes(bytes[pos + 20..pos + 24].try_into().ok()?) as usize;
        let name_len = u16::from_le_bytes(bytes[pos + 28..pos + 30].try_into().ok()?) as usize;
        let extra_len = u16::from_le_bytes(bytes[pos + 30..pos + 32].try_into().ok()?) as usize;
        let comment_len = u16::from_le_bytes(bytes[pos + 32..pos + 34].try_into().ok()?) as usize;
        let local = u32::from_le_bytes(bytes[pos + 42..pos + 46].try_into().ok()?) as usize;
        let name = std::str::from_utf8(bytes.get(pos + 46..pos + 46 + name_len)?)
            .ok()?
            .to_string();
        let local_name =
            u16::from_le_bytes(bytes.get(local + 26..local + 28)?.try_into().ok()?) as usize;
        let local_extra =
            u16::from_le_bytes(bytes.get(local + 28..local + 30)?.try_into().ok()?) as usize;
        let start = local + 30 + local_name + local_extra;
        let data = bytes.get(start..start + compressed)?;
        let data = match method {
            0 if data.len() <= remaining => data.to_vec(),
            8 => {
                let mut out = Vec::new();
                flate2::read::DeflateDecoder::new(data)
                    .take(remaining as u64 + 1)
                    .read_to_end(&mut out)
                    .ok()?;
                out
            }
            _ => return None,
        };
        remaining = remaining.checked_sub(data.len())?;
        entries.push((name, data));
        pos += 46 + name_len + extra_len + comment_len;
    }
    Some(entries)
}

fn read_zip_entry(bytes: &[u8], wanted: &str) -> Option<Vec<u8>> {
    zip_entries(bytes)?
        .into_iter()
        .find(|(name, _)| name == wanted)
        .map(|(_, data)| data)
}

fn u16le(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes())
}
fn u32le(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes())
}

fn write_zip_entries(entries: &[(String, Vec<u8>)]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        if name.len() > u16::MAX as usize || data.len() > u32::MAX as usize {
            return Err("office zip entry too large".into());
        }
        let mut encoder = flate2::write::DeflateEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(data).map_err(|e| e.to_string())?;
        let compressed = encoder.finish().map_err(|e| e.to_string())?;
        if compressed.len() > u32::MAX as usize {
            return Err("office zip entry too large".into());
        }
        let mut crc = flate2::Crc::new();
        crc.update(data);
        let offset = out.len() as u32;
        u32le(&mut out, 0x04034b50);
        u16le(&mut out, 20);
        u16le(&mut out, 0x0800);
        u16le(&mut out, 8);
        u16le(&mut out, 0);
        u16le(&mut out, 0);
        u32le(&mut out, crc.sum());
        u32le(&mut out, compressed.len() as u32);
        u32le(&mut out, data.len() as u32);
        u16le(&mut out, name.len() as u16);
        u16le(&mut out, 0);
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(&compressed);
        u32le(&mut central, 0x02014b50);
        u16le(&mut central, 20);
        u16le(&mut central, 20);
        u16le(&mut central, 0x0800);
        u16le(&mut central, 8);
        u16le(&mut central, 0);
        u16le(&mut central, 0);
        u32le(&mut central, crc.sum());
        u32le(&mut central, compressed.len() as u32);
        u32le(&mut central, data.len() as u32);
        u16le(&mut central, name.len() as u16);
        u16le(&mut central, 0);
        u16le(&mut central, 0);
        u16le(&mut central, 0);
        u16le(&mut central, 0);
        u32le(&mut central, 0);
        u32le(&mut central, offset);
        central.extend_from_slice(name.as_bytes());
    }
    if entries.len() > u16::MAX as usize {
        return Err("too many office zip entries".into());
    }
    let central_offset = out.len() as u32;
    let central_len = central.len() as u32;
    out.extend_from_slice(&central);
    u32le(&mut out, 0x06054b50);
    u16le(&mut out, 0);
    u16le(&mut out, 0);
    u16le(&mut out, entries.len() as u16);
    u16le(&mut out, entries.len() as u16);
    u32le(&mut out, central_len);
    u32le(&mut out, central_offset);
    u16le(&mut out, 0);
    Ok(out)
}

fn attr(tag: &str, name: &str) -> Option<String> {
    for quote in ['"', '\''] {
        let needle = format!("{name}={quote}");
        if let Some(start) = tag.find(&needle) {
            let rest = &tag[start + needle.len()..];
            if let Some(end) = rest.find(quote) {
                return Some(rest[..end].to_string());
            }
        }
    }
    None
}

fn replace_xml_attr(tag: &str, name: &str, value: &str) -> String {
    for quote in ['"', '\''] {
        let needle = format!("{name}={quote}");
        if let Some(start) = tag.find(&needle) {
            let value_start = start + needle.len();
            if let Some(end) = tag[value_start..].find(quote) {
                return format!(
                    "{}{}{quote}{}{}{}",
                    &tag[..value_start],
                    "",
                    value,
                    "",
                    &tag[value_start + end + 1..]
                );
            }
        }
    }
    tag.to_string()
}

fn cut_outside_links(rels: &str) -> Option<Vec<u8>> {
    let mut out = String::new();
    let mut rest = rels;
    let mut cut = false;
    while let Some(pos) = rest.find("<Relationship") {
        out.push_str(&rest[..pos]);
        let after = &rest[pos..];
        let Some(end) = after.find('>') else {
            return Some(br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>"#.to_vec());
        };
        let tag = &after[..=end];
        let external = attr(tag, "TargetMode").is_some_and(|v| v.eq_ignore_ascii_case("external"));
        let target = attr(tag, "Target").unwrap_or_default();
        let lower = target.to_ascii_lowercase();
        let web_or_mail = lower.starts_with("http:")
            || lower.starts_with("https:")
            || lower.starts_with("mailto:");
        let hyperlink = attr(tag, "Type").is_some_and(|value| value.ends_with("/hyperlink"));
        if external && !(hyperlink && web_or_mail) {
            out.push_str(&replace_xml_attr(tag, "Target", "about:blank"));
            cut = true;
        } else {
            out.push_str(tag);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    cut.then(|| out.into_bytes())
}

fn without_outside_links(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let entries = zip_entries(bytes).ok_or("office zip cannot be parsed")?;
    let mut changed = false;
    let mut rewritten = Vec::with_capacity(entries.len());
    for (name, data) in entries {
        if name.to_ascii_lowercase().ends_with(".rels") && data.len() <= 32 * 1024 * 1024 {
            let text = String::from_utf8_lossy(&data);
            if let Some(cut) = cut_outside_links(&text) {
                changed = true;
                rewritten.push((name, cut));
                continue;
            }
        }
        rewritten.push((name, data));
    }
    if changed {
        write_zip_entries(&rewritten)
    } else {
        Ok(bytes.to_vec())
    }
}

fn opc_target(target: &str, external: bool) -> Option<String> {
    if external {
        return None;
    }
    let mut parts: Vec<&str> = vec!["ppt"];
    for part in target.trim_start_matches('/').split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(part),
        }
    }
    Some(parts.join("/"))
}

#[derive(Clone)]
struct SlideInfo {
    name: String,
    hidden: bool,
}

fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            let entity = &after[..semi];
            match entity {
                "amp" => out.push('&'),
                "lt" => out.push('<'),
                "gt" => out.push('>'),
                "quot" => out.push('"'),
                "apos" => out.push('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    if let Ok(code) = u32::from_str_radix(&entity[2..], 16) {
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                        }
                    }
                }
                _ if entity.starts_with('#') => {
                    if let Ok(code) = entity[1..].parse::<u32>() {
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                        }
                    }
                }
                _ => {
                    out.push('&');
                    out.push_str(entity);
                    out.push(';');
                }
            }
            rest = &after[semi + 1..];
        } else {
            out.push('&');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn extract_paragraph_text(paragraph_xml: &str) -> String {
    let mut buf = String::new();
    let mut rest = paragraph_xml;
    while let Some(pos) = rest.find("<a:t") {
        let after = &rest[pos + 4..];
        let Some(first) = after.as_bytes().first().copied() else {
            break;
        };
        if !matches!(first, b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/') {
            rest = after;
            continue;
        }
        let Some(open_end) = after.find('>') else {
            break;
        };
        if after[..open_end].ends_with('/') {
            rest = &after[open_end + 1..];
            continue;
        }
        let content = &after[open_end + 1..];
        let Some(close_pos) = content.find("</a:t>") else {
            break;
        };
        buf.push_str(&decode_xml_entities(&content[..close_pos]));
        rest = &content[close_pos + 6..];
    }
    buf.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn extract_slide_title(xml: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(xml);
    let mut rest = text.as_ref();
    while let Some(pos) = rest.find("<a:p") {
        let after = &rest[pos + 4..];
        let Some(first) = after.as_bytes().first().copied() else {
            break;
        };
        if !matches!(first, b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/') {
            rest = after;
            continue;
        }
        let Some(open_end) = after.find('>') else {
            break;
        };
        if after[..open_end].ends_with('/') {
            rest = &after[open_end + 1..];
            continue;
        }
        let body = &after[open_end + 1..];
        let Some(close_pos) = body.find("</a:p>") else {
            break;
        };
        let candidate = extract_paragraph_text(&body[..close_pos]);
        if !candidate.is_empty() {
            let trimmed: String = candidate.chars().take(160).collect();
            return Some(trimmed);
        }
        rest = &body[close_pos + 6..];
    }
    None
}

fn slide_info(bytes: &[u8]) -> Result<Vec<SlideInfo>, String> {
    let rels = read_zip_entry(bytes, "ppt/_rels/presentation.xml.rels")
        .ok_or("missing presentation relationships")?;
    let rels = String::from_utf8_lossy(&rels);
    let mut rid_to_part = Vec::new();
    let mut rest = rels.as_ref();
    while let Some(pos) = rest.find("<Relationship") {
        let after = &rest[pos..];
        let end = after.find('>').ok_or("bad relationship xml")?;
        let tag = &after[..=end];
        if attr(tag, "Type").is_some_and(|v| v.ends_with("/slide")) {
            if let (Some(id), Some(target)) = (attr(tag, "Id"), attr(tag, "Target")) {
                let external = attr(tag, "TargetMode").is_some_and(|v| v == "External");
                if let Some(part) = opc_target(&target, external) {
                    rid_to_part.push((id, part))
                }
            }
        }
        rest = &after[end + 1..];
    }
    let pres = read_zip_entry(bytes, "ppt/presentation.xml").ok_or("missing presentation.xml")?;
    let pres = String::from_utf8_lossy(&pres);
    let mut out = Vec::new();
    let mut rest = pres.as_ref();
    while let Some(pos) = rest.find("<p:sldId") {
        let after = &rest[pos..];
        let end = after.find('>').ok_or("bad presentation xml")?;
        let tag = &after[..=end];
        if let Some(rid) = attr(tag, "r:id") {
            if let Some((_, part)) = rid_to_part.iter().find(|(id, _)| *id == rid) {
                let xml = read_zip_entry(bytes, part).ok_or_else(|| format!("missing {part}"))?;
                let head = String::from_utf8_lossy(&xml[..xml.len().min(2048)]);
                let root_start = head.find("<p:sld").unwrap_or(0);
                let root_end = head[root_start..]
                    .find('>')
                    .map(|end| root_start + end)
                    .unwrap_or(head.len());
                let root = &head[root_start..root_end];
                let hidden = root.contains("show=\"0\"")
                    || root.contains("show='0'")
                    || root.contains("show=\"false\"")
                    || root.contains("show='false'");
                let fallback_name = part.rsplit('/').next().unwrap_or(part).to_string();
                let name = extract_slide_title(&xml).unwrap_or(fallback_name);
                out.push(SlideInfo { name, hidden });
            }
        }
        rest = &after[end + 1..];
    }
    if out.is_empty() {
        Err("no slides in presentation order".into())
    } else {
        Ok(out)
    }
}

fn libreoffice_profile_url(profile: &Path) -> Result<String, String> {
    url::Url::from_file_path(profile)
        .map(|url| url.to_string())
        .map_err(|()| {
            format!(
                "LibreOffice profile is not an absolute path: {}",
                profile.display()
            )
        })
}

/// The Office formats this module converts through one isolated LibreOffice profile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OfficePreviewFormat {
    Docx,
    Pptx,
}

impl OfficePreviewFormat {
    /// Source extension: LibreOffice picks the import filter from it.
    fn extension(self) -> &'static str {
        match self {
            Self::Docx => "docx",
            Self::Pptx => "pptx",
        }
    }
}

/// Real PDF bytes for one archived Office document, or why there are none.
///
/// The archived source is never a member: a failure has no bytes of its own to hand back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OfficePdfPreview {
    Ready(Vec<u8>),
    MissingDependency(String),
    Failed(String),
}

/// Ported from DSH `maxOutputBytes` (`document/office-kit/src/index.ts:100`), lowered to what a
/// base64 JSON preview can carry; a bigger PDF is reported, never truncated.
const MAX_OFFICE_PDF_PREVIEW_BYTES: usize = 16 * 1024 * 1024;
/// Ported from DSH `maxCachedEntries`/`maxCachedBytes` (`document/office-kit/src/index.ts:92-93`).
const MAX_PDF_CACHE_ENTRIES: usize = 4;
const MAX_PDF_CACHE_BYTES: usize = 32 * 1024 * 1024;
/// Ported from DSH's converter generation (`document/office-kit/src/identity.ts:15`): bumping it
/// retires every cached PDF, which is what invalidates a render after a LibreOffice/font change.
const PDF_CACHE_GENERATION: &str = "loom-office-pdf/1";
/// Upstream operation JSON for a PDF preview (`document/office-kit/src/queue.ts:146,265`).
const PDF_OPERATION: &str = "{\"kind\":\"pdf\"}";

/// Ported from DSH's required-converter admission: a DOCX preview returns PDF bytes, so only the
/// converter itself is required, while the PPTX page path still rasterizes through pdftoppm.
fn missing_conversion_tool(
    format: OfficePreviewFormat,
    soffice: bool,
    pdftoppm: bool,
) -> Option<&'static str> {
    match format {
        OfficePreviewFormat::Docx if soffice => None,
        OfficePreviewFormat::Docx => Some("soffice"),
        OfficePreviewFormat::Pptx => match (soffice, pdftoppm) {
            (true, true) => None,
            (false, true) => Some("soffice"),
            (true, false) => Some("pdftoppm"),
            (false, false) => Some("soffice,pdftoppm"),
        },
    }
}

fn conversion_command_missing(format: OfficePreviewFormat) -> Option<&'static str> {
    missing_conversion_tool(
        format,
        office_command("soffice").is_some(),
        office_command("pdftoppm").is_some(),
    )
}

/// One prepared soffice invocation kept as plain data, so argument construction is testable
/// without starting a process.
struct PdfConversionInvocation {
    program: PathBuf,
    args: Vec<OsString>,
    envs: Vec<(&'static str, OsString)>,
}

impl PdfConversionInvocation {
    fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command.args(&self.args);
        for (key, value) in &self.envs {
            command.env(key, value);
        }
        command
    }
}

fn pdf_conversion_invocation(
    program: &Path,
    profile_url: &str,
    output: &Path,
    input: &Path,
) -> PdfConversionInvocation {
    PdfConversionInvocation {
        program: program.to_path_buf(),
        args: vec![
            OsString::from(format!("-env:UserInstallation={profile_url}")),
            "--headless".into(),
            "--convert-to".into(),
            "pdf".into(),
            "--outdir".into(),
            output.as_os_str().to_os_string(),
            input.as_os_str().to_os_string(),
        ],
        envs: vec![("SAL_USE_VCLPLUGIN", "svp".into())],
    }
}

/// Isolated input file name: a fixed literal per format, never derived from the artifact path.
fn input_path(root: &Path, format: OfficePreviewFormat) -> PathBuf {
    root.join(format!("input.{}", format.extension()))
}

#[derive(Debug, PartialEq, Eq)]
enum PdfOutputError {
    TooLarge,
    Invalid(String),
}

impl std::fmt::Display for PdfOutputError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooLarge => formatter.write_str("the converter output exceeds its byte limit"),
            Self::Invalid(detail) => formatter.write_str(detail),
        }
    }
}

/// Ported from DSH `readOutput` (`document/office-kit/src/output.ts:16-38`): refuse missing,
/// link-shaped, oversized, and changed output, and return bytes independent of the scratch file.
fn read_output(path: &Path, limit: usize) -> Result<Vec<u8>, PdfOutputError> {
    let entry = fs::symlink_metadata(path).map_err(|error| {
        PdfOutputError::Invalid(format!("the converter output is not readable: {error}"))
    })?;
    if entry.file_type().is_symlink() || !entry.file_type().is_file() {
        return Err(PdfOutputError::Invalid(
            "the converter output is not a regular file".into(),
        ));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    // The unix flag mirrors upstream's `O_NOFOLLOW`; Windows refuses a link through the pre-open
    // `symlink_metadata` check above and the opened-file re-check below.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path).map_err(|error| {
        PdfOutputError::Invalid(format!("the converter output cannot be opened: {error}"))
    })?;
    let opened = file.metadata().map_err(|error| {
        PdfOutputError::Invalid(format!("the converter output cannot be inspected: {error}"))
    })?;
    if !opened.is_file() {
        return Err(PdfOutputError::Invalid(
            "the converter output is not a regular file".into(),
        ));
    }
    if opened.len() > limit as u64 {
        return Err(PdfOutputError::TooLarge);
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| {
            PdfOutputError::Invalid(format!("the converter output cannot be read: {error}"))
        })?;
    if bytes.len() > limit {
        return Err(PdfOutputError::TooLarge);
    }
    if bytes.len() as u64 != opened.len() {
        return Err(PdfOutputError::Invalid(
            "the converter output changed while it was read".into(),
        ));
    }
    Ok(bytes)
}

/// Ported from DSH `readPdf` (`document/office-kit/src/output.ts:47-54`): the header plus `%%EOF`
/// inside the last 1024 bytes, so a truncated or non-PDF file is never served as a preview.
fn complete_pdf(bytes: &[u8]) -> bool {
    let header = &bytes[..bytes.len().min(8)];
    if !(header.len() == 8
        && header.starts_with(b"%PDF-")
        && header[5].is_ascii_digit()
        && header[6] == b'.'
        && header[7].is_ascii_digit())
    {
        return false;
    }
    let tail = &bytes[bytes.len().saturating_sub(1024)..];
    String::from_utf8_lossy(tail).trim_end().ends_with("%%EOF")
}

/// Ported from DSH's successful-output cache identity (`document/office-kit/src/queue.ts:265-267`):
/// `generation:sha256(extension NUL operation NUL bytes)`.
fn pdf_cache_key(format: OfficePreviewFormat, bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format.extension().as_bytes());
    hasher.update(b"\0");
    hasher.update(PDF_OPERATION.as_bytes());
    hasher.update(b"\0");
    hasher.update(bytes);
    format!("{}:{:x}", PDF_CACHE_GENERATION, hasher.finalize())
}

/// Ported from DSH's retained-output bound (`document/office-kit/src/queue.ts:305-316`): a bounded
/// LRU of successful PDFs, never failures and never an entry above the byte bound.
struct PdfCache {
    max_entries: usize,
    max_bytes: usize,
    bytes: usize,
    entries: VecDeque<(String, Vec<u8>)>,
}

impl PdfCache {
    fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            max_bytes,
            bytes: 0,
            entries: VecDeque::new(),
        }
    }

    /// A hit comes back as an independent copy and moves to most-recently-used.
    fn get(&mut self, key: &str) -> Option<Vec<u8>> {
        let index = self.entries.iter().position(|(stored, _)| stored == key)?;
        let entry = self.entries.remove(index)?;
        let pdf = entry.1.clone();
        self.entries.push_back(entry);
        Some(pdf)
    }

    fn put(&mut self, key: String, pdf: &[u8]) {
        if pdf.len() > self.max_bytes {
            return;
        }
        if let Some(index) = self.entries.iter().position(|(stored, _)| *stored == key) {
            if let Some(replaced) = self.entries.remove(index) {
                self.bytes -= replaced.1.len();
            }
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= self.max_entries || self.bytes + pdf.len() > self.max_bytes)
        {
            if let Some((_, oldest)) = self.entries.pop_front() {
                self.bytes -= oldest.len();
            }
        }
        self.bytes += pdf.len();
        self.entries.push_back((key, pdf.to_vec()));
    }
}

fn office_pdf_cache() -> &'static Mutex<PdfCache> {
    static CACHE: OnceLock<Mutex<PdfCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(PdfCache::new(MAX_PDF_CACHE_ENTRIES, MAX_PDF_CACHE_BYTES)))
}

fn cached_pdf(key: &str) -> Option<Vec<u8>> {
    office_pdf_cache().lock().ok()?.get(key)
}

fn retain_pdf(key: String, pdf: &[u8]) {
    if let Ok(mut cache) = office_pdf_cache().lock() {
        cache.put(key, pdf);
    }
}

/// Convert one Office document to validated PDF bytes inside its own temporary directory.
fn convert_to_pdf(bytes: &[u8], format: OfficePreviewFormat) -> Result<Vec<u8>, String> {
    let root = std::env::temp_dir().join(format!(
        "loom-{}-{}-{}",
        format.extension(),
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let result = convert_to_pdf_in_root(bytes, &root, format);
    let _ = fs::remove_dir_all(&root);
    result
}

fn convert_to_pdf_in_root(
    bytes: &[u8],
    root: &Path,
    format: OfficePreviewFormat,
) -> Result<Vec<u8>, String> {
    let input = input_path(root, format);
    fs::write(&input, bytes).map_err(|e| e.to_string())?;
    let profile = root.join("lo-profile");
    fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
    let profile_url = libreoffice_profile_url(&profile)?;
    let invocation = pdf_conversion_invocation(
        &office_command("soffice").ok_or("soffice missing")?,
        &profile_url,
        root,
        &input,
    );
    let output = invocation
        .command()
        .output()
        .map_err(|e| format!("soffice failed to start: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "PDF conversion failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let pdf = read_output(&root.join("input.pdf"), MAX_OFFICE_PDF_PREVIEW_BYTES)
        .map_err(|error| error.to_string())?;
    if !complete_pdf(&pdf) {
        return Err("the converter did not produce a complete PDF".into());
    }
    Ok(pdf)
}

/// The DOCX path: one validated PDF for the archived document, never the source archive.
pub(crate) fn render_docx_pdf(bytes: &[u8]) -> OfficePdfPreview {
    render_office_pdf(bytes, OfficePreviewFormat::Docx)
}

fn render_office_pdf(bytes: &[u8], format: OfficePreviewFormat) -> OfficePdfPreview {
    let key = pdf_cache_key(format, bytes);
    if let Some(pdf) = cached_pdf(&key) {
        return OfficePdfPreview::Ready(pdf);
    }
    // Parse and sanitize before any PATH lookup or process: an unreadable archive fails here,
    // deterministically, even on a machine that happens to have LibreOffice installed.
    let source = match without_outside_links(bytes) {
        Ok(source) => source,
        Err(error) => return OfficePdfPreview::Failed(error),
    };
    if let Some(missing) = conversion_command_missing(format) {
        return OfficePdfPreview::MissingDependency(missing.into());
    }
    match convert_to_pdf(&source, format) {
        Ok(pdf) => {
            retain_pdf(key, &pdf);
            OfficePdfPreview::Ready(pdf)
        }
        Err(error) => OfficePdfPreview::Failed(error),
    }
}

pub fn render_pptx_preview(bytes: &[u8]) -> LoomArtifactPptxPreview {
    if let Some(missing) = conversion_command_missing(OfficePreviewFormat::Pptx) {
        return LoomArtifactPptxPreview {
            status: "missing_dependency".into(),
            missing_dependency: Some(missing.into()),
            error: None,
            slides: vec![],
        };
    }
    match render_pptx_preview_inner(bytes) {
        Ok(slides) => LoomArtifactPptxPreview {
            status: "ready".into(),
            missing_dependency: None,
            error: None,
            slides,
        },
        Err(error) => LoomArtifactPptxPreview {
            status: "conversion_failed".into(),
            missing_dependency: None,
            error: Some(error),
            slides: vec![],
        },
    }
}

fn render_pptx_preview_inner(bytes: &[u8]) -> Result<Vec<LoomArtifactPptxSlide>, String> {
    let info = slide_info(bytes)?;
    let root = std::env::temp_dir().join(format!(
        "loom-pptx-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let result = render_with_soffice(bytes, &root, &info);
    let _ = fs::remove_dir_all(&root);
    result
}

fn render_with_soffice(
    bytes: &[u8],
    root: &Path,
    info: &[SlideInfo],
) -> Result<Vec<LoomArtifactPptxSlide>, String> {
    let format = OfficePreviewFormat::Pptx;
    let input = input_path(root, format);
    let source = without_outside_links(bytes)?;
    let pdf = root.join("input.pdf");
    // The successful intermediate PDF joins the same bounded cache as DOCX: a cache hit only
    // skips the soffice process and still drives the unchanged per-page pdftoppm path below. A
    // PDF above the cache byte bound is neither cached nor rejected, so a big deck keeps the
    // pre-cache behavior and limits; the 16 MiB DOCX preview bound never applies to this path.
    let key = pdf_cache_key(format, &source);
    if let Some(cached) = cached_pdf(&key) {
        fs::write(&pdf, cached).map_err(|e| e.to_string())?;
    } else {
        fs::write(&input, source).map_err(|e| e.to_string())?;
        let profile = root.join("lo-profile");
        fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
        let profile_url = libreoffice_profile_url(&profile)?;
        let invocation = pdf_conversion_invocation(
            &office_command("soffice").ok_or("soffice missing")?,
            &profile_url,
            root,
            &input,
        );
        let output = invocation
            .command()
            .output()
            .map_err(|e| format!("soffice failed to start: {e}"))?;
        if !output.status.success() || !pdf.is_file() {
            return Err(format!(
                "PDF conversion failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        // Best-effort cache fill: a PDF beyond the cache bound or without the ported PDF header
        // and `%%EOF` simply is not retained; rasterization below stays on the existing path.
        if let Ok(pdf_bytes) = read_output(&pdf, MAX_PDF_CACHE_BYTES) {
            if complete_pdf(&pdf_bytes) {
                retain_pdf(key, &pdf_bytes);
            }
        }
    }
    let output = Command::new(office_command("pdftoppm").ok_or("pdftoppm missing")?)
        .args(["-jpeg", "-r", "100"])
        .arg(&pdf)
        .arg(root.join("slide"))
        .env(
            "LD_LIBRARY_PATH",
            poppler_ld_library_path().unwrap_or_default(),
        )
        .output()
        .map_err(|e| format!("pdftoppm failed to start: {e}"))?;
    if !output.status.success() {
        return Err("Image conversion failed".into());
    }
    let mut images: Vec<PathBuf> = fs::read_dir(root)
        .map_err(|e| e.to_string())?
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("slide-") && n.ends_with(".jpg"))
        })
        .collect();
    images.sort();
    let visible_count = info.iter().filter(|slide| !slide.hidden).count();
    let rendered_hidden = images.len() == info.len() && info.len() != visible_count;
    if !rendered_hidden && images.len() != visible_count {
        return Err(format!(
            "LibreOffice rendered {} page(s) for {} visible slide(s) of {}; thumbnails would be mislabeled",
            images.len(),
            visible_count,
            info.len()
        ));
    }
    let mut image_index = 0usize;
    let mut slides = Vec::new();
    for slide in info {
        let rendered = rendered_hidden || !slide.hidden;
        let jpeg_base64 = if rendered {
            let path = images
                .get(image_index)
                .ok_or("rendered slide image missing")?;
            image_index += 1;
            Some(STANDARD.encode(fs::read(path).map_err(|e| e.to_string())?))
        } else {
            None
        };
        slides.push(LoomArtifactPptxSlide {
            label: format!(
                "{}{}",
                slide.name,
                if slide.hidden { " (hidden)" } else { "" }
            ),
            hidden: slide.hidden,
            jpeg_base64,
        });
    }
    Ok(slides)
}

#[cfg(test)]
mod tests {
    use super::{
        OfficePdfPreview, OfficePreviewFormat, PDF_CACHE_GENERATION, PdfCache, PdfOutputError,
        attr, complete_pdf, input_path, libreoffice_profile_url, missing_conversion_tool,
        pdf_cache_key, pdf_conversion_invocation, read_output,
    };
    use std::path::Path;
    #[test]
    fn attr_reads_both_quote_forms() {
        assert_eq!(attr("<x r:id=\"rId2\"/>", "r:id").as_deref(), Some("rId2"));
        assert_eq!(attr("<x r:id='rId3'/>", "r:id").as_deref(), Some("rId3"));
    }

    #[test]
    fn outside_links_are_cut_after_zip_rewrite() {
        let rels = br#"<Relationships xmlns="x"><Relationship Id="rId1" Type="t" Target="file:///etc/passwd" TargetMode="External"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test" TargetMode="External"/><Relationship Id="rId3" Type="image" Target="https://internal.test/image.png" TargetMode="External"/></Relationships>"#.to_vec();
        let zipped =
            super::write_zip_entries(&[("ppt/slides/_rels/slide1.xml.rels".into(), rels)]).unwrap();
        let sanitized = super::without_outside_links(&zipped).unwrap();
        let rels = String::from_utf8(
            super::read_zip_entry(&sanitized, "ppt/slides/_rels/slide1.xml.rels").unwrap(),
        )
        .unwrap();
        assert!(rels.contains("about:blank"));
        assert!(rels.contains("https://example.test"));
        assert!(!rels.contains("file:///etc/passwd"));
        assert!(!rels.contains("https://internal.test/image.png"));
    }

    #[cfg(windows)]
    #[test]
    fn libreoffice_profile_url_is_a_windows_file_url() {
        let profile = Path::new(r"C:\Users\loom\AppData\Local\Temp\loom-pptx-1\lo profile");
        let url = libreoffice_profile_url(profile).unwrap();
        assert!(url.starts_with("file:///C:/"), "{url}");
        assert!(!url.contains('\\'), "{url}");
        assert!(url.contains("lo%20profile"), "{url}");
        assert!(libreoffice_profile_url(Path::new(r"relative\lo profile")).is_err());
    }

    #[cfg(not(windows))]
    #[test]
    fn libreoffice_profile_url_is_a_unix_file_url() {
        let profile = Path::new("/tmp/loom-pptx-1/lo profile");
        let url = libreoffice_profile_url(profile).unwrap();
        assert!(url.starts_with("file:///tmp/loom-pptx-1/"), "{url}");
        assert!(!url.contains('\\'), "{url}");
        assert!(url.contains("lo%20profile"), "{url}");
        assert!(libreoffice_profile_url(Path::new("relative/lo profile")).is_err());
    }

    /// The isolated input name is a fixed literal, so the artifact path can never take part in the
    /// temporary file layout; both formats share the same root and the same cleanup.
    #[test]
    fn office_input_names_are_fixed_inside_the_isolated_root() {
        let root = std::env::temp_dir().join("loom-office-unit-root");
        for (format, name) in [
            (OfficePreviewFormat::Docx, "input.docx"),
            (OfficePreviewFormat::Pptx, "input.pptx"),
        ] {
            let input = input_path(&root, format);
            assert_eq!(
                input.file_name().and_then(|file_name| file_name.to_str()),
                Some(name)
            );
            assert_eq!(input.parent(), Some(root.as_path()));
        }
    }

    /// The soffice command stays headless, isolated and PDF-only: one argument per box (no shell
    /// string) and no font argument that could displace the system Noto CJK fontconfig setup.
    #[test]
    fn pdf_conversion_arguments_are_headless_isolated_and_pdf_only() {
        let root = std::env::temp_dir().join("loom-docx-unit-root");
        let input = input_path(&root, OfficePreviewFormat::Docx);
        let invocation = pdf_conversion_invocation(
            Path::new("soffice"),
            "file:///tmp/loom-docx-unit-root/lo-profile",
            &root,
            &input,
        );
        assert_eq!(invocation.program.as_path(), Path::new("soffice"));
        let args: Vec<String> = invocation
            .args
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args.len(), 7, "{args:?}");
        assert_eq!(
            args[0],
            "-env:UserInstallation=file:///tmp/loom-docx-unit-root/lo-profile"
        );
        assert_eq!(args[1], "--headless");
        assert_eq!(args[2], "--convert-to");
        assert_eq!(args[3], "pdf");
        assert_eq!(args[4], "--outdir");
        assert_eq!(Path::new(&args[5]), root.as_path());
        assert_eq!(Path::new(&args[6]), input.as_path());
        assert_eq!(
            invocation.envs,
            vec![("SAL_USE_VCLPLUGIN", std::ffi::OsString::from("svp"))]
        );
        assert!(
            !args.iter().any(|arg| arg.contains("font")),
            "assertion no font override displaces the system fontconfig setup: {args:?}"
        );
    }

    /// OPC targets are resolved from the package root, not from `ppt/`: one `..` lands on a legal
    /// package-relative part, and only a target that steps above the package root is refused.
    #[test]
    fn opc_target_refuses_only_targets_that_leave_the_package_root() {
        assert_eq!(
            super::opc_target("slides/slide1.xml", false).as_deref(),
            Some("ppt/slides/slide1.xml")
        );
        assert_eq!(
            super::opc_target("./slides//slide1.xml", false).as_deref(),
            Some("ppt/slides/slide1.xml")
        );
        assert_eq!(
            super::opc_target("/slides/slide2.xml", false).as_deref(),
            Some("ppt/slides/slide2.xml")
        );
        // One `..` pops the `ppt` base and stays inside the package: a legal part, not an escape.
        assert_eq!(
            super::opc_target("../evil.xml", false).as_deref(),
            Some("evil.xml")
        );
        // Stepping past the package root is the actual boundary, and only that is refused.
        assert_eq!(
            super::opc_target("slides/../../etc/passwd", false).as_deref(),
            Some("etc/passwd")
        );
        assert_eq!(super::opc_target("../../etc/passwd", false), None);
        assert_eq!(super::opc_target("../../../etc/passwd", false), None);
        assert_eq!(
            super::opc_target("https://example.test/slide.xml", true),
            None
        );
    }

    /// Ported from `office-kit/src/output.ts:16-38`: only a regular file inside its limit is read;
    /// the limit is inclusive and checked before reading. No converter is started here.
    #[test]
    fn read_output_refuses_non_regular_and_oversized_output() {
        let root =
            std::env::temp_dir().join(format!("loom-office-output-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let pdf = root.join("preview.pdf");
        let bytes = b"%PDF-1.7\npreview\n%%EOF\n";
        std::fs::write(&pdf, bytes).unwrap();
        assert_eq!(read_output(&pdf, bytes.len()).unwrap(), bytes.to_vec());
        assert_eq!(
            read_output(&pdf, bytes.len() - 1),
            Err(PdfOutputError::TooLarge)
        );
        assert!(matches!(
            read_output(&root, 1024),
            Err(PdfOutputError::Invalid(_))
        ));
        assert!(matches!(
            read_output(&root.join("missing.pdf"), 1024),
            Err(PdfOutputError::Invalid(_))
        ));
        #[cfg(unix)]
        {
            let link = root.join("link.pdf");
            std::os::unix::fs::symlink(&pdf, &link).unwrap();
            assert_eq!(
                read_output(&link, 1024),
                Err(PdfOutputError::Invalid(
                    "the converter output is not a regular file".into()
                ))
            );
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Ported from `office-kit/src/output.ts:47-54`: header plus `%%EOF` inside the last 1024 bytes,
    /// so a DOCX zip can never be handed out as a PDF preview.
    #[test]
    fn pdf_output_needs_the_ported_header_and_eof() {
        assert!(complete_pdf(b"%PDF-1.7\npreview\n%%EOF\n"));
        assert!(complete_pdf(b"%PDF-2.0\n%%EOF"));
        assert!(complete_pdf(b"%PDF-1.7\npreview\n%%EOF\n \r\n"));
        assert!(!complete_pdf(b"PK\x03\x04docx bytes"));
        assert!(!complete_pdf(b""));
        assert!(!complete_pdf(b"%PDF-1.7\npreview\n"));
        assert!(!complete_pdf(b"%PDF-1\n%%EOF"));
        let mut distant = b"%PDF-1.7\n".to_vec();
        distant.extend(std::iter::repeat(b'x').take(2048));
        distant.extend_from_slice(b"%%EOF");
        distant.extend(std::iter::repeat(b'x').take(2048));
        assert!(
            !complete_pdf(&distant),
            "assertion a %%EOF outside the ported 1024-byte tail window is refused"
        );
    }

    /// Ported from `office-kit/src/queue.ts:265-267`: the key binds the converter generation, the
    /// input extension, the operation and the exact bytes, so a different format or content can
    /// never reuse another document's PDF.
    #[test]
    fn pdf_cache_key_is_the_ported_generation_extension_operation_and_content_digest() {
        use sha2::{Digest, Sha256};
        let bytes = b"docx archive bytes";
        let mut hasher = Sha256::new();
        hasher.update(b"docx");
        hasher.update([0]);
        hasher.update(b"{\"kind\":\"pdf\"}");
        hasher.update([0]);
        hasher.update(bytes);
        let expected = format!("{}:{:x}", PDF_CACHE_GENERATION, hasher.finalize());
        assert_eq!(pdf_cache_key(OfficePreviewFormat::Docx, bytes), expected);
        assert!(expected.starts_with("loom-office-pdf/1:"), "{expected}");
        assert_ne!(pdf_cache_key(OfficePreviewFormat::Pptx, bytes), expected);
        assert_ne!(
            pdf_cache_key(OfficePreviewFormat::Docx, b"other bytes"),
            expected
        );
    }

    /// Ported from `office-kit/src/queue.ts:305-316`: failures are never inserted here, an entry
    /// above the byte bound is skipped, and both the entry and byte bounds evict oldest first.
    #[test]
    fn bounded_pdf_cache_is_lru_and_never_retains_an_oversized_pdf() {
        let mut cache = PdfCache::new(2, 6);
        cache.put("a".into(), &[1, 2, 3]);
        cache.put("b".into(), &[4, 5, 6]);
        assert_eq!(
            cache.get("a"),
            Some(vec![1, 2, 3]),
            "assertion a hit returns its own copy"
        );
        cache.put("c".into(), &[7, 8, 9]);
        assert_eq!(
            cache.get("b"),
            None,
            "assertion the entry bound evicts the least recently used"
        );
        assert_eq!(cache.get("c"), Some(vec![7, 8, 9]));
        cache.put("oversized".into(), &[0; 7]);
        assert_eq!(
            cache.get("oversized"),
            None,
            "assertion an entry above the byte bound is never retained"
        );

        let mut byte_bound = PdfCache::new(4, 6);
        byte_bound.put("a".into(), &[0; 3]);
        byte_bound.put("b".into(), &[0; 3]);
        byte_bound.put("c".into(), &[0; 3]);
        assert_eq!(
            byte_bound.get("a"),
            None,
            "assertion the byte bound also evicts oldest first"
        );
        assert_eq!(byte_bound.bytes, 6);
    }

    /// Missing-dependency naming is a pure mapping; a DOCX preview needs no pdftoppm at all.
    #[test]
    fn missing_conversion_tool_names_each_incomplete_setup() {
        assert_eq!(
            missing_conversion_tool(OfficePreviewFormat::Docx, true, false),
            None
        );
        assert_eq!(
            missing_conversion_tool(OfficePreviewFormat::Docx, false, true),
            Some("soffice")
        );
        assert_eq!(
            missing_conversion_tool(OfficePreviewFormat::Pptx, true, true),
            None
        );
        assert_eq!(
            missing_conversion_tool(OfficePreviewFormat::Pptx, false, true),
            Some("soffice")
        );
        assert_eq!(
            missing_conversion_tool(OfficePreviewFormat::Pptx, true, false),
            Some("pdftoppm")
        );
        assert_eq!(
            missing_conversion_tool(OfficePreviewFormat::Pptx, false, false),
            Some("soffice,pdftoppm")
        );
    }

    /// An unreadable archive is refused before any converter lookup or process: this is the same
    /// result on a machine that happens to have LibreOffice installed, and the source zip can
    /// never be returned as PDF bytes.
    #[test]
    fn an_unreadable_archive_fails_before_a_converter_could_start() {
        assert_eq!(
            super::render_docx_pdf(b"not a zip at all"),
            OfficePdfPreview::Failed("office zip cannot be parsed".into())
        );
    }

    #[test]
    fn extract_slide_title_merges_cjk_runs_decodes_entities_and_handles_empty_slides() {
        let slide = r#"<p:sld><p:cSld><p:spTree><p:sp><p:txBody>
            <a:p><a:r><a:t>   </a:t></a:r></a:p>
            <a:p><a:r><a:t>&#x6838;&#x5FC3;</a:t></a:r><a:r><a:t>架构&amp;路线</a:t></a:r></a:p>
            <a:p><a:r><a:t>副标题</a:t></a:r></a:p>
        </p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
            .as_bytes();
        assert_eq!(
            super::extract_slide_title(slide).as_deref(),
            Some("核心架构&路线")
        );
        assert_eq!(
            super::extract_slide_title(b"<p:sld><p:cSld/></p:sld>"),
            None
        );
    }
}
