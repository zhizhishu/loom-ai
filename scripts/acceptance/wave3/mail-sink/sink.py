"""Disposable Colab-only inbox. SMTP is aiosmtpd; HTTP is stdlib. Never relays."""
import argparse
import asyncio
from collections import deque
from contextlib import contextmanager
from email import policy
from email.parser import BytesParser
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import signal
import ssl
import threading
import time
from uuid import uuid4

from aiosmtpd.controller import Controller

LIMIT = 262144


class Inbox:
    def __init__(self):
        self.lock = threading.Lock()
        self.items = deque(maxlen=100)
        self.delayed = threading.Condition(self.lock)
        self.slow_started = 0
        self.slow_pending = 0

    @contextmanager
    def slow_request(self):
        with self.delayed:
            self.slow_started += 1
            self.slow_pending += 1
        try:
            yield
        finally:
            with self.delayed:
                self.slow_pending -= 1
                self.delayed.notify_all()

    def drain_slow(self, timeout):
        with self.delayed:
            return self.delayed.wait_for(lambda: self.slow_pending == 0, timeout)

    def add(self, transport, sender, recipients, subject, text):
        item = dict(id=str(uuid4()), transport=transport, sender=sender,
                    to=recipients, subject=subject, text=text)
        with self.lock:
            self.items.append(item)
        return item["id"]

    def snapshot(self):
        with self.lock:
            return list(self.items)

    def clear(self):
        with self.lock:
            self.items.clear()


class SmtpHandler:
    def __init__(self, inbox):
        self.inbox = inbox

    async def handle_DATA(self, server, session, envelope):
        message = BytesParser(policy=policy.default).parsebytes(envelope.original_content)
        subject = str(message.get("Subject", ""))
        if subject.startswith("reject:"):
            return "550 disposable acceptance rejection"
        body = message.get_body(preferencelist=("plain",))
        text = body.get_content() if body else ""
        # Success after the mailer's deadline: removing its timeout must fail acceptance.
        if subject.startswith("slow:"):
            with self.inbox.slow_request():
                await asyncio.sleep(11)
                self.inbox.add("SMTP", envelope.mail_from, envelope.rcpt_tos, subject, text)
                return "250 accepted"
        self.inbox.add("SMTP", envelope.mail_from, envelope.rcpt_tos, subject, text)
        return "250 accepted"


def http_handler(inbox):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass  # No recipients, tokens, Authorization headers or request URLs in logs.

        def reply(self, status, body, content_type="application/json"):
            data = body.encode()
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_GET(self):
            if self.path == "/messages":
                return self.reply(200, json.dumps(inbox.snapshot()))
            if self.path != "/":
                return self.reply(404, "{}")
            cards = "".join(
                "<article><h2>" + escape(item["transport"] + ": " + item["subject"])
                + "</h2><p>From: " + escape(item["sender"]) + "</p><p>To: "
                + escape(", ".join(item["to"])) + "</p><pre>" + escape(item["text"])
                + "</pre></article>" for item in inbox.snapshot())
            self.reply(200, "<!doctype html><meta charset=utf-8><title>LOOM test inbox</title>"
                       "<h1>LOOM disposable inbox — SMTP + HTTP</h1>" + cards,
                       "text/html; charset=utf-8")

        def do_POST(self):
            if self.path not in ("/emails", "/reject", "/redirect", "/bad-id", "/slow"):
                return self.reply(404, "{}")
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= LIMIT:
                    return self.reply(413, "{}")
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict) or not all(isinstance(data.get(k), str) for k in ("from", "subject", "text")):
                    return self.reply(400, "{}")
                if not isinstance(data.get("to"), list) or not data["to"] or not all(isinstance(v, str) for v in data["to"]):
                    return self.reply(400, "{}")
            except (ValueError, UnicodeError):
                return self.reply(400, "{}")
            # This fixture accepts dummy credentials only. It never forwards anything.
            if self.headers.get("Authorization") != "Bearer disposable-test-key":
                return self.reply(401, "{}")
            if self.path == "/reject":
                return self.reply(503, '{"error":"disposable rejection"}')
            if self.path == "/redirect":
                self.send_response(307)
                self.send_header("Location", "/emails")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if self.path == "/bad-id":
                return self.reply(200, '{"id":""}')
            if self.path == "/slow":
                with inbox.slow_request():
                    time.sleep(11)
                    identifier = inbox.add("HTTP", data["from"], data["to"], data["subject"], data["text"])
                    return self.reply(200, json.dumps({"id": identifier}))
            identifier = inbox.add("HTTP", data["from"], data["to"], data["subject"], data["text"])
            self.reply(200, json.dumps({"id": identifier}))
    return Handler


class MailSink:
    def __init__(self, cert, key, smtp_port=1587, ssl_port=1465, http_port=8025):
        self.inbox = Inbox()
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        self.controllers = [
            Controller(SmtpHandler(self.inbox), hostname="127.0.0.1", port=smtp_port,
                       tls_context=context, require_starttls=True, data_size_limit=LIMIT),
            Controller(SmtpHandler(self.inbox), hostname="127.0.0.1", port=ssl_port,
                       ssl_context=context, data_size_limit=LIMIT),
        ]
        self.http = ThreadingHTTPServer(("127.0.0.1", http_port), http_handler(self.inbox))
        self.http.daemon_threads = True
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.started = []

    def __enter__(self):
        try:
            for controller in self.controllers:
                controller.start()
                self.started.append(controller)
            self.thread.start()
            return self
        except Exception:
            for controller in reversed(self.started):
                controller.stop()
            self.http.server_close()
            raise

    def __exit__(self, *_):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()
        for controller in reversed(self.started):
            controller.stop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cert", required=True)
    parser.add_argument("--key", required=True)
    args = parser.parse_args()
    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())
    with MailSink(args.cert, args.key):
        print("Disposable inbox: http://127.0.0.1:8025/ (loopback only)", flush=True)
        stop.wait()
