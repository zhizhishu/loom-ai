"""Colab only: live sink checks and actual Rust transport tests; no mock mailer."""
from email.message import EmailMessage
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import secrets
import signal
import smtplib
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener, urlopen

from sink import MailSink


class Acceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Runner provides a disposable CA-signed localhost certificate and public CA.
        cls.cert = os.environ["MAIL_SINK_CERT"]
        cls.key = os.environ["MAIL_SINK_KEY"]
        cls.ca = os.environ["MAIL_SINK_CA"]
        cls.binary = str(Path(os.environ["LOOM_MAIL_TEST_BINARY"]).resolve(strict=True))
        cls.sink = MailSink(cls.cert, cls.key).__enter__()

    @classmethod
    def tearDownClass(cls):
        cls.sink.__exit__()

    def setUp(self):
        self.sink.inbox.clear()

    def post(self, payload):
        request = Request("http://127.0.0.1:8025/emails", data=json.dumps(payload).encode(),
                          headers={"Content-Type": "application/json", "Authorization": "Bearer disposable-test-key"})
        return urlopen(request, timeout=5)

    def test_sink_smtp_and_http_same_escaped_page(self):
        context = ssl.create_default_context(cafile=self.ca)
        for security, port in (("starttls", 1587), ("ssl", 1465)):
            mail = EmailMessage()
            mail["From"] = "sender@example.test"
            mail["To"] = "recipient@example.test"
            mail["Subject"] = security
            mail.set_content("<script>not executable</script>")
            if security == "ssl":
                client = smtplib.SMTP_SSL("localhost", port, context=context, timeout=5)
            else:
                client = smtplib.SMTP("localhost", port, timeout=5)
                client.starttls(context=context)
            with client:
                self.assertEqual(client.send_message(mail), {})
        with self.post({"from": "sender@example.test", "to": ["recipient@example.test"],
                        "subject": "http", "text": "<script>not executable</script>"}) as response:
            self.assertTrue(json.load(response)["id"])
        with urlopen("http://127.0.0.1:8025/", timeout=5) as response:
            page = response.read().decode()
        self.assertIn("SMTP: starttls", page)
        self.assertIn("SMTP: ssl", page)
        self.assertIn("HTTP: http", page)
        self.assertIn("&lt;script&gt;", page)
        self.assertNotIn("<script>", page)
        self.assertEqual(len(self.sink.inbox.snapshot()), 3)

    def test_sink_rejects_invalid_http_and_plain_smtp(self):
        with self.assertRaises(HTTPError) as error:
            self.post({"from": "sender@example.test"})
        self.assertEqual(error.exception.code, 400)
        with smtplib.SMTP("localhost", 1587, timeout=5) as client:
            client.ehlo()
            self.assertEqual(client.mail("sender@example.test")[0], 530)
        self.assertEqual(self.sink.inbox.snapshot(), [])

    def run_transport(self, *, mode="auto", security="starttls", path="/emails",
                      subject="transport acceptance", to="recipient@example.test",
                      expected="sent", smtp=True, http=True, overrides=None, ca=None):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("LOOM_MAIL_", "LOOM_SMTP_")) and k != "SSL_CERT_FILE"}
        env.update(LOOM_MAIL_FROM="LOOM <sender@example.test>", LOOM_MAIL_TRANSPORT=mode,
                   LOOM_MAIL_TEST_SUBJECT=subject, LOOM_MAIL_TEST_TO=to,
                   LOOM_MAIL_TEST_EXPECT=expected, SSL_CERT_FILE=ca or self.ca)
        if smtp:
            env.update(LOOM_SMTP_HOST="localhost", LOOM_SMTP_PORT="1465" if security == "ssl" else "1587",
                       LOOM_SMTP_SECURITY=security)
        if http:
            env.update(LOOM_MAIL_API_URL="http://127.0.0.1:8025" + path,
                       LOOM_MAIL_API_KEY="disposable-test-key")
        env.update(overrides or {})
        # No cargo here: external runner builds once, then supplies its test executable.
        slow = subject.startswith("slow:") or path == "/slow"
        started = self.sink.inbox.slow_started
        try:
            result = subprocess.run([self.binary, "--exact", "mail::tests::acceptance_transport",
                                     "--ignored", "--nocapture"], env=env, capture_output=True,
                                    text=True, timeout=40)
        finally:
            # HTTP can accept after disconnect; SMTP may accept or cancel its coroutine.
            # Drain before inspecting/clearing the inbox, including on subprocess failure.
            self.assertTrue(self.sink.inbox.drain_slow(20), "delayed fixture did not finish")
        if slow:
            self.assertEqual(self.sink.inbox.slow_started - started, 1, "delayed fixture was not exercised")
        self.assertEqual(result.returncode, 0, "Rust transport process failed; output withheld")
        self.assertTrue("1 passed" in result.stdout, "expected Rust test did not run")

    def test_rust_starttls_ssl_http(self):
        for mode, security, transport in (("smtp", "starttls", "SMTP"), ("smtp", "ssl", "SMTP"), ("http", "starttls", "HTTP")):
            with self.subTest(mode=mode, security=security):
                self.sink.inbox.clear()
                self.run_transport(mode=mode, security=security)
                self.assertEqual([m["transport"] for m in self.sink.inbox.snapshot()], [transport])

    def test_rust_auto_prefers_smtp_and_falls_back(self):
        self.run_transport()
        self.assertEqual([m["transport"] for m in self.sink.inbox.snapshot()], ["SMTP"])
        self.sink.inbox.clear()
        self.run_transport(subject="reject: fallback")
        self.assertEqual([m["transport"] for m in self.sink.inbox.snapshot()], ["HTTP"])
        self.sink.inbox.clear()
        self.run_transport(subject="slow: timeout fallback")
        transports = [m["transport"] for m in self.sink.inbox.snapshot()]
        self.assertEqual(transports.count("HTTP"), 1)  # Timeout must trigger fallback.
        self.assertIn(transports.count("SMTP"), (0, 1))  # Late acceptance or DATA cancellation.
        self.assertEqual(len(transports), 1 + transports.count("SMTP"))
        self.sink.inbox.clear()
        self.run_transport(smtp=False)
        self.assertEqual([m["transport"] for m in self.sink.inbox.snapshot()], ["HTTP"])

    def test_rust_explicit_modes_do_not_fallback(self):
        self.run_transport(mode="smtp", subject="reject: no fallback", expected="failed")
        self.assertEqual(self.sink.inbox.snapshot(), [])
        self.run_transport(mode="smtp", subject="slow: no fallback", expected="failed")
        self.assertIn([m["transport"] for m in self.sink.inbox.snapshot()], ([], ["SMTP"]))
        self.sink.inbox.clear()  # The delayed handler has already finished/cancelled.
        self.run_transport(mode="http", path="/reject", expected="failed")
        self.assertEqual(self.sink.inbox.snapshot(), [])

    def test_rust_redirect_timeout_and_bad_response(self):
        for path in ("/redirect", "/bad-id", "/slow"):
            with self.subTest(path=path):
                self.run_transport(mode="http", path=path, expected="failed")
                expected = ["HTTP"] if path == "/slow" else []
                self.assertEqual([m["transport"] for m in self.sink.inbox.snapshot()], expected)
                self.sink.inbox.clear()  # /slow accepts even though its client timed out.

    def test_rust_header_injection_and_missing_config(self):
        for header in ("subject", "to"):
            for suffix in ("\rBcc: injected@example.test", "\nBcc: injected@example.test"):
                with self.subTest(header=header, suffix=repr(suffix)):
                    self.run_transport(**{header: "injected" + suffix}, expected="failed")
        self.run_transport(overrides={"LOOM_MAIL_FROM": "sender@example.test\nBcc: injected@example.test"}, expected="unavailable")
        self.run_transport(smtp=False, http=False, expected="unavailable")
        self.assertEqual(self.sink.inbox.snapshot(), [])

    def test_rust_tls_hostname_verification(self):
        # Certificate SAN is localhost only, so an IP connection must fail closed.
        for security in ("starttls", "ssl"):
            self.run_transport(mode="smtp", security=security,
                               overrides={"LOOM_SMTP_HOST": "127.0.0.1"}, expected="failed")
        self.assertEqual(self.sink.inbox.snapshot(), [])


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


class HostAcceptance(unittest.TestCase):
    """Real Host + mail/auth HTTP lifecycle; not browser or Server OAuth acceptance."""

    @classmethod
    def setUpClass(cls):
        os.umask(0o077)
        cls.run_dir = Path(os.environ["MAIL_ACCEPTANCE_RUN_DIR"]).resolve(strict=True)
        expected = Path(__file__).resolve().parent / ".runtime"
        if cls.run_dir.parent != expected.resolve(strict=True) or not cls.run_dir.name.startswith("run-"):
            raise RuntimeError("Host fixtures require a runner-created .runtime/run-* directory")
        cls.binary = str(Path(os.environ["LOOM_MAIL_HOST_BINARY"]).resolve(strict=True))
        cls.sink = MailSink(os.environ["MAIL_SINK_CERT"], os.environ["MAIL_SINK_KEY"]).__enter__()
        cls.addClassCleanup(cls.sink.__exit__, None, None, None)

    def close_host(self):
        if self.host.poll() is None:
            try:
                self.host.stdin.close()
                self.host.wait(timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                self.host.terminate()
                try:
                    self.host.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.host.kill()
                    self.host.wait(timeout=5)
        self.host.stdout.close()
        self.reader.join(timeout=2)
        self.assertEqual(self.host.returncode, 0, "Host did not shut down cleanly")

    def frame(self, predicate, timeout=30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                item = self.frames.get(timeout=max(0.01, deadline - time.monotonic()))
            except queue.Empty:
                break
            if item is None or (item.get("kind") == "core_startup" and item.get("status") in ("failed", "blocked")):
                self.fail("Host stopped or refused fixture startup; details withheld")
            if predicate(item):
                return item
        self.fail("Host fixture readiness/response deadline exceeded")

    def host_request(self, method, params):
        self.next_id += 1
        identifier = self.next_id
        self.host.stdin.write(json.dumps({"id": identifier, "method": method, "params": params}) + "\n")
        self.host.stdin.flush()
        reply = self.frame(lambda item: item.get("id") == identifier)
        self.assertTrue(not reply.get("error"), "Host pipe request refused; details withheld")
        return reply["result"]

    def start_host(self, mode):
        root = Path(tempfile.mkdtemp(prefix=mode + "-", dir=self.run_dir))
        for name in ("core", "skills", "home", "tmp", "ui"):
            (root / name).mkdir(mode=0o700)
        (root / "mcp.json").write_text('{"mcpServers":{},"_rovai":{"schemaVersion":2,"servers":{},"assignments":[]}}')
        (root / "ui" / "index.html").write_text("<!doctype html><title>LOOM API-only acceptance fixture</title>")
        invite = secrets.token_hex(32)
        now = int(time.time() * 1000)
        # Only NEW fixture policy + unrestricted invite. Rust creates every account/hash.
        document = {
            "version": 1, "allowMemberLogin": True, "users": [], "credentials": [],
            "invites": [{"id": "i-0000000000000001",
                         "digest": list(hashlib.sha256(b"loom-web-identity-invite-v1\0" + invite.encode()).digest()),
                         "note": "Disposable mail acceptance", "createdBy": "acceptance-fixture",
                         "createdAt": now, "expiresAt": now + 3600000}],
            "nextSequence": 1,
        }
        with (root / "core" / "web-identities.json").open("x") as file:
            json.dump(document, file)
        env = {"HOME": str(root / "home"), "TMPDIR": str(root / "tmp"), "PATH": "/usr/bin:/bin",
               "LOOM_DEPLOYMENT_MODE": "personal", "SSL_CERT_FILE": os.environ["MAIL_SINK_CA"],
               "LOOM_MAIL_FROM": "sender@example.test", "LOOM_MAIL_TRANSPORT": mode}
        if mode == "smtp":
            env.update(LOOM_SMTP_HOST="localhost", LOOM_SMTP_PORT="1587", LOOM_SMTP_SECURITY="starttls")
        else:
            env.update(LOOM_MAIL_API_URL="http://127.0.0.1:8025/emails", LOOM_MAIL_API_KEY="disposable-test-key")
        # Leading --data-dir selects the existing Desktop pipe adapter, NOT `run`.
        self.host = subprocess.Popen([
            self.binary, "--data-dir", str(root / "core"), "--skill-library-root", str(root / "skills"),
            "--runtime-camp-files-root", str(root / "runtime-files"), "--mcp-config-path", str(root / "mcp.json"),
        ], cwd=root, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True)
        self.frames = queue.Queue(maxsize=64)
        self.next_id = 0

        def read_frames():
            try:
                while True:
                    line = self.host.stdout.readline(4 * 1024 * 1024 + 1)
                    if not line or len(line) > 4 * 1024 * 1024:
                        break
                    item = json.loads(line)
                    if item.get("kind") == "core_startup" or "id" in item:
                        self.frames.put_nowait(item)
            except (OSError, ValueError, queue.Full):
                pass
            finally:
                try:
                    self.frames.put_nowait(None)
                except queue.Full:
                    pass

        self.reader = threading.Thread(target=read_frames, daemon=True)
        self.reader.start()
        self.addCleanup(self.close_host)
        self.frame(lambda item: item.get("kind") == "core_startup" and item.get("status") == "ready", timeout=90)
        # A bind race is a hard startup failure, never attachment to an existing Host.
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
        self.origin = "http://127.0.0.1:" + str(port)
        status = self.host_request("host.web.start", {
            "listen": "127.0.0.1:" + str(port), "publicOrigin": self.origin,
            "uiDirectory": str(root / "ui"),
        })
        self.assertTrue(status.get("enabled") is True and status.get("origin") == self.origin,
                        "Host Web listener did not confirm fixture origin")
        self.opener = build_opener(ProxyHandler({}), NoRedirect())
        deadline = time.monotonic() + 15
        while True:
            try:
                policy = self.api("auth/status", 200)
                break
            except (OSError, TimeoutError):
                if time.monotonic() >= deadline:
                    self.fail("Host HTTP readiness deadline exceeded")
                time.sleep(0.1)
        self.assertTrue(policy.get("deployment") == "personal" and policy.get("mailEnabled") is True
                        and policy.get("allowMemberLogin") is True and policy.get("ownerGithubBound") is False,
                        "unexpected fixture authentication policy")
        return invite

    def api(self, route, expected, body=None, bearer=None, timeout=10):
        headers = {"Origin": self.origin}
        if bearer:
            headers["Authorization"] = "Bearer " + bearer
        if body is not None:
            headers["Content-Type"] = "application/json"
        request = Request(self.origin + "/api/v1/" + route, headers=headers,
                          data=None if body is None else json.dumps(body).encode())
        try:
            response = self.opener.open(request, timeout=timeout)
        except HTTPError as error:
            response = error
        with response:
            self.assertEqual(response.code, expected, "unexpected HTTP status (body withheld)")
            return json.loads(response.read(1024 * 1024))

    def mail_token(self, address, purpose, transport):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            with self.opener.open("http://127.0.0.1:8025/messages", timeout=5) as response:
                messages = json.load(response)
            matches = [item for item in messages if item.get("to") == [address]
                       and ("/#" + purpose + "=") in item.get("text", "")]
            if matches:
                self.assertEqual(len(matches), 1, "expected exactly one matching authentication email")
                item = matches[0]
                self.assertTrue(item.get("transport") == transport, "wrong mail transport")
                links = re.findall(r"https?://[^\s]+", item["text"])
                self.assertEqual(len(links), 1, "expected one authentication link")
                link = urlsplit(links[0])
                self.assertTrue(link.scheme + "://" + link.netloc == self.origin and link.path == "/"
                                and not link.query and re.fullmatch(purpose + r"=[0-9a-f]{64}", link.fragment) is not None,
                                "authentication link destination/shape mismatch")
                return link.fragment.split("=", 1)[1]
            if self.host.poll() is not None:
                self.fail("Host stopped before authentication mail arrived")
            time.sleep(0.1)
        self.fail("authentication mail deadline exceeded; accepted/unconfirmed is not delivery")

    def redeem(self, ticket):
        # First member login on an unoptimized debug loom-host boots the cold tenant-core (~12-15s).
        reply = self.api("login-ticket", 200, {"protocolVersion": 5, "ticket": ticket}, timeout=60)
        self.assertTrue(isinstance(reply.get("token"), str) and len(reply["token"]) == 64,
                        "missing real session token")
        return reply["token"]

    def login(self, address, password):
        return self.redeem(self.api("auth/login", 200, {"identifier": address, "password": password})["ticket"])

    def lifecycle(self, mode):
        invite = self.start_host(mode)
        address = mode + "-" + secrets.token_hex(4) + "@example.test"
        old = secrets.token_hex(24)
        new = secrets.token_hex(24)
        registered = self.api("auth/invite/redeem", 200, {
            "token": invite, "displayName": "Disposable mail member", "identifier": address, "password": old,
        })
        first = self.redeem(registered["ticket"])
        me = self.api("auth/me", 200, bearer=first)
        self.assertTrue(me["emailVerification"]["verified"] is False, "fixture email must start unverified")
        transport = "SMTP" if mode == "smtp" else "HTTP"
        verify = self.mail_token(address, "verify-token", transport)
        self.assertTrue(self.api("auth/email/verify", 200, {"token": verify}).get("status") == "verified",
                        "email verification was not confirmed")
        self.assertTrue(self.api("auth/me", 200, bearer=first)["emailVerification"]["verified"] is True,
                        "verified state was not persisted")
        second = self.login(address, old)
        self.assertTrue(first != second, "two distinct old sessions are required")
        for token in (first, second):
            self.api("auth/me", 200, bearer=token)
        pending = self.api("auth/password/request", 200, {"email": address})
        self.assertTrue(pending == {"status": "accepted", "delivery": "unconfirmed"}, "unexpected request outcome")
        reset = self.mail_token(address, "reset-token", transport)
        self.assertTrue(self.api("auth/password/reset", 200, {"token": reset, "password": new}).get("status") == "reset",
                        "password reset was not confirmed")
        for token in (first, second):
            denied = self.api("auth/me", 401, bearer=token)
            self.assertTrue(denied.get("error", {}).get("code") == "session_required", "old session was not revoked")
        denied = self.api("auth/login", 401, {"identifier": address, "password": old})
        self.assertTrue(denied.get("error", {}).get("code") == "identity_invalid_credentials", "old password was not rejected")
        current = self.login(address, new)
        self.assertTrue(self.api("auth/me", 200, bearer=current)["user"]["id"] == registered["user"]["id"],
                        "new password logged into the wrong identity")
        replay = self.api("auth/password/reset", 400, {"token": reset, "password": secrets.token_hex(24)})
        self.assertTrue(replay.get("error", {}).get("code") == "identity_link_invalid", "reset proof replay was not rejected")
        self.api("auth/me", 200, bearer=current)

    def test_smtp_auth_lifecycle(self):
        self.lifecycle("smtp")

    def test_http_auth_lifecycle(self):
        self.lifecycle("http")


class PrivateResult(unittest.TextTestResult):
    def _exc_info_to_string(self, err, test):
        # unittest normally renders assertion operands/HTTP errors, which may contain secrets.
        return "Fixture check failed (" + err[0].__name__ + "); exception values and traceback withheld.\n"


if __name__ == "__main__":
    os.umask(0o077)
    if not sys.platform.startswith("linux"):
        raise SystemExit("Colab/Linux required")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    unittest.main(verbosity=2, testRunner=unittest.TextTestRunner(verbosity=2, resultclass=PrivateResult))
