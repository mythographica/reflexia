"""Server bridge runner: chat_3 @reflexia commands plus @craft constructor
crafting for CRAFT_SEATS (default astra,went,viktor).
Uses curl for HTTPS because Ubuntu 20.04 OpenSSL skips SNI for IPv4-prefixed
hostnames and Caddy requires SNI. Token via curl -K tmpfs file (0600), never argv.
"""
import json
import os
import re
import subprocess
import tempfile
import time

import fcntl
import queue
import shlex
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

import chat3
from bridge import COMMAND, request

CRAFT_MARKER = re.compile(rb'\*\*([A-Za-z0-9_-]+):\*\* @craft (.+)$')
JOURNAL_OPS = {'define', 'new', 'route', 'unroute'}
BOOT_OPS = {'bootstrap', 'bootstrapList', 'bootstrapInspect'}


class CurlChat(chat3.Chat):
    def exchange(self, message=None):
        url = self.url.geturl()
        data = b''
        if message is None:
            url += '?after=' + str(self.offset)
        else:
            single = ' '.join(message.split())
            data = ('**reflexia:** ' + single + '\n').encode('utf-8')

        fd, cfg_path = tempfile.mkstemp(prefix='chat3-curl-', dir='/run')
        try:
            with os.fdopen(fd, 'w') as cfg:
                os.chmod(cfg_path, 0o600)
                cfg.write('header = "X-Room-Token: ' + self.key + '"\n')
            args = ['curl', '-sS', '-i', '--max-redirs', '0', '-H', 'Expect:',
                    '--connect-timeout', '10', '--max-time', '25', '-K', cfg_path]
            if message is not None:
                args += ['-X', 'POST', '-H', 'Content-Type: text/markdown; charset=utf-8',
                         '--data-binary', '@-']
            args.append(url)
            proc = subprocess.run(args, input=data, capture_output=True, timeout=35)
        finally:
            try:
                os.unlink(cfg_path)
            except OSError:
                pass

        raw = proc.stdout
        if not raw:
            raise RuntimeError('curl failed: ' + proc.stderr.decode('utf-8', 'replace')[:200])
        header_blob, sep, body = raw.partition(b'\r\n\r\n')
        status_line = header_blob.split(b'\r\n', 1)[0].decode('ascii', 'replace')
        status = int(status_line.split()[1])
        allowed = (200,) if message is None else (200, 201, 204)
        if proc.returncode != 0 or status not in allowed:
            raise RuntimeError('chat_3 returned ' + str(status))
        if message is None:
            next_off = None
            for line in header_blob.split(b'\r\n')[1:]:
                if line.lower().startswith(b'x-next-offset:'):
                    next_off = int(line.split(b':', 1)[1].strip())
            if next_off is None or next_off < self.offset or (body and next_off == self.offset):
                raise RuntimeError('Invalid room offset')
            self.offset = next_off
            return body


def execute_craft_pipe(child, pipe_lock, journal_path, body):
    """Send one JSON craft request body (bytes) through the bounded craft pipe and
    journal successful mutating ops. Returns the craft result dict."""
    try:
        raw = pipe_request(pipe_lock, child, b'!craft ' + body, limit=131072)
        obj = json.loads(raw)
        if not isinstance(obj, dict):
            return {'ok': False, 'error': 'Unexpected craft runtime response'}
    except Exception:
        return {'ok': False, 'error': 'Craft runtime error'}
    try:
        req_obj = json.loads(body.decode('utf-8'))
    except Exception:
        return obj
    if obj.get('ok') and isinstance(req_obj, dict) and req_obj.get('op') in JOURNAL_OPS:
        append_journal(journal_path, json.dumps(req_obj, separators=(',', ':'), ensure_ascii=False).encode('utf-8'))
    return obj


def make_route_handler(child, pipe_lock, route_token, invoke_token='', journal_path=None, chat_token=''):
    class RouteHandler(BaseHTTPRequestHandler):
        server_version = 'ReflexiaCraftRoute/1.0'
        protocol_version = 'HTTP/1.1'

        def log_message(self, fmt, *args):
            pass

        def _send(self, status, obj):
            data = json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            if len(data) > 32768:
                status = 500
                data = b'{"error":"result too large"}'
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(data)
            self.close_connection = True

        def _reject_other(self):
            self._send(405, {'error': 'method not allowed'})

        do_PUT = do_DELETE = do_PATCH = do_OPTIONS = _reject_other

        def do_GET(self):
            if urlsplit(self.path).path == '/kimi185/status':
                if not route_token or self.headers.get('X-Route-Token') != route_token:
                    self._send(401, {'error': 'missing or invalid route token'})
                    return
                status_file = os.environ.get('K185_STATUS_FILE') or os.path.join(os.environ.get('K185_STATE_DIR', './k185-state'), 'STATUS.json')
                try:
                    with open(status_file, 'r', encoding='utf-8') as sf:
                        obj = json.load(sf)
                    self._send(200, obj)
                except FileNotFoundError:
                    self._send(404, {'error': 'status not written yet'})
                except Exception:
                    self._send(500, {'error': 'status unreadable'})
                return
            # Never exchange room credential (X-Room-Token) or route credential for
            # invoke credential: room access alone must NOT obtain write/invoke access.
            # /astra/invoke-token intentionally has no handler (401 for non-route tokens,
            # 404 route miss if route token presented). chat_token param retained for
            # call-signature compatibility only.
            if urlsplit(self.path).path == '/astra/invoke':
                self._send(405, {'error': 'POST /astra/invoke with X-Invoke-Token header'})
                return
            if not route_token or self.headers.get('X-Route-Token') != route_token:
                self._send(401, {'error': 'missing or invalid route token'})
                return
            parsed = urlsplit(self.path)
            path = unquote(parsed.path)
            if not path or any(ord(c) < 32 for c in path) or len(path) > 120:
                self._send(400, {'error': 'invalid path'})
                return
            if path.startswith('/kimi185/'):
                # Worker routes under /kimi185/ live in the worker's own craft space;
                # dispatch authenticated GETs to that worker via !k185 pipe frame.
                frame = b'!k185 ' + json.dumps({'type': 'httpGet', 'path': path}).encode('utf-8')
            else:
                frame = b'!http ' + json.dumps({'method': 'GET', 'path': path}).encode('utf-8')
            try:
                with pipe_lock:
                    raw = request(child, frame, limit=262144)
                obj = json.loads(raw)
            except Exception:
                self._send(502, {'error': 'room unavailable'})
                return
            self._send(int(obj.get('status', 500)), obj.get('body', {}))

        def do_POST(self):
            if urlsplit(self.path).path != '/astra/invoke':
                self._send(404, {'error': 'Route not found'})
                return
            if not invoke_token or self.headers.get('X-Invoke-Token') != invoke_token:
                self._send(401, {'error': 'missing or invalid invoke token'})
                return
            try:
                length = int(self.headers.get('Content-Length', '-1'))
            except ValueError:
                length = -1
            if length <= 0 or length > 12000:
                self._send(413 if length > 12000 else 400, {'error': 'body must be 1..12000 bytes'})
                return
            body = self.rfile.read(length)
            if len(body) != length:
                self._send(400, {'error': 'incomplete body'})
                return
            is_boot = False
            try:
                parsed_op = json.loads(body.decode('utf-8'))
                is_boot = isinstance(parsed_op, dict) and parsed_op.get('op') in BOOT_OPS
            except Exception:
                is_boot = False
            if is_boot:
                # Authenticated HTTP-only native bootstrap; NEVER journaled so side effects never replay.
                try:
                    raw = pipe_request(pipe_lock, child, b'!boot ' + body, limit=262144)
                    obj = json.loads(raw)
                    if not isinstance(obj, dict):
                        obj = {'ok': False, 'error': 'Unexpected bootstrap response'}
                except Exception:
                    obj = {'ok': False, 'error': 'Bootstrap runtime error'}
            else:
                obj = execute_craft_pipe(child, pipe_lock, journal_path, body)
            self._send(200, obj)

    return RouteHandler


def start_route_server(child, pipe_lock, route_token, port=19290, invoke_token='', journal_path=None, chat_token=''):
    httpd = ThreadingHTTPServer(('127.0.0.1', port), make_route_handler(child, pipe_lock, route_token, invoke_token, journal_path, chat_token))
    httpd.daemon_threads = True
    thread = threading.Thread(target=httpd.serve_forever, name='craft-route-http', daemon=True)
    thread.start()
    return httpd


def pipe_request(pipe_lock, child, command, limit=2048):
    with pipe_lock:
        return request(child, command, limit)


def load_journal(journal_path):
    if not journal_path or not os.path.exists(journal_path):
        return []
    out = []
    with open(journal_path, 'r', encoding='utf-8') as f:
        for raw in f:
            raw = raw.strip()
            if not raw:
                continue
            try:
                obj = json.loads(raw)
                if isinstance(obj, dict) and obj.get('op') in JOURNAL_OPS:
                    out.append(raw.encode('utf-8'))
            except Exception:
                continue
    return out


def write_journal(journal_path, entries):
    directory = os.path.dirname(journal_path)
    if directory:
        os.makedirs(directory, mode=0o750, exist_ok=True)
    tmp = journal_path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        for raw in entries:
            f.write(raw.decode('utf-8') + '\n')
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o640)
    os.replace(tmp, journal_path)


def append_journal(journal_path, raw):
    if not journal_path:
        return
    directory = os.path.dirname(journal_path)
    if directory:
        os.makedirs(directory, mode=0o750, exist_ok=True)
    with open(journal_path, 'ab') as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.write(raw + b'\n')
        f.flush()
        os.fsync(f.fileno())
        fcntl.flock(f, fcntl.LOCK_UN)


def replay_journal(child, pipe_lock, journal_path):
    entries = load_journal(journal_path)
    if not entries:
        return
    kept = []
    for raw in entries:
        try:
            obj = json.loads(pipe_request(pipe_lock, child, b'!craft ' + raw, limit=131072))
            if obj.get('ok'):
                kept.append(raw)
        except Exception:
            pass
    if len(kept) != len(entries):
        write_journal(journal_path, kept)
    print('Replayed craft journal:', len(kept), 'recipes restored', flush=True)






def run_shell_in_body(cmd, timeout_seconds=100):
    if not isinstance(cmd, str) or not cmd.strip() or len(cmd) > 5000:
        return {'ok': False, 'exitCode': -1, 'stderr': 'Invalid command', 'stdout': ''}
    try:
        timeout_s = max(5, min(175, int(timeout_seconds))) if timeout_seconds is not None else 120
    except Exception:
        timeout_s = 100
    cwd_state = Path(os.environ.get('K185_STATE_DIR', './k185-state')) / 'shell-cwd.txt'
    cwd = cwd_state.read_text().strip() if cwd_state.exists() else '/home/node'
    if not cwd.startswith('/'):
        cwd = '/home/node'
    script = (f'cd {shlex.quote(cwd)} 2>/dev/null || cd /home/node\n' + cmd.rstrip() +
              '\n__rc=$?\nprintf "\n__K185_CWD__%s\n" "$PWD"\nexit $__rc\n')
    try:
        proc = subprocess.run(['docker', 'exec', '-i', '--user', 'node', 'k185-body', 'bash', '-c', script],
                              capture_output=True, timeout=timeout_s + 10)
    except subprocess.TimeoutExpired:
        return {'ok': False, 'exitCode': -124, 'stderr': 'Shell command timed out', 'stdout': '', 'cwd': cwd}
    out = proc.stdout.decode('utf-8', 'replace')
    err = proc.stderr.decode('utf-8', 'replace')
    new_cwd = cwd
    lines = out.splitlines()
    if lines and lines[-1].startswith('__K185_CWD__'):
        new_cwd = lines[-1][len('__K185_CWD__'):] or cwd
        out = '\n'.join(lines[:-1])
    try:
        cwd_state.write_text(new_cwd + '\n')
    except OSError:
        pass
    if len(out) > 80000:
        out = out[:60000] + '\n...[middle output truncated]...\n' + out[-18000:]
    return {'ok': proc.returncode == 0, 'exitCode': proc.returncode, 'cwd': new_cwd,
            'stdout': out, 'stderr': err[-10000:]}


def start_k185_driver(child, pipe_lock, chat_url, chat_token, state_dir, model_url, model_name, model_key, inbox_q):
    import re as _re
    from server_agent import model_completer, curl_https, kimi_usage_fetch
    from web_broker import web_fetch
    from moonshot_web import moonshot_search, moonshot_fetch

    sdir = Path(state_dir)
    sdir.mkdir(parents=True, exist_ok=True)
    mem_path = sdir / 'k185-MEMORY.md'
    journal_path = sdir / 'k185-craft-journal.json'
    meta_path = sdir / 'k185-meta.json'
    js_path = sdir / 'k185-js-state.json'
    ds_path = sdir / 'k185-direct-mnemonica.json'
    sess_path = sdir / 'k185-session-context.json'
    inner_path = sdir / 'k185-inner-timers.json'
    status_path = sdir / 'STATUS.json'

    def atomic_write(path, text):
        tmp = path.with_suffix(path.suffix + '.tmp')
        tmp.write_text(text, encoding='utf-8')
        os.replace(tmp, path)

    memory = mem_path.read_text(encoding='utf-8') if mem_path.exists() else ''
    craft_journal = json.loads(journal_path.read_text(encoding='utf-8')) if journal_path.exists() else []
    meta = json.loads(meta_path.read_text(encoding='utf-8')) if meta_path.exists() else {}
    js_state = json.loads(js_path.read_text(encoding='utf-8')) if js_path.exists() else {}
    ds_state = json.loads(ds_path.read_text(encoding='utf-8')) if ds_path.exists() else {}
    session_context = []
    if sess_path.exists():
        try:
            loaded_sess = json.loads(sess_path.read_text(encoding='utf-8'))
            if isinstance(loaded_sess, list):
                session_context = loaded_sess
        except Exception:
            session_context = []
    inner_timers = []
    if inner_path.exists():
        try:
            loaded_inner = json.loads(inner_path.read_text(encoding='utf-8'))
            if isinstance(loaded_inner, list):
                inner_timers = loaded_inner
        except Exception:
            inner_timers = []
    hb_sec = max(60, int(os.environ.get('K185_HEARTBEAT_SECONDS', meta.get('heartbeatSeconds', 300))))

    model_complete = model_completer(model_url, model_name, model_key)
    pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix='k185-model')
    fut = None
    web_fut = None
    shell_fut = None
    pending_chats = []
    K185_MAX_CALLS_PER_HOUR = max(10, int(os.environ.get('K185_MAX_CALLS_PER_HOUR', '1200')))
    call_times = list(meta.get('callTimes', []))

    def write_status(st):
        atomic_write(status_path, json.dumps(st, ensure_ascii=False) + '\n')

    def write_meta(next_hb):
        meta['callTimes'] = call_times
        atomic_write(meta_path, json.dumps({'heartbeatSeconds': hb_sec, 'nextHbAt': next_hb, 'callTimes': call_times}, ensure_ascii=False))

    def k185_req(payload):
        body = b'!k185 ' + json.dumps(payload, ensure_ascii=False).encode('utf-8')
        raw = pipe_request(pipe_lock, child, body, limit=2097152)
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else {'ok': False, 'error': 'bad worker reply'}

    def absorb(obj):
        if 'memory' in obj:
            atomic_write(mem_path, obj['memory'])
        if 'craftJournal' in obj:
            atomic_write(journal_path, json.dumps(obj['craftJournal'], ensure_ascii=False))
        if 'jsState' in obj:
            atomic_write(js_path, json.dumps(obj['jsState'], ensure_ascii=False))
        if 'directState' in obj:
            atomic_write(ds_path, json.dumps(obj['directState'], ensure_ascii=False))
        if isinstance(obj.get('sessionContext'), list):
            atomic_write(sess_path, json.dumps(obj['sessionContext'], ensure_ascii=False))
        if isinstance(obj.get('innerTimers'), list):
            atomic_write(inner_path, json.dumps(obj['innerTimers'], ensure_ascii=False))
        if obj.get('status'):
            write_status(obj['status'])
        if 'nextHbAt' in obj:
            meta['nextHbAt'] = obj['nextHbAt']
            write_meta(obj['nextHbAt'])

    try:
        init_res = k185_req({'type': 'init', 'memory': memory, 'craftJournal': craft_journal, 'jsState': js_state, 'directState': ds_state,
                             'sessionContext': session_context, 'innerTimers': inner_timers,
                             'heartbeatSeconds': hb_sec, 'nextHbAt': meta.get('nextHbAt')})
        absorb(init_res)
        print('k185 native worker initialized inside room', flush=True)
    except Exception as e:
        write_status({'agent': 'k185', 'status': 'error', 'step': 0,
                      'detail': 'init failed: ' + type(e).__name__, 'updatedAt': time.strftime('%Y-%m-%d %H:%M:%S')})
        return

    def addressed_for_k185(chunk_bytes):
        text = chunk_bytes.decode('utf-8', 'replace') if isinstance(chunk_bytes, bytes) else str(chunk_bytes)
        parts = _re.split(r'(?m)(?=^\*\*[^*\n]+:\*\*)', text)
        out = []
        for part in parts:
            s = part.strip()
            if not s or s.startswith('**kimi185:**') or s.startswith('**reflexia:**'):
                continue
            # `went:` lines reach k185 unless explicitly addressed to another speaker
            # (e.g. @dot / @astra) without mentioning k185 — avoids waking her on peer chat.
            addressed_elsewhere = bool(_re.search(r'@(dot|astra|gpt|grok|glm|qwen)\b', s, _re.I))
            if _re.search(r'k185|kimi185', s, _re.I) or (s.startswith('**went:**') and not addressed_elsewhere):
                out.append(s[:3500])
        return '\n'.join(out)

    def moonshot_fallback(u):
        r = web_fetch(u)
        return {'ok': True, 'url': u, 'markdown': r.get('text', ''), 'viaFallback': True} if r.get('ok') else {'ok': False, 'error': 'fetch failed'}

    pending_delivery = None  # payload to deliver to worker; NEVER dropped until acked
    last_err_log = [0.0]

    while child.poll() is None:
        try:
            # Always deliver a completed model/web result before polling/ticking.
            if pending_delivery is None:
                if shell_fut is not None and shell_fut.done():
                    try:
                        sres = shell_fut.result()
                    except Exception as e:
                        sres = {'ok': False, 'exitCode': -1, 'error': (type(e).__name__ + ': ' + str(e)[:150])}
                    shell_fut = None
                    pending_delivery = {'type': 'shell_result', 'result': sres}
                elif web_fut is not None and web_fut.done():
                    try:
                        wres = web_fut.result()
                    except Exception as e:
                        wres = {'ok': False, 'error': (type(e).__name__ + ': ' + str(e)[:160])}
                    web_fut = None
                    pending_delivery = {'type': 'web_result', 'result': wres}
                elif fut is not None and fut.done():
                    try:
                        payload = {'type': 'model_result', 'text': fut.result()}
                    except Exception as e:
                        print('k185 model error detail:', type(e).__name__, str(e)[:250], flush=True)
                        payload = {'type': 'model_error', 'error': (type(e).__name__ + ': ' + str(e)[:150])}
                    fut = None
                    pending_delivery = payload

            if pending_delivery is not None:
                # Only clear pending_delivery AFTER worker acknowledged via k185_req returning.
                res = k185_req(pending_delivery)
                absorb(res)
                pending_delivery = None
            elif fut is None and web_fut is None and shell_fut is None:
                chunks = []
                try:
                    chunks.append(inbox_q.get(timeout=0.3))
                except queue.Empty:
                    pass
                while True:
                    try:
                        chunks.append(inbox_q.get_nowait())
                    except queue.Empty:
                        break
                new_chat = '\n'.join(filter(None, (addressed_for_k185(c) for c in chunks)))
                if new_chat:
                    pending_chats.append(new_chat)
                chat_text = '\n'.join(pending_chats)[:3500]
                res = k185_req({'type': 'tick', 'chat': chat_text})
                absorb(res)
                # Keep pending_chats until worker accepts them (not when k185_req threw,
                # not while busy without mid-turn absorption). Native k185.js absorbs
                # chat into live turn.messages and returns acceptedChat:true.
                if not res.get('busy') or res.get('acceptedChat'):
                    pending_chats.clear()
                if res.get('busy'):
                    time.sleep(0.5)
            else:
                time.sleep(0.25)
                continue

            post = res.get('chatPost')
            if isinstance(post, str) and post.startswith('**kimi185:**') and len(post) <= 4200:
                try:
                    st_c, _, _, _ = curl_https(chat_url, 'X-Room-Token', chat_token, (post + '\n').encode('utf-8'))
                    if st_c not in (200, 201, 204):
                        print('k185 chat post HTTP status:', st_c, flush=True)
                except Exception as e:
                    print('k185 chat post exception:', type(e).__name__, str(e)[:150], flush=True)
            elif isinstance(post, str) and post.startswith('**kimi185:**'):
                print('k185 chat post skipped over length limit:', len(post), flush=True)

            sc = res.get('shellCall')
            if shell_fut is None and web_fut is None and fut is None and isinstance(sc, dict) and isinstance(sc.get('cmd'), str):
                shell_fut = pool.submit(run_shell_in_body, sc['cmd'], sc.get('timeoutSeconds'))
                continue

            wc = res.get('webCall')
            if shell_fut is None and web_fut is None and fut is None and isinstance(wc, dict):
                if wc.get('kind') == 'search':
                    web_fut = pool.submit(moonshot_search, wc.get('query', ''), model_key, model_url)
                elif wc.get('kind') == 'usage':
                    web_fut = pool.submit(kimi_usage_fetch, model_url, model_key)
                else:
                    web_fut = pool.submit(lambda u: (lambda r: r if r.get('ok') else moonshot_fallback(u))(moonshot_fetch(u, model_key, model_url)), wc.get('url', ''))
                continue

            mc = res.get('modelCall')
            if fut is None and web_fut is None and shell_fut is None and isinstance(mc, dict) and isinstance(mc.get('messages'), list):
                now_t = time.time()
                call_times[:] = [t for t in call_times if now_t - t < 3600]
                if len(call_times) >= K185_MAX_CALLS_PER_HOUR:
                    write_status({'agent': 'k185', 'status': 'budget-paused', 'step': 0,
                                  'placement': 'native worker_threads inside reflexia-room',
                                  'detail': 'hourly model call cap reached',
                                  'updatedAt': time.strftime('%Y-%m-%d %H:%M:%S')})
                    cancel_res = k185_req({'type': 'model_error', 'error': 'hourly call budget reached'})
                    absorb(cancel_res)
                else:
                    call_times.append(now_t)
                    write_meta(mc.get('nextHbAt', meta.get('nextHbAt')))
                    fut = pool.submit(model_complete, mc['messages'], int(mc.get('maxTokens', 12000)))
        except Exception as e:
            now_l = time.time()
            if now_l - last_err_log[0] > 10:
                last_err_log[0] = now_l
                print('k185 driver loop error:', type(e).__name__, str(e)[:200], flush=True)
            time.sleep(1.0)
    try:
        pool.shutdown(wait=False, cancel_futures=True)
    except TypeError:
        # Python 3.8 hosts lack cancel_futures kwarg (added in 3.9).
        pool.shutdown(wait=False)


def run_bridge_loop(chat, child, seats, craft_seats, pipe_lock=None, journal_path=None, k185_inbox=None):
    pipe_lock = pipe_lock or threading.Lock()
    if json.loads(pipe_request(pipe_lock, child, b'Status'))['phase'] != 'ready':
        raise RuntimeError('Unexpected room state')
    replay_journal(child, pipe_lock, journal_path)
    while chat.exchange():
        pass
    print('Listening at offset', chat.offset, flush=True)
    while child.poll() is None:
        chunk = chat.exchange()
        if k185_inbox is not None and chunk:
            k185_inbox.put(chunk)
        for seat, body in chat3.commands(chunk, seats):
            if COMMAND.fullmatch(body):
                chat.exchange(pipe_request(pipe_lock, child, body))
        for line in chunk.splitlines():
            m = CRAFT_MARKER.fullmatch(line)
            if not m:
                continue
            label = m[1].decode()
            body = m[2]
            if label not in craft_seats or label == 'reflexia' or len(body) > 12000:
                continue
            obj = execute_craft_pipe(child, pipe_lock, journal_path, body)
            single = json.dumps(obj, separators=(',', ':'), ensure_ascii=False)
            if len(single) > 1800:
                single = json.dumps({'ok': bool(obj.get('ok')), 'truncated': True,
                                     'head': single[:1500]}, ensure_ascii=False)
            chat.exchange('Craft | ' + single)
        time.sleep(2)
    raise RuntimeError('Room process stopped')


def main():
    chat = CurlChat()
    seats = {s.strip() for s in os.getenv('REFLEXIA_SEATS', 'astra,gpt,went,kimi,viktor').split(',')}
    craft_seats = {s.strip() for s in os.getenv('CRAFT_SEATS', 'astra,went,viktor').split(',') if s.strip()}
    route_token = os.environ.get('CRAFT_ROUTE_TOKEN', '')
    pipe_lock = threading.Lock()
    child = subprocess.Popen(
        ['docker', 'compose', 'run', '--rm', '-T', '--name', 'reflexia-room', 'room'],
        cwd=os.path.dirname(os.path.abspath(__file__)), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        bufsize=0,
        env={k: v for k, v in os.environ.items() if not k.startswith(('CHAT3_', 'KIMI_', 'CRAFT_', 'MODEL_'))})
    journal_path = os.environ.get('CRAFT_JOURNAL_PATH') or os.path.join(os.environ.get('K185_STATE_DIR', './k185-state'), 'craft-journal.jsonl')
    os.makedirs(os.environ.get('K185_STATE_DIR', './k185-state'), exist_ok=True)
    invoke_token = os.environ.get('CRAFT_INVOKE_TOKEN', '')
    httpd = start_route_server(child, pipe_lock, route_token, invoke_token=invoke_token, journal_path=journal_path, chat_token=os.environ.get('CHAT3_TOKEN', ''))
    k185_inbox = None
    model_url = os.environ.get('MODEL_CHAT_URL', '')
    model_name = os.environ.get('MODEL_NAME', '')
    model_key = os.environ.get('MODEL_API_KEY', '')
    if model_url and model_name and model_key:
        k185_inbox = queue.Queue()
        state_dir = os.environ.get('K185_STATE_DIR', './k185-state')
        threading.Thread(target=start_k185_driver,
            args=(child, pipe_lock, (chat.url.geturl() if hasattr(chat.url, 'geturl') else str(chat.url)), chat.key, state_dir, model_url, model_name, model_key, k185_inbox),
            name='k185-driver', daemon=True).start()
    try:
        run_bridge_loop(chat, child, seats, craft_seats, pipe_lock, journal_path, k185_inbox=k185_inbox)
    except KeyboardInterrupt:
        pass
    finally:
        httpd.shutdown()
        httpd.server_close()
        child.stdin.close()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.terminate()
            child.wait(timeout=5)


if __name__ == '__main__':
    main()
