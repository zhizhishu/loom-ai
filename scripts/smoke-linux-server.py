#!/usr/bin/env python3
"""Exercise an unchanged native Server package on a clean Linux account.

Release qualification remains the default. A debug candidate requires explicit
--expected-profile debug and is never reported as a release qualification.

A current Server keeps no administrator Token login, so its single Owner is
claimed through a loopback GitHub S256 PKCE fixture while the retained Token is
asserted to answer 404. Uses only the Python standard library. Never installs or
calls an Agent Runtime. Pass the directory selected by install-server.sh, and
the expected source SHA.
"""
import argparse
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import platform
import queue
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

# Program spellings of one Server package generation. The brand rename changed
# the entry program (``rovai-server`` -> ``loom-server``) and the sidecars it
# ships, but not the data root, the ``--data-dir``/``token`` interface, the
# environment or the HTTP protocol this gate exercises. The generation is read
# from the package that was actually handed over, so a current package is driven
# as ``loom-server`` and a pre-rename baseline archive is still accepted by its
# own complete set of names. Nothing here accepts a partial or mixed tree.
SERVER_GENERATIONS = {
    'loom': {
        'server': 'loom-server',
        'host': 'loom-host',
        'core': 'loom-core',
        'cli': 'loom',
        'database': 'rovai.sqlite',
    },
    'rovai': {
        'server': 'rovai-server',
        'host': 'rovai-host',
        'core': 'rovai-core',
        'cli': 'rovai',
        'database': 'rovai.sqlite',
    },
}
CURRENT_SERVER_GENERATION = 'loom'


def detect_server_layout(package):
    """Recognize one native generation, never execute a legacy alias to identify it."""
    roles = ('server', 'host', 'cli')  # build-server packages these three, not core
    present = {}
    for name, layout in SERVER_GENERATIONS.items():
        present[name] = set()
        for role in (*roles, 'core'):
            path = package / layout[role]
            if path.is_symlink():
                raise AssertionError(f'linked program: {path.name}')
            if path.exists():
                if not path.is_file() or not os.access(path, os.X_OK):
                    raise AssertionError(f'not a regular executable: {path.name}')
                present[name].add(role)
    generation = 'loom' if present['loom'] else 'rovai'
    layout = SERVER_GENERATIONS[generation]
    if not set(roles) <= present[generation]:
        raise AssertionError(f'incomplete {generation} program set')
    for role in present[generation]:
        with (package / layout[role]).open('rb') as binary:
            if binary.read(4) != b'\x7fELF':
                raise AssertionError(f'expected a native executable: {layout[role]}')
    if generation == 'loom' and present['rovai']:
        if present['rovai'] != set(roles):
            raise AssertionError('partial or mixed legacy program set')
        for role in roles:
            current = layout[role]
            legacy = SERVER_GENERATIONS['rovai'][role]
            # Exact Unix bytes emitted by scripts/lib/server-compat-programs.mjs.
            rewrite = 'cat' if role == 'cli' else f"sed 's/^{current} /{legacy} /'"
            wrapper = (f'#!/bin/sh\nself=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n'
                       'if [ "${1-}" = --version ]; then\n'
                       f'  output=$("$self/{current}" --version) || exit $?\n'
                       f'  printf \'%s\\n\' "$output" | {rewrite}\nelse\n'
                       f'  exec "$self/{current}" "$@"\nfi\n').encode('ascii')
            with (package / legacy).open('rb') as alias:
                if alias.read(len(wrapper) + 1) != wrapper:
                    raise AssertionError(f'unrecognized legacy executable: {legacy}')
    return generation, layout


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Keep a redirect exactly as it was sent instead of following Location."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class OwnerGithubFixture:
    """Loopback GitHub for the one Owner first bind of a current Server.

    A current Server keeps no administrator Token door, so its single pinned
    Owner identity can only be admitted by a genuine authorize -> code -> token
    (+ code_verifier) -> profile round trip. The token exchange really hashes the
    verifier and compares it with the challenge it issued, so a wrong or missing
    verifier can never mint a Server Session. Every value here is a fixture value
    and nothing leaves the loopback interface.
    """

    owner_id = 4242
    owner_login = 'fixture-owner'
    client_id = 'fixture-github-client'
    client_secret = 'fixture-github-secret'

    def __init__(self):
        self.pending = {}
        self.tokens = set()
        self.exchanges = 0
        self.profiles = 0
        self.lock = threading.Lock()
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # the gate owns its own stdout contract
                pass

            def do_GET(self):
                fixture.get(self)

            def do_POST(self):
                fixture.post(self)

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.origin = f'http://127.0.0.1:{self.server.server_address[1]}'
        self.thread = threading.Thread(target=self.server.serve_forever, name='github-fixture', daemon=True)
        self.thread.start()

    @staticmethod
    def reply(handler, status, body=b'', headers=None):
        handler.send_response(status)
        for name, value in (headers or {}).items():
            handler.send_header(name, value)
        handler.send_header('Content-Length', str(len(body)))
        handler.end_headers()
        if body:
            handler.wfile.write(body)

    @staticmethod
    def value(pairs, name):
        return pairs.get(name, [''])[0]

    def profile(self):
        return {'id': self.owner_id, 'login': self.owner_login, 'name': 'Fixture Owner',
                'email': 'owner@fixture.test', 'avatar_url': None}

    def get(self, handler):
        parsed = urllib.parse.urlsplit(handler.path)
        query = urllib.parse.parse_qs(parsed.query)
        if parsed.path == '/login/oauth/authorize':
            # A code is only issued for a real S256 challenge and a bound redirect.
            if (self.value(query, 'response_type') != 'code' or self.value(query, 'client_id') != self.client_id
                    or self.value(query, 'code_challenge_method') != 'S256'
                    or not re.fullmatch(r'[A-Za-z0-9_-]{43}', self.value(query, 'code_challenge'))):
                return self.reply(handler, 400)
            redirect, state = self.value(query, 'redirect_uri'), self.value(query, 'state')
            if not redirect or not state:
                return self.reply(handler, 400)
            code = secrets.token_hex(16)
            with self.lock:
                self.pending[code] = {'challenge': self.value(query, 'code_challenge'), 'redirect': redirect}
            location = f'{redirect}?code={code}&state={urllib.parse.quote(state)}'
            return self.reply(handler, 302, headers={'Location': location, 'Cache-Control': 'no-store'})
        if parsed.path != '/user':
            return self.reply(handler, 404)
        token = handler.headers.get('Authorization', '').replace('Bearer ', '', 1)
        with self.lock:
            known = token in self.tokens
            if known:
                self.profiles += 1
        if not known:
            return self.reply(handler, 401)
        return self.reply(handler, 200, json.dumps(self.profile()).encode(), {'Content-Type': 'application/json'})

    def post(self, handler):
        parsed = urllib.parse.urlsplit(handler.path)
        if parsed.path != '/login/oauth/access_token':
            return self.reply(handler, 404)
        length = int(handler.headers.get('Content-Length') or 0)
        form = urllib.parse.parse_qs(handler.rfile.read(length).decode())
        with self.lock:
            record = self.pending.get(self.value(form, 'code'))
        failure = None
        if self.value(form, 'grant_type') != 'authorization_code' or record is None:
            failure = (400, 'invalid_grant')
        elif self.value(form, 'client_id') != self.client_id or self.value(form, 'client_secret') != self.client_secret:
            failure = (401, 'invalid_client')
        elif self.value(form, 'redirect_uri') != record['redirect']:
            failure = (400, 'invalid_grant')
        # PKCE is enforced, not described: sha256(code_verifier) must equal the
        # very challenge this fixture issued for the code being exchanged.
        elif base64.urlsafe_b64encode(hashlib.sha256(self.value(form, 'code_verifier').encode()).digest()).rstrip(b'=').decode() != record['challenge']:
            failure = (400, 'invalid_grant')
        if failure:
            return self.reply(handler, failure[0], json.dumps({'error': failure[1]}).encode(), {'Content-Type': 'application/json'})
        token = secrets.token_hex(32)
        with self.lock:
            self.pending.pop(self.value(form, 'code'), None)
            self.tokens.add(token)
            self.exchanges += 1
        return self.reply(handler, 200, json.dumps({'access_token': token, 'token_type': 'bearer'}).encode(), {'Content-Type': 'application/json'})

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=10)


def unfollowed(url, body=None, headers=None):
    """One loopback request that never follows a redirect: (status, headers, bytes)."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    try:
        with opener.open(urllib.request.Request(url, data=body, headers=headers or {}), timeout=20) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        try:
            return error.code, error.headers, error.read()
        finally:
            error.close()


def administrator_token_login(origin, token):
    """The retired administrator Token door; a Server answers 404, never 200."""
    body = json.dumps({'protocolVersion': 5, 'administratorToken': token}).encode()
    return unfollowed(origin + '/api/v1/login', body, {'Content-Type': 'application/json', 'Origin': origin})


def owner_claim_code(data, process):
    """The one-time Owner claim code reaches this instance's own diagnostics log."""
    pattern = re.compile(r'loom-web: one-time Owner GitHub claim code: ([A-Za-z0-9_-]{16,128})')
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            match = pattern.search((data / 'logs' / 'server.log').read_text(errors='replace'))
        except FileNotFoundError:
            match = None
        if match:
            return match.group(1)
        assert process.poll() is None, 'Server exited before issuing the Owner claim code'
        time.sleep(0.1)
    raise TimeoutError('Owner claim code was never issued')


def owner_github_session(origin, data, process, provider):
    """Owner first bind: start -> authorize -> callback -> login-ticket -> Session.

    The bootstrap code admits only the very first bind of the pinned identity;
    every later Server start resumes the durable Session instead.
    """
    body = json.dumps({'intent': 'claimOwner', 'bootstrapCode': owner_claim_code(data, process)}).encode()
    status, headers, raw = unfollowed(origin + '/api/v1/auth/oauth/github/start', body,
                                     {'Content-Type': 'application/json', 'Origin': origin})
    assert status == 200, f'OAuth start answered {status}'
    redirect = json.loads(raw)['redirectUrl']
    parsed = urllib.parse.urlsplit(redirect)
    assert f'{parsed.scheme}://{parsed.netloc}' == provider.origin, parsed.netloc
    assert parsed.path == '/login/oauth/authorize', parsed.path
    query = urllib.parse.parse_qs(parsed.query)
    assert query.get('response_type') == ['code']
    assert query.get('client_id') == [provider.client_id]
    assert query.get('code_challenge_method') == ['S256']
    assert re.fullmatch(r'[A-Za-z0-9_-]{43}', query['code_challenge'][0]), 'the challenge is one S256 digest'
    cookie = headers['Set-Cookie'].split(';', 1)[0]
    assert re.fullmatch(r'loom_oauth_[A-Za-z0-9_-]{43}=[A-Za-z0-9_-]{43}', cookie), 'the state cookie is bound to the callback path'
    grant_status, grant_headers, _ = unfollowed(redirect)
    assert grant_status == 302, f'provider authorize answered {grant_status}'
    granted = urllib.parse.parse_qs(urllib.parse.urlsplit(grant_headers['Location']).query)
    code, state = granted['code'][0], granted['state'][0]
    callback = f'{origin}/api/v1/auth/oauth/github/callback?code={urllib.parse.quote(code)}&state={urllib.parse.quote(state)}'
    callback_status, callback_headers, _ = unfollowed(callback, headers={'Cookie': cookie})
    assert callback_status == 302, f'OAuth callback answered {callback_status}'
    ticket = re.fullmatch(r'/#login-ticket=([0-9a-f]{64})', callback_headers['Location'])
    assert ticket, 'a complete provider round trip yields the single-use login ticket'
    login_body = json.dumps({'protocolVersion': 5, 'ticket': ticket.group(1)}).encode()
    login_status, _, login_raw = unfollowed(origin + '/api/v1/login-ticket', login_body,
                                            {'Content-Type': 'application/json', 'Origin': origin})
    assert login_status == 200, f'login-ticket answered {login_status}'
    session = json.loads(login_raw)
    assert session['token'] and session['clientId'] and session.get('editorProof'), 'the Session carries its own Bearer, client id and editor proof'
    assert isinstance(session.get('expiresAt'), int), session.get('expiresAt')
    assert session['cloudUser']['role'] == 'owner', session['cloudUser']
    return session


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', type=Path)
    parser.add_argument('--expected-source', required=True)
    parser.add_argument('--expected-profile', choices=('release', 'debug'), default='release',
                        help='Exact package profile; debug is candidate acceptance only')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--startup-timeout', type=int, default=30)
    args = parser.parse_args()
    assert platform.system() == 'Linux' and platform.machine() == 'x86_64'
    assert os.geteuid() != 0, 'Run acceptance as an ordinary user'
    package = args.package.resolve(strict=True)
    manifest = json.loads((package / 'manifest.json').read_text())
    assert manifest['commit'] == args.expected_source and not manifest['dirty']
    assert manifest['target'] == 'linux-x64' and manifest['profile'] == args.expected_profile, 'Package profile does not match explicit acceptance scope'
    # One complete generation, read from the package itself. The manifest hash
    # verification below then proves the program this gate is about to execute
    # is the one the package recorded, whichever generation shipped it.
    server_generation, server_layout = detect_server_layout(package)
    for name, expected in manifest['files'].items():
        path = (package / name).resolve(strict=True)
        assert path.is_relative_to(package)
        with path.open('rb') as source:
            digest = hashlib.sha256()
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(chunk)
        assert digest.hexdigest() == expected, f'Package hash mismatch: {name}'
    checks = []
    processes = []
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def http(origin, route, body=None, session=None):
        headers = {'Content-Type': 'application/json', 'Origin': origin}
        if session:
            headers['Authorization'] = 'Bearer ' + session
        request = urllib.request.Request(origin + route, data=None if body is None else json.dumps(body).encode(), headers=headers)
        with opener.open(request, timeout=20) as response:
            return response.status, response.read()

    def call(origin, session, operation, params=None):
        deadline = time.monotonic() + 30
        while True:
            _, raw = http(origin, '/api/v1/request', {'operation': operation, 'params': params or {}}, session)
            response = json.loads(raw)
            error = response.get('error')
            if error and error.get('code') == 'subsystem_unavailable' and time.monotonic() < deadline:
                time.sleep(0.2)
                continue
            assert error is None, f'{operation}: {error and error.get("code")}'
            return response['result']

    with tempfile.TemporaryDirectory(prefix='rovai-linux-os-') as temporary:
        root = Path(temporary).resolve()
        data = root / 'data'
        home = root / 'account'
        home.mkdir(mode=0o700)
        isolated_path = root / 'bin'
        isolated_path.mkdir()
        for tool in ['sh', 'bash', 'git', 'env']:
            source = shutil.which(tool)
            if source:
                (isolated_path / tool).symlink_to(source)
        environment = {'HOME': str(home), 'PATH': str(isolated_path), 'LANG': 'C.UTF-8'}
        binary = str(package / server_layout['server'])
        command = [binary, '--data-dir', str(data), '--listen', '127.0.0.1:0']
        print(json.dumps({'channel': 'automatic_acceptance', 'dataDir': str(data), 'skillLibraryRoot': str(data / 'skills'), 'runtime': False}), flush=True)

        def start():
            process = subprocess.Popen(command, cwd=root, env=server_environment, umask=0o077, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            processes.append(process)
            lines = queue.Queue()
            def collect():
                for line in process.stdout:
                    lines.put(line)
                lines.put(None)
            threading.Thread(target=collect, daemon=True).start()
            deadline = time.monotonic() + args.startup_timeout
            while time.monotonic() < deadline:
                line = lines.get(timeout=max(0.1, deadline - time.monotonic()))
                assert line is not None, 'Server exited before readiness'
                match = re.search(r'Address\s+(http://127\.0\.0\.1:\d+)', line)
                if match:
                    return process, match[1]
            raise TimeoutError('Server readiness timed out')

        def stop(process):
            process.terminate()
            assert process.wait(timeout=30) == 0, 'Server failed durable SIGTERM shutdown'

        # A current Server keeps the isolated HOME/PATH/LANG above and adds only
        # the loopback OAuth facts its one Owner first bind needs. `environment`
        # itself stays the package's own account environment, unchanged.
        provider = OwnerGithubFixture()
        server_environment = dict(environment)
        server_environment.update({
            'LOOM_DEPLOYMENT_MODE': 'server',
            'LOOM_OAUTH_ALLOW_TEST_ENDPOINTS': '1',
            'LOOM_OWNER_GITHUB_ID': str(provider.owner_id),
            'LOOM_OWNER_GITHUB_LOGIN': provider.owner_login,
            'LOOM_GITHUB_CLIENT_ID': provider.client_id,
            'LOOM_GITHUB_CLIENT_SECRET': provider.client_secret,
            'LOOM_GITHUB_OAUTH_BASE_URL': provider.origin,
            'LOOM_GITHUB_API_BASE_URL': provider.origin,
        })

        try:
            process, origin = start()
            assert http(origin, '/')[0] == 200
            token = subprocess.check_output([binary, '--data-dir', str(data), 'token'], env=environment, text=True).strip()
            # The retained Token keeps its `token` command and its file, but the old
            # administrator login door is gone from a Server: 404, never 200.
            login_status, _, _ = administrator_token_login(origin, token)
            assert login_status == 404, f'administrator Token login answered {login_status}'
            checks.append('administrator_token_door_closed')
            # The only door left is the pinned Owner's GitHub first bind.
            session = owner_github_session(origin, data, process, provider)
            checks.append('owner_github_pkce_bind')
            try:
                http(origin, '/api/v1/request', {'operation': 'navigation.snapshot', 'params': {}})
                raise AssertionError('Unauthenticated request accepted')
            except urllib.error.HTTPError as error:
                assert error.code == 401
            call(origin, session['token'], 'navigation.snapshot')
            deadline = time.monotonic() + 30
            required_subsystems = {'skills', 'mcp', 'attachments', 'maintenance', 'builtin-tools'}
            while True:
                states = call(origin, session['token'], 'runtime.subsystems.get')
                selected = [state for state in states if state['id'] in required_subsystems]
                assert len(selected) == len(required_subsystems)
                assert all(state['state'] in ('initializing', 'ready') for state in selected), selected
                if all(state['state'] == 'ready' for state in selected):
                    break
                assert time.monotonic() < deadline, 'Server subsystems did not become ready'
                time.sleep(0.1)
            checks.append('private_service_umask_and_execution_subsystems')
            toolbox = call(origin, session['token'], 'toolbox.list')
            assert len(toolbox) == 5 and all(skill['sourceError'] is None for skill in toolbox), toolbox
            assert (data / 'skills' / 'cli-operations' / 'SKILL.md').is_file()
            checks.append('bundled_skills_available_from_installed_archive')
            config = call(origin, session['token'], 'mcp.config.get')
            created = call(origin, session['token'], 'mcp.servers.create', {
                'expectedConfigDigest': config['configDigest'],
                'definitionJson': json.dumps({'mcpServers': {'linux-os-fixture': {'command': 'never-executed-fixture', 'args': []}}})
            })
            assert created['status'] == 'ok'
            checks.extend(['package_hashes', 'web_ui', 'authentication', 'authenticated_read_write', 'no_node_electron_or_rust_on_host_path'])
            duplicate = subprocess.run(command, cwd=root, env=server_environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=30)
            assert duplicate.returncode != 0 and 'owned_by_active_core' in duplicate.stdout
            checks.append('exclusive_data_root')
            stop(process)
            process, origin = start()
            restored = subprocess.check_output([binary, '--data-dir', str(data), 'token'], env=environment, text=True).strip()
            assert token == restored
            # The retained Token opens nothing after a restart either.
            restart_login, _, _ = administrator_token_login(origin, token)
            assert restart_login == 404, f'administrator Token login answered {restart_login}'
            # The durable Session resumes with its own Bearer and editor proof.
            resume_body = json.dumps({'editor': {'clientId': session['clientId'], 'proof': session['editorProof']}}).encode()
            resume_status, _, resume_raw = unfollowed(origin + '/api/v1/session', resume_body,
                                                      {'Content-Type': 'application/json', 'Origin': origin,
                                                       'Authorization': 'Bearer ' + session['token']})
            assert resume_status == 200, f'Session resume answered {resume_status}'
            assert json.loads(resume_raw)['expiresAt'] == session['expiresAt'], 'the resumed Session keeps its expiry'
            checks.append('durable_session_restored')
            config = call(origin, session['token'], 'mcp.config.get')
            assert any(server['name'] == 'linux-os-fixture' for server in config['servers'])
            assert (data / server_layout['database']).is_file() and (data / 'skills').is_dir()
            assert (data / 'logs/server.log').is_file()
            stop(process)
            checks.extend(['durable_sigterm', 'restart', 'persisted_data', 'persisted_session', 'persisted_token'])
        finally:
            provider.close()
            for process in processes:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
    report = {'schemaVersion': 1, 'gate': 'server_os', 'runtimeQualification': False,
              'serverGeneration': server_generation,
              'sourceCommit': manifest['commit'], 'packageProfile': manifest['profile'],
              'releaseProfileVerified': manifest['profile'] == 'release', 'packageManifestSha256': hashlib.sha256((package / 'manifest.json').read_bytes()).hexdigest(),
              'platform': platform.platform(), 'libc': platform.libc_ver(),
              'osRelease': Path('/etc/os-release').read_text(), 'checks': checks, 'status': 'passed'}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({'gate': report['gate'], 'status': report['status'], 'checks': checks}), flush=True)


if __name__ == '__main__':
    main()
