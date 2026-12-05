//! Minimal loopback HTTP probe for Wave3 U20 streaming redaction acceptance.
//! Exercises the real product `CredentialRedactor` + `StreamSecretMasker` across
//! forced chunk boundaries (plain + standard Base64) and final flush.

use base64::{Engine, engine::general_purpose::STANDARD};
use loom_core::{
    runtime_custom_api::CredentialRedactor, runtime_failure::StreamSecretMasker,
};
use serde_json::{Value, json};
use std::{
    env,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
};

fn split_chunks(text: &str, max_piece: usize) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut count = 0usize;
    for ch in text.chars() {
        current.push(ch);
        count += 1;
        if count >= max_piece {
            chunks.push(std::mem::take(&mut current));
            count = 0;
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn handle_probe(body: &[u8]) -> Result<Value, String> {
    let parsed: Value = serde_json::from_slice(body).map_err(|e| format!("invalid json: {e}"))?;
    let canaries = parsed
        .get("canaries")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing canaries array".to_string())?;
    let mut values = Vec::new();
    let mut payload = String::from("probe-start ");
    for item in canaries {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("canary");
        let val = item
            .get("value")
            .and_then(Value::as_str)
            .ok_or_else(|| "canary missing string value".to_string())?;
        values.push(val.to_string());
        let b64 = STANDARD.encode(val.as_bytes());
        payload.push_str(&format!("[{name}:raw={val}|b64={b64}] "));
    }
    payload.push_str("probe-end");

    // Chunk size 5 guarantees every >=8 char canary (and its base64) straddles multiple chunks.
    let input_chunks = split_chunks(&payload, 5);
    let redactor = CredentialRedactor::from_values(values);
    let mut masker = StreamSecretMasker::new(redactor);
    let mut output_chunks = Vec::with_capacity(input_chunks.len() + 1);
    for chunk in &input_chunks {
        output_chunks.push(masker.push(chunk));
    }
    output_chunks.push(masker.finish());

    Ok(json!({
        "inputChunks": input_chunks,
        "outputChunks": output_chunks,
        "flushed": true
    }))
}

fn handle_client(mut stream: TcpStream) {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        match stream.read(&mut tmp) {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
                if buf.len() > 256 * 1024 {
                    return;
                }
            }
        }
    };
    let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let content_len = headers
        .lines()
        .find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.eq_ignore_ascii_case("content-length")
                .then(|| v.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while buf.len() - header_end < content_len {
        match stream.read(&mut tmp) {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
        }
    }
    let body = &buf[header_end..buf.len().min(header_end + content_len)];
    let first_line = headers.lines().next().unwrap_or("");
    let (status, payload) = if first_line.starts_with("POST ") {
        match handle_probe(body) {
            Ok(v) => ("200 OK", v.to_string()),
            Err(msg) => ("400 Bad Request", json!({ "error": msg }).to_string()),
        }
    } else if first_line.starts_with("GET /health") {
        ("200 OK", json!({ "ok": true }).to_string())
    } else {
        ("404 Not Found", json!({ "error": "not_found" }).to_string())
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn main() {
    let mut port: u16 = 0;
    let args: Vec<String> = env::args().collect();
    let mut i = 1;
    while i < args.len() {
        if args[i] == "--port" && i + 1 < args.len() {
            port = args[i + 1].parse().unwrap_or(0);
            i += 2;
        } else {
            i += 1;
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", port)).expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    println!("READY http://127.0.0.1:{}/probe", addr.port());
    let _ = std::io::stdout().flush();
    for stream in listener.incoming().flatten() {
        handle_client(stream);
    }
}
