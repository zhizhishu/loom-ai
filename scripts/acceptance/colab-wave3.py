#!/usr/bin/env python3
"""Thin Colab orchestration for the Wave3 acceptance evidence chain (Linux/Colab only).
Drives scripts/acceptance/wave3/evidence/run-all.mjs; no case, no fake probe, no state DB.
G0: four protocols + four CLI replies within 120s. Rust: flock, timings, sccache/mold.
MAIL: fixed-port serial segment (1587/1465/8025). N1 W,X and N2
W,A,L-static,U run in parallel; the W run inside N2 is a *fixture bootstrap repeat* for the L
prerequisite (requireW), NOT an independent item. T: G->R|G->M|G->L10|G->C|G->V|U2 strictly serial
after every N slot process group is reaped (R09 pkill -x loom-node, C09 whole-machine ps). Machine
age = injected age + own elapsed time; the watchdog fires the save hook at 200 min and blocks new
segments at 215 min without interrupting a running segment. Exit: 0 pass, 1 fail, 2 usage, 3 age.
"""
import argparse, contextlib, fcntl, json, os, re, secrets, shlex, shutil
import signal, socket, subprocess, sys, threading, time
from pathlib import Path
HERE = Path(__file__).resolve().parent
L_STATIC, EXTRA_L = ('L01', 'L02', 'L03', 'L07', 'L08', 'L09', 'L11', 'L12'), ('L04', 'L05', 'L06', 'L13')
T_LINE = ('R', 'M', 'L10', 'C', 'V', 'U2')
MODEL_T, SEGMENTS, CLIS, PORTS = {'R', 'M', 'L10', 'C', 'V'}, set('SWXAMLCURGV'), ('pi', 'codex', 'dsh', 'claude'), (1587, 1465, 8025)
ARGS = (('host', '--host'), ('ui', '--ui'), ('browser', '--browser'), ('pdf', '--pdf'), ('image', '--image'), ('large_file', '--large-file'), ('w09_before', '--w09-before'), ('u02_before_dir', '--u02-before-dir'), ('colab_id', '--colab-id'), ('computer', '--computer'))
TOKEN_RE = re.compile(r'^(?:[SWXAMLCURGV]|U2|[A-Z][0-9]{1,2}[a-c]?)$')
ANSI_RE, SECRET_RE = re.compile(r'\x1b\[[0-9;?]*[ -/]*[@-~]'), re.compile(r'(?i)(api_?key|token|secret|password|passwd|session|credential)')
GATEWAY_JS = """
const mod = await import(__MODULE__);
const rows = await Promise.all(mod.PROTOCOLS.map((protocol) =>
  mod.probeGateway(protocol, { apiKey: process.env.OCT_API_KEY })));
console.log(JSON.stringify(rows));
"""
STATUS = {'seq': 0, 'rows': [], 'lock': threading.Lock()}
def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.tmp')
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w', encoding='utf-8') as handle:
        handle.write(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    os.replace(tmp, path)
def redact(text, values):
    for value in values:
        text = text.replace(value, '[redacted]')
    return text
def secret_values():
    return sorted({v for k, v in os.environ.items() if SECRET_RE.search(k) and not k.endswith(('_BASE_URL', '_URL', '_PATH', '_DIR', '_ENABLED')) and v}, key=len, reverse=True)
def port_free(port):
    with socket.socket() as sock:
        try:
            sock.bind(('127.0.0.1', port))
            return True
        except OSError:
            return False
class Ctx:
    def __init__(self, opts, cfg, out):
        self.opts, self.cfg, self.out = opts, cfg, out
        self.root = Path(opts.checkout).resolve() if opts.checkout else HERE.parent.parent
        base = self.root / 'scripts' / 'acceptance' / 'wave3'
        self.evidence, self.mail = base / 'evidence', base / 'mail-sink'
        self.values, self.env, self.pgids, self.counter = secret_values(), dict(os.environ, LOOM_CLAUDE_RUNTIME_ENABLED='1'), [], 0
        self.status_dir, self.logs = out / 'status', out / 'logs'
        self.status_dir.mkdir(parents=True, exist_ok=True)
        self.logs.mkdir(parents=True, exist_ok=True)
        self.lock, self.rust_lock, self.mail_lock = threading.Lock(), Path(opts.rust_lock), Path(opts.mail_lock)
        self.step_seconds, self.merged_config = opts.step_seconds, out / 'inputs' / 'merged.json'
    def next_name(self, name):
        with self.lock:
            self.counter += 1
            return f'{self.counter:02d}-{name}'
    def record(self, name, data):
        """One JSON status file per segment; no state database, no resume."""
        with STATUS['lock']:
            STATUS['seq'] += 1
            row = {'seq': STATUS['seq'], 'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'step': name, **data}
            write_json(self.status_dir / f"{STATUS['seq']:02d}-{name}.json", row)
            STATUS['rows'].append(row)
            return row
def execute(ctx, argv, *, log, timeout, cwd=None, env=None):
    """Run one child in its own process group and kill the whole group on timeout."""
    log.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen([str(a) for a in argv], cwd=str(cwd or ctx.root), env=env or ctx.env, text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, errors='replace', start_new_session=True)
    ctx.pgids.append(proc.pid)
    out, timed_out = '', False
    try:
        out, _ = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        for sig, grace in ((signal.SIGTERM, 10), (signal.SIGKILL, None)):
            with contextlib.suppress(OSError):
                os.killpg(proc.pid, sig)
            try:
                out, _ = proc.communicate(timeout=grace) if grace else proc.communicate()
                break
            except subprocess.TimeoutExpired:
                continue
    text = redact('$ ' + ' '.join(shlex.quote(str(a)) for a in argv) + '\n' + (out or ''), ctx.values)
    log.write_text(text, encoding='utf-8'); sys.stdout.write(text); sys.stdout.flush()
    with contextlib.suppress(OSError): os.killpg(proc.pid, signal.SIGTERM)
    ctx.pgids.remove(proc.pid)
    return {'exit': proc.returncode, 'timedOut': timed_out, 'output': (out or '')[-4 << 20:], 'log': str(log)}
@contextlib.contextmanager
def locked(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, started = os.open(path, os.O_RDWR | os.O_CREAT, 0o600), time.time()
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield round(time.time() - started, 3)
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
def watchdog(injected, soft, hard, fire):
    """Independent thread: fires the save hook even while a long segment runs."""
    started, fired, state, stop = time.time(), set(), {}, threading.Event()
    def loop():
        while not stop.wait(5):
            age = injected + (time.time() - started) / 60.0
            for level, limit in (('soft', soft), ('hard', hard)):
                if age >= limit and level not in fired:
                    fired.add(level)
                    state['hard_hit'] = state.get('hard_hit', False) or level == 'hard'
                    try: fire(level, round(age, 1))
                    except Exception as error: state['save_error'] = str(error); print(str(error), file=sys.stderr)
    threading.Thread(target=loop, daemon=True, name='wave3-deadline').start()
    return state, stop, lambda: injected + (time.time() - started) / 60.0
def gateway_probe(ctx, timeout):
    """Four protocol first-token probes, reusing cases-g.mjs probeGateway (real SSE, no echo)."""
    if not os.environ.get('OCT_API_KEY'):
        return {'ok': False, 'reason': 'OCT_API_KEY missing from the orchestrator environment'}
    js = GATEWAY_JS.replace('__MODULE__', json.dumps((ctx.evidence / 'cases-g.mjs').as_uri()))
    result = execute(ctx, [ctx.opts.node, '--input-type=module', '-e', js], log=ctx.logs / 'G0-gateway.log', timeout=timeout)
    rows = None
    for line in reversed(result['output'].strip().splitlines()):
        if line.strip().startswith('['):
            with contextlib.suppress(ValueError):
                rows = json.loads(line)
            break
    if result['exit'] != 0 or result['timedOut'] or not isinstance(rows, list) or len(rows) != 4:
        return {'ok': False, 'reason': 'gateway probe produced no four-protocol result', 'exit': result['exit']}
    failed = [r.get('protocol') for r in rows if not (isinstance(r, dict) and r.get('ok') is True and isinstance(r.get('firstTokenMs'), (int, float)))]
    return {'ok': not failed, 'protocols': rows, 'failed': failed, 'exit': result['exit']}
def cli_probe(ctx, name, timeout):
    """Discovery + one real reply: the model must return the reversed challenge word, so an echoing
    wrapper or a static fake cannot satisfy it (no binary denylist is used)."""
    cfg = (ctx.cfg.get('cli') or {}).get(name) or {}
    command, argv = cfg.get('command'), cfg.get('argv')
    if not command or not isinstance(argv, list) or not argv:
        return {'name': name, 'ok': False, 'reason': f'cli.{name} command/argv is not configured'}
    path = os.path.abspath(os.path.expanduser(command if os.sep in command else (shutil.which(command) or '')))
    if not path or not os.path.isfile(path) or not os.access(path, os.X_OK):
        return {'name': name, 'ok': False, 'reason': 'configured executable is missing or not executable'}
    marker = 'wave3' + secrets.token_hex(6)
    prompt = f'Reply with exactly this token reversed and in upper case, and nothing else: {marker}'
    result = execute(ctx, [path] + [str(a).replace('{prompt}', prompt) for a in argv], log=ctx.logs / f'G0-cli-{name}.log', timeout=timeout)
    output = ANSI_RE.sub('', result['output'])
    matched, echoed = marker[::-1].upper() in output.upper(), marker.upper() in output.upper()
    ok = result['exit'] == 0 and not result['timedOut'] and matched and not echoed and output.strip() != ''
    return {'name': name, 'path': path, 'bytes': os.path.getsize(path), 'ok': ok, 'exit': result['exit'], 'timedOut': result['timedOut'],
            'replyChars': len(output.strip()), 'challengeMatched': matched, 'promptEchoed': echoed,  # no binary denylist
            'reason': 'ok' if ok else ('challenge word not answered' if not matched else 'prompt echoed back')}
def run_gate(ctx):
    started, limit = time.time(), time.time() + ctx.opts.gate_seconds
    pre = execute(ctx, [ctx.opts.node, '--input-type=module', '-e', 'await import(' + json.dumps((ctx.evidence / 'run-all.mjs').as_uri()) + ')'],
                  log=ctx.logs / 'G0-preflight.log', timeout=min(60.0, ctx.opts.gate_seconds))
    detail = {'preflight': {'exit': pre['exit'], 'timedOut': pre['timedOut']}, 'cli': {}, 'budgetSeconds': ctx.opts.gate_seconds}
    ok = pre['exit'] == 0 and not pre['timedOut']
    if ok:
        detail['gateway'] = gateway_probe(ctx, max(5.0, min(90.0, limit - time.time())))
        ok = detail['gateway'].get('ok') is True
    for name in (CLIS if ok else ()):
        remaining = limit - time.time()
        if remaining <= 2:
            detail['cli'][name], ok = {'name': name, 'ok': False, 'reason': 'gate budget exhausted'}, False
            break
        detail['cli'][name] = cli_probe(ctx, name, max(3.0, min(ctx.opts.cli_seconds, remaining)))
        ok = ok and detail['cli'][name].get('ok') is True
        if not ok: break
    ctx.record('G0-gate', {'status': 'pass' if ok else 'fail', 'seconds': round(time.time() - started, 3), 'detail': detail})
    if not ok:
        report = [(k, v.get('reason', v)) for k, v in [('preflight', detail['preflight']), ('gateway', detail.get('gateway') or {}), *detail['cli'].items()] if not v.get('ok')]
        print('G0 gate failed; raw logs above.\n' + '\n'.join(f'G0 {k}: {why}' for k, why in report), file=sys.stderr)
    return ok
def rust_phase(ctx):
    """Single Rust producer: one lock, mold/sccache/nextest recorded, cargo build --timings."""
    env = dict(ctx.env, CARGO_INCREMENTAL='0')
    cargo = shutil.which('cargo')
    tools = {'cargo': cargo, 'sccache': shutil.which('sccache'), 'mold': shutil.which('mold'), 'nextest': None}
    if cargo:
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            probe = subprocess.run([cargo, 'nextest', '--version'], capture_output=True, text=True, timeout=60, env=env)
            tools['nextest'] = probe.stdout.strip().splitlines()[0] if probe.returncode == 0 and probe.stdout.strip() else None
    if tools['sccache']: env['RUSTC_WRAPPER'] = 'sccache'
    if tools['mold'] and 'fuse-ld' not in env.get('RUSTFLAGS', ''): env['RUSTFLAGS'] = (env.get('RUSTFLAGS', '') + ' -C link-arg=-fuse-ld=mold').strip()
    rust_cfg = ctx.cfg.get('rust') or {}
    argv = rust_cfg.get('build') or ['cargo', 'build', '--workspace', '--locked', '--timings']
    if '--timings' not in argv: argv = [*argv, '--timings']
    started = time.time()
    with locked(ctx.rust_lock) as waited:
        result = execute(ctx, argv, log=ctx.logs / 'R-rust.log', timeout=ctx.step_seconds, env=env)
        if result['exit'] == 0 and rust_cfg.get('tests'):
            result = execute(ctx, ['cargo', 'nextest', 'run', '--workspace', '--locked'] if tools['nextest'] else ['cargo', 'test', '--workspace', '--locked'], log=ctx.logs / 'R-tests.log', timeout=ctx.step_seconds, env=env)
    timings = sorted(Path(rust_cfg.get('targetDir') or ctx.root / 'target').glob('cargo-timings/cargo-timing-*.html'), key=lambda p: p.stat().st_mtime, reverse=True)
    for timing in timings: shutil.copy2(timing, ctx.logs / timing.name)
    ok = result['exit'] == 0 and not result['timedOut']
    ctx.record('R-rust', {'status': 'pass' if ok else 'fail', 'exit': result['exit'], 'timedOut': result['timedOut'], 'lockWaitSeconds': waited,
                          'seconds': round(time.time() - started, 3), 'tools': tools, 'argv': [str(a) for a in argv], 'timings': str(timings[0]) if timings else None,
                          'env': {'CARGO_INCREMENTAL': '0', 'RUSTC_WRAPPER': env.get('RUSTC_WRAPPER'), 'RUSTFLAGS': env.get('RUSTFLAGS')}})
    return ok
def mail_phase(ctx):
    """Fixed-port serial segment; returns (ok, sink process or None, note)."""
    cfg = ctx.cfg.get('mailSink') or {}
    busy = [p for p in PORTS if not port_free(p)]
    if cfg.get('e2e'):
        if busy:
            ctx.record('MAIL', {'status': 'fail', 'reason': f'fixed ports busy: {busy}'})
            return False, None, 'fixed ports busy'
        with locked(ctx.mail_lock), locked(ctx.rust_lock) as waited:
            result = execute(ctx, ['bash', str(ctx.mail / 'run-colab.sh')], log=ctx.logs / 'MAIL-e2e.log', timeout=ctx.step_seconds)
        ok = result['exit'] == 0 and not result['timedOut']
        ctx.record('MAIL', {'status': 'pass' if ok else 'fail', 'lockWaitSeconds': waited, 'exit': result['exit']})
        if not ok:
            return False, None, 'mail E2E failed'
    if not (cfg.get('cert') and cfg.get('key')):
        return True, None, 'mailSink.cert/key not configured; segment A will report unrun'
    if busy:
        return True, None, f'fixed ports busy: {busy}; the sink never replaces another process'
    with open(ctx.logs / 'MAIL-sink.log', 'w', encoding='utf-8') as handle:
        proc = subprocess.Popen([cfg.get('python') or 'python3', str(ctx.mail / 'sink.py'), '--cert', cfg['cert'], '--key', cfg['key']],
                                cwd=str(ctx.mail), stdout=handle, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    ctx.pgids.append(proc.pid)
    deadline, ready = time.time() + float(cfg.get('readySeconds') or 20), False
    while time.time() < deadline and proc.poll() is None and not ready:
        with contextlib.suppress(OSError):
            socket.create_connection(('127.0.0.1', 8025), timeout=1).close()
            ready = True
        time.sleep(0.5)
    if not ready:
        with contextlib.suppress(OSError):
            os.killpg(proc.pid, signal.SIGTERM)
        return True, None, 'sink not ready on 8025; see logs/MAIL-sink.log'
    ctx.record('MAIL-sink', {'status': 'pass', 'note': 'fixed-port sink ready for segment A'})
    return True, proc, 'ready'
def run_cases(ctx, name, cases, note=None):
    """One fresh run-all invocation; pass needs exit 0 + evidenceStatus pass + manifest.json."""
    step_dir = ctx.out / 'runs' / ctx.next_name(name)
    step_dir.mkdir(parents=True, exist_ok=True)
    argv = [ctx.opts.node, str(ctx.evidence / 'run-all.mjs'), '--out', str(step_dir), '--cases', ','.join(cases),
            '--expected-commit', ctx.opts.sha, '--config', str(ctx.merged_config)]
    argv += [x for attr, flag in ARGS for x in ([flag, str(getattr(ctx.opts, attr))] if getattr(ctx.opts, attr)
                                                else ([flag, str(ctx.cfg[attr])] if ctx.cfg.get(attr) else []))]
    started = time.time()
    result = execute(ctx, argv, log=ctx.logs / f'{step_dir.name}.log', timeout=ctx.step_seconds)
    summary = None
    for line in reversed(result['output'].strip().splitlines()):
        if '"evidenceStatus"' in line:
            with contextlib.suppress(ValueError):
                summary = json.loads(line)
            break
    manifest = (step_dir / 'manifest.json').is_file()
    ok = result['exit'] == 0 and not result['timedOut'] and isinstance(summary, dict) and summary.get('evidenceStatus') == 'pass' and manifest
    return ctx.record(name, {'status': 'pass' if ok else 'fail', 'cases': list(cases), 'out': str(step_dir), 'exit': result['exit'],
                             'summary': summary, 'timedOut': result['timedOut'], 'manifest': manifest,
                             'seconds': round(time.time() - started, 3), 'note': note})
def main(argv=None):
    parser = argparse.ArgumentParser(description='Thin Wave3 Colab orchestration (drives run-all.mjs).')
    for flag, kwarg in (('--sha', {'required': True}), ('--segments', {'required': True}), ('--out', {'required': True}),
                        ('--config', {'action': 'append', 'default': []}), ('--checkout', {}), ('--node', {'default': 'node'}),
                        ('--host', {}), ('--ui', {}), ('--browser', {}), ('--pdf', {}), ('--image', {}), ('--large-file', {}),
                        ('--w09-before', {}), ('--u02-before-dir', {}), ('--colab-id', {}), ('--computer', {}),
                        ('--age-minutes', {'type': float}), ('--soft-minutes', {'type': float, 'default': 200.0}),
                        ('--hard-minutes', {'type': float, 'default': 215.0}), ('--rust-lock', {'default': '/tmp/loom-cargo.lock'}),
                        ('--mail-lock', {'default': '/tmp/loom-mail-ports.lock'}), ('--gate-seconds', {'type': float, 'default': 120.0}),
                        ('--cli-seconds', {'type': float, 'default': 20.0}), ('--step-seconds', {'type': float, 'default': 5400.0}),
                        ('--save-hook', {})):
        parser.add_argument(flag, **kwarg)
    opts = parser.parse_args(argv)
    if sys.platform != 'linux':
        raise SystemExit('this entry requires Colab/Linux; the Windows host never builds or runs services')
    if not re.match(r'^[0-9a-f]{40,64}$', opts.sha):
        raise SystemExit('--sha must be the 40..64 hex final commit sha')
    tokens = [t.strip() for t in opts.segments.split(',') if t.strip()]
    bad = [t for t in tokens if not TOKEN_RE.match(t) or (t not in SEGMENTS and t not in ('U2', 'L10') and t not in EXTRA_L)]
    if bad: raise SystemExit('unsupported --segments token (letter, U2, L10 or ' + ','.join(EXTRA_L) + '): ' + ','.join(bad))
    cfg = {}
    for name in opts.config:
        if not os.path.isfile(name):
            raise SystemExit('config file not found: ' + name)
        cfg.update(json.loads(Path(name).read_text(encoding='utf-8')))
    if opts.save_hook:
        cfg['saveHook'] = json.loads(opts.save_hook)
    cfg = {**{re.sub(r'([A-Z])', lambda m: '_' + m.group(1).lower(), k): v for k, v in cfg.items()}, **cfg}
    hook = cfg.get('saveHook')
    if not (isinstance(hook, list) and hook and all(isinstance(a, str) for a in hook)):
        raise SystemExit('saveHook/save-hook must be a non-empty JSON argv list of strings')
    if cfg.get('expectedCommit') and cfg['expectedCommit'] != opts.sha:
        raise SystemExit('--sha differs from config.expectedCommit (S01 compares both with git HEAD)')
    out = Path(opts.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    if any(out.iterdir()):
        raise SystemExit('--out must be a fresh empty directory (no state database, no resume)')
    ctx = Ctx(opts, cfg, out)
    write_json(ctx.merged_config, cfg)
    ctx.record('start', {'sha': opts.sha, 'segments': tokens, 'checkout': str(ctx.root), 'node': shutil.which(opts.node) or opts.node,
                         'ageMinutesInjected': opts.age_minutes, 'limits': {'soft': opts.soft_minutes, 'hard': opts.hard_minutes},
                         'storage': 'json files under status/; no state database'})
    hook_lock, hook_failures = threading.Lock(), []
    def fire(level, age):
        if not hook:
            return
        with hook_lock:
            env = dict(ctx.env, STATUS_DIR=str(ctx.status_dir), OUT=str(out), LEVEL=level, AGE_MINUTES=f'{age:.1f}')
            proc = subprocess.run(hook, cwd=str(out), env=env, capture_output=True, text=True, timeout=900)
            raw = redact('$ ' + ' '.join(hook) + f'\nexit={proc.returncode}\n{proc.stdout}\n{proc.stderr}\n', ctx.values)
            (ctx.logs / f'save-hook-{level}.log').write_text(raw, encoding='utf-8')
            if proc.returncode != 0:
                hook_failures.append({'level': level, 'exit': proc.returncode})
                print(raw, file=sys.stderr)
    age0 = opts.age_minutes if opts.age_minutes is not None else float(os.environ.get('LOOM_COLAB_MACHINE_AGE_MINUTES') or 0)
    state, stop, age_of = watchdog(age0, opts.soft_minutes, opts.hard_minutes, lambda level, age: (
        ctx.record(f'deadline-{level}', {'ageMinutes': age, 'level': level, 'action': 'save hook fired; 215 blocks new segments only'}),
        fire(level, age)))
    gate_ok = rust_ok = mail_ok = slots_ok = True
    def check_deadline():
        if age_of() >= opts.hard_minutes:
            state['hard_hit'] = True
            raise TimeoutError('215m hard limit: no new segment')
    sink, sink_note, rows = None, 'not required', {}
    try:
        check_deadline()
        gate_ok = run_gate(ctx)
        if gate_ok:
            fire('gate', round(age_of(), 1))
            check_deadline()
            rust_ok = rust_phase(ctx)
        if gate_ok and rust_ok:
            fire('rust', round(age_of(), 1))
            check_deadline()
            mail_ok, sink, sink_note = mail_phase(ctx)
        if gate_ok and rust_ok and mail_ok:
            fire('mail', round(age_of(), 1))
            jobs = []
            if 'W' in tokens or 'X' in tokens:
                jobs.append(('N1', ['W'] + (['X'] if 'X' in tokens else []), 'X reads the W business state; this run builds the W fixture'))
            if {'A', 'L', 'U'} & set(tokens):
                cases = ((['W'] if 'L' in tokens else []) + (['A'] if 'A' in tokens else []) + (list(L_STATIC) if 'L' in tokens else []) + (['U'] if 'U' in tokens else []))
                jobs.append(('N2', cases, 'the W run here is a fixture bootstrap repeat for the L prerequisite; NOT an independent acceptance item'))
            def worker(name, cases, note):
                try:
                    check_deadline()
                    # Fixed-port mail users serialize; otherwise the two N slots overlap.
                    with (locked(ctx.mail_lock) if cfg.get('auth', {}).get('mailSink') else contextlib.nullcontext()):
                        rows[name] = run_cases(ctx, name, cases, note)
                    fire(name, round(age_of(), 1))
                except Exception as error:
                    rows[name] = ctx.record(name, {'status': 'fail', 'error': str(error)})
            threads = [threading.Thread(target=worker, args=job, name=job[0]) for job in jobs]
            for thread in threads: thread.start()
            for thread in threads: thread.join()
            if sink is not None:
                os.killpg(sink.pid, signal.SIGTERM); sink.wait(10); ctx.pgids.remove(sink.pid); sink = None
            slots_ok = all(row.get('status') == 'pass' for row in rows.values())
            if slots_ok and state.get('hard_hit'):
                ctx.record('T-skipped', {'status': 'unrun', 'reason': 'machine age hard limit reached; no new segment'})
            elif slots_ok:
                alive = [pid for pid in ctx.pgids if os.path.exists(f'/proc/{pid}')]
                snap = subprocess.run(['ps', '-eo', 'pid=,comm='], capture_output=True, text=True, timeout=30)
                (ctx.logs / 'T-preflight-ps.log').write_text(snap.stdout, encoding='utf-8')
                ctx.record('T-quiescence', {'status': 'fail' if alive else 'pass', 'aliveProcessGroups': alive,
                                            'psSnapshot': 'logs/T-preflight-ps.log (comm only, never argv)'})
                slots_ok = not alive
                steps = [(f'T-{x}', (x,), 'external L fixture') for x in EXTRA_L if x in tokens or 'L' in tokens] if slots_ok else []
                if 'S' in tokens: steps.insert(0, ('S', ('S',), 'full S ledger'))
                if 'G' in tokens: steps.insert(0, ('G', ('G',), 'gateway'))
                steps += [(f'T-{t}', (('G', t) if t in MODEL_T else (t,)), 'model-sensitive single line' if t in MODEL_T else None) for t in T_LINE if t in tokens or (t == 'L10' and 'L' in tokens)] if slots_ok else []
                for name, cases, note in steps:
                    check_deadline()
                    row = run_cases(ctx, name, cases, note)
                    fire('T-' + name, round(age_of(), 1))
                    if row.get('status') != 'pass':
                        break
    except Exception as error:
        ctx.record('orchestration-error', {'status': 'unrun' if state.get('hard_hit') else 'fail', 'error': redact(str(error), ctx.values)})
        print(redact(str(error), ctx.values), file=sys.stderr)
    finally:
        stop.set()
        if sink is not None and sink.poll() is None:
            with contextlib.suppress(OSError):
                os.killpg(sink.pid, signal.SIGTERM)
            with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                sink.wait(10)
        failed = [r['step'] for r in STATUS['rows'] if r.get('status') == 'fail']
        overall = 'gate-failed' if not gate_ok else 'rust-failed' if not rust_ok else 'fail' if failed or not slots_ok else 'pass'
        if state.get('hard_hit') and overall == 'pass': overall = 'partial-hard-limit'
        steps = [{'step': r['step'], 'status': r.get('status'), 'seconds': r.get('seconds')} for r in STATUS['rows']]
        ctx.record('summary', {'overall': overall, 'sha': opts.sha, 'segments': tokens, 'failedSteps': failed,
                               'saveHookFailures': hook_failures, 'sink': sink_note, 'steps': steps,
                               'bootstrapNote': 'N2 W is a fixture bootstrap repeat, not an independent acceptance item'})
        code = 0 if overall == 'pass' else 3 if overall == 'partial-hard-limit' else 4 if not gate_ok else 5 if not rust_ok else 1
        fire('final', round(age_of(), 1))
        if (hook_failures or state.get('save_error')) and code == 0: code = 1
        print(json.dumps({'orchestrator': 'colab-wave3', 'sha': opts.sha, 'segments': tokens, 'overall': overall,
                          'exit': code, 'statusDir': str(ctx.status_dir), 'steps': steps}, ensure_ascii=False))
    return code
if __name__ == '__main__':
    sys.exit(main())
