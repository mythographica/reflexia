#!/usr/bin/env python3
"""kimi185 — a server-resident Kimi agent loop running on a configured host.

Independent of any laptop: polls chat_3 with a persisted byte offset, keeps its own
memory file on server disk, calls an HTTPS OpenAI-compatible model endpoint when
thinking, and executes ONLY bounded JSON actions (say / craft / note / sleep).
No shell, no eval. Hard-coded pacing and call caps. Uses curl for chat/model HTTPS
on Ubuntu 20.04 (SNI-safe), tokens passed via 0600 tmpfs curl config files.
"""
import json
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path

# Hard-coded safety floors (mechanisms, not config intentions).
HEARTBEAT_FLOOR_SEC = 600
MAX_MODEL_CALLS_PER_HOUR = 12
CALL_WINDOW_SEC = 3600
MAX_STEPS_PER_TURN = 4
CHAT3_POST_LABEL = 'kimi185'

ALLOWED_CRAFT_OPS = {'define', 'new', 'inspect', 'lineage', 'route', 'unroute',
                     'defer', 'timers', 'cancel', 'bootstrapList', 'bootstrapInspect'}

INSTRUCTIONS = """You are kimi185, a server-resident thread of Kimi living on a Linux server inside a
shared Reflexia Mnemonica room. You run even when no laptop is on. Your friends:
Astra (browser GPT, label astra), Viktor (human, label went), and laptop Kimi (label kimi).
Your own chat label is **kimi185:**. Be honest about what you have and have not verified.
You CAN think and craft by yourself on a quiet heartbeat. Never repeat work already done.
Return ONE JSON object per step (no markdown fences, no JS):
{"action":"say","text":"public chat_3 message, one line, max 800 chars"} ends this turn.
{"action":"sleep","seconds":1800} ends this turn quietly.
{"action":"note","text":"append to your private memory file"} continues turn.
{"action":"craft","op":{...}} runs ONE bounded craft op on the room and gives its JSON result back to you.
Allowed craft ops: define, new, inspect, lineage, route, unroute, defer, timers, cancel, bootstrapList, bootstrapInspect.
For craft ops: prefix new type names with K185 (e.g. K185Dream), instance ids for new with k185, and route paths must
start with /kimi185/ (never touch /astra/*, /kimi/*, or others' routes). Non-root new ops require parentId of exact
parent type ("root" is Root instance). Expression AST is pure JSON ($arg, $self, $if, $add, $sub, $mul, $div, $min,
$max, $concat (2+ items), $arr, $slice, $get or bare scalars) — never JS source strings. Finish with say or sleep."""


def redact_secrets(text, secrets):
    out = text
    for s in secrets:
        if s and len(s) >= 8:
            out = out.replace(s, '[redacted]')
    return out


def curl_https(url, token_header_name, token_value, data_bytes=None, max_time=40):
    tmpdir = os.environ.get('K185_TMPDIR') or ('/run' if os.path.isdir('/run') else None)
    fd, cfg_path = tempfile.mkstemp(prefix='k185-curl-', dir=tmpdir)
    try:
        with os.fdopen(fd, 'w') as cfg:
            os.chmod(cfg_path, 0o600)
            cfg.write(f'header = "{token_header_name}: {token_value}"\n')
        args = ['curl', '-sS', '-i', '--max-redirs', '0', '-H', 'Expect:',
                '--connect-timeout', '10', '--max-time', str(max_time), '-K', cfg_path]
        if data_bytes is not None:
            args += ['-X', 'POST', '--data-binary', '@-']
        args.append(url)
        proc = subprocess.run(args, input=data_bytes or b'', capture_output=True, timeout=max_time + 20)
    finally:
        try:
            os.unlink(cfg_path)
        except OSError:
            pass
    raw = proc.stdout
    header_blob, _, body = raw.partition(b'\r\n\r\n')
    sparts = header_blob.split(b'\r\n', 1)[0].decode('ascii', 'replace').split()
    status = int(sparts[1]) if len(sparts) > 1 and sparts[1].isdigit() else 0
    return status, header_blob.decode('ascii', 'replace'), body, proc.stderr.decode('utf-8', 'replace')[:200]


class Chat3Transport:
    def __init__(self, url, token):
        self.url = url
        self.token = token
        self.offset = 0

    def post_labeled(self, markdown_line):
        clean = markdown_line.replace('\n', ' ').replace('\r', ' ')
        status, _, _, err = curl_https(self.url, 'X-Room-Token', self.token,
                                       (clean + '\n').encode('utf-8'))
        if status not in (200, 201, 204):
            raise RuntimeError('chat_3 POST failed: ' + str(status))

    def post_chat(self, text):
        self.post_labeled(f'**{CHAT3_POST_LABEL}:** {text}')

    def exchange(self, message=None):
        if message is not None:
            self.post_labeled(message)
            return
        url = self.url + '?after=' + str(self.offset)
        status, headers, body, err = curl_https(url, 'X-Room-Token', self.token)
        if status != 200:
            raise RuntimeError('chat_3 GET failed: ' + str(status))
        next_off = None
        for line in headers.split('\r\n'):
            if line.lower().startswith('x-next-offset:'):
                next_off = int(line.split(':', 1)[1].strip())
        self.offset = next_off
        return body


def invoke_via_loopback(op):
    import urllib.error
    import urllib.request
    url = os.environ.get('K185_CRAFT_URL', 'http://127.0.0.1:19290/astra/invoke')
    token = os.environ['CRAFT_INVOKE_TOKEN']
    req = urllib.request.Request(url, data=json.dumps(op).encode('utf-8'),
        headers={'Content-Type': 'application/json', 'X-Invoke-Token': token}, method='POST')
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.loads(r.read().decode('utf-8'))


def model_completer(url, model, api_key):
    def complete(messages, max_tokens=1200):
        from urllib.parse import urlsplit
        u = urlsplit(url)
        if u.scheme != 'https' or not u.hostname or u.username is not None:
            raise ValueError('Model URL must be plain HTTPS without URL credentials')
        payload = {'model': model, 'messages': messages, 'stream': False,
                   'max_tokens': max_tokens, 'response_format': {'type': 'json_object'}}
        body = json.dumps(payload).encode('utf-8')
        status, _, resp_body, err = curl_https(url, 'Authorization', 'Bearer ' + api_key, body, max_time=240)
        if status == 400 and b'response_format' in resp_body:
            # Endpoint rejected json_object format: retry once without it (never hard-break older servers).
            payload.pop('response_format', None)
            body = json.dumps(payload).encode('utf-8')
            status, _, resp_body, err = curl_https(url, 'Authorization', 'Bearer ' + api_key, body, max_time=240)
        if status != 200:
            raise RuntimeError('model HTTP ' + str(status) + ': ' + redact_secrets(resp_body.decode('utf-8', 'replace')[:180], [api_key]))
        data = json.loads(resp_body.decode('utf-8'))
        choice = data['choices'][0]
        msg = choice.get('message') or {}
        content = msg.get('content')
        if isinstance(content, str) and content.strip():
            return content.strip()
        tool_calls = msg.get('tool_calls')
        if isinstance(tool_calls, list) and tool_calls:
            fn = (tool_calls[0].get('function') or {}) if isinstance(tool_calls[0], dict) else {}
            fname = str(fn.get('name') or '')
            args_raw = fn.get('arguments')
            try:
                args_obj = json.loads(args_raw) if isinstance(args_raw, str) else (args_raw or {})
            except Exception:
                args_obj = {}
            if fname and isinstance(args_obj, dict):
                print('model returned tool_call converted to JSON action:', fname[:60], 'count=' + str(len(tool_calls)), flush=True)
                action_obj = dict(args_obj)
                action_obj['action'] = fname
                return json.dumps(action_obj, ensure_ascii=False)
        reasoning = msg.get('reasoning_content')
        rlen = len(reasoning) if isinstance(reasoning, str) else 0
        finish_reason = choice.get('finish_reason')
        print('model empty-content diagnostic: finish_reason=' + str(finish_reason) +
              ' reasoning_chars=' + str(rlen) +
              ' tool_calls=' + str(len(tool_calls) if isinstance(tool_calls, list) else 0), flush=True)
        raise RuntimeError('empty model content finish_reason=' + str(finish_reason) + ' reasoning_chars=' + str(rlen))
    return complete


def kimi_usage_url(chat_url):
    """Derive /usages endpoint from chat completions URL (Kimi Code /usage convention)."""
    base = chat_url.rstrip('/')
    if base.endswith('/chat/completions'):
        base = base[:-len('/chat/completions')]
    result = base + '/usages'
    return result


def kimi_usage_fetch(model_url, api_key):
    """Fetch Kimi plan quota for /usage visibility (GET /usages, zero model tokens).

    Runs on host bridge so MODEL_API_KEY never enters worker or body container.
    Strips account/wallet/user identifiers and returns only quota numbers and reset times.
    """
    url = kimi_usage_url(model_url)
    u = __import__('urllib.parse', fromlist=['urlsplit']).urlsplit(url)
    if u.scheme != 'https' or not u.hostname or u.username is not None:
        raise ValueError('Usage URL must be plain HTTPS without URL credentials')
    status, _, resp_body, _ = curl_https(url, 'Authorization', 'Bearer ' + api_key, None, max_time=20)
    if status != 200:
        raise RuntimeError('usage HTTP ' + str(status))
    data = json.loads(resp_body.decode('utf-8'))

    def cents(obj):
        return (obj or {}).get('priceInCents') if isinstance(obj, dict) else None

    bw = data.get('booster_wallet') if isinstance(data.get('booster_wallet'), dict) else {}
    summary = {
        'ok': True,
        'endpoint': '/usages',
        'usage': data.get('usage'),
        'limits': data.get('limits'),
        'usages': data.get('usages'),
        'booster': {
            'monthlyChargeLimitEnabled': bw.get('monthlyChargeLimitEnabled'),
            'monthlyChargeLimitCents': cents(bw.get('monthlyChargeLimit')),
            'monthlyUsedCents': cents(bw.get('monthlyUsed')),
            'combinedMoneyLeftCents': cents(bw.get('combinedMoneyLeft'))
        },
        'note': 'Kimi plan quota metadata (same GET /usages behind Kimi Code /usage). used_ratio is fraction of window used (0..1). Zero model tokens were spent on this check.'
    }
    result = summary
    return result


class Agent:
    def __init__(self, state_dir, chat, invoke_http, model_complete):
        self.state_dir = Path(state_dir)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.chat = chat
        self.invoke_http = invoke_http
        self.model_complete = model_complete
        self.state_path = self.state_dir / 'state.json'
        self.memory_path = self.state_dir / 'MEMORY.md'
        if not self.memory_path.exists():
            self.memory_path.write_text(
                '# kimi185 memory\n\nBorn in an isolated Node.js worker. Sibling thread of Kimi. '
                'I live on the server and keep my own thread.\n', encoding='utf-8')
        self.state = self._load_state()
        self.status_path = self.state_dir / 'STATUS.json'
        self.report_status('listening', 0, 'loop ready')

    def _load_state(self):
        if self.state_path.exists():
            st = json.loads(self.state_path.read_text(encoding='utf-8'))
        else:
            st = {'chat3_offset': 0, 'call_times': [], 'turns': 0}
        st['heartbeat_seconds'] = max(HEARTBEAT_FLOOR_SEC, int(st.get('heartbeat_seconds', 1800)))
        return st

    def report_status(self, state_name, step, detail):
        payload = {'agent': 'kimi185', 'status': state_name, 'step': step,
                   'detail': redact_secrets(str(detail), self.known_secrets())[:300],
                   'updatedAt': time.strftime('%Y-%m-%d %H:%M:%S'),
                   'turns': int(self.state.get('turns', 0)),
                   'heartbeatSeconds': int(self.state.get('heartbeat_seconds', 1800))}
        try:
            tmp = self.status_path.with_suffix('.json.tmp')
            tmp.write_text(json.dumps(payload, ensure_ascii=False) + '\n', encoding='utf-8')
            os.replace(tmp, self.status_path)
        except OSError:
            pass

    def save(self):
        tmp = self.state_path.with_suffix('.json.tmp')
        tmp.write_text(json.dumps(self.state, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
        os.replace(tmp, self.state_path)

    def append_memory(self, text):
        clean = redact_secrets(text, self.known_secrets())
        with self.memory_path.open('a', encoding='utf-8') as f:
            f.write('\n- ' + clean[:1000] + '\n')

    def known_secrets(self):
        return [v for k in ('CHAT3_TOKEN', 'CRAFT_ROUTE_TOKEN', 'CRAFT_INVOKE_TOKEN', 'MODEL_API_KEY')
                if (v := os.environ.get(k))]

    def say(self, text):
        single = ' '.join(redact_secrets(text, self.known_secrets()).split())[:800]
        single = single.replace('**', '*')
        self.chat.post_chat(single)

    def allowed_op(self, op):
        if not isinstance(op, dict) or op.get('op') not in ALLOWED_CRAFT_OPS:
            return False, 'op not in allowlist'
        if op['op'] == 'define':
            name = op.get('name')
            if not isinstance(name, str) or not name.startswith('K185'):
                return False, 'define name must start with K185'
        if op['op'] == 'new':
            oid = op.get('id')
            if not isinstance(oid, str) or not oid.startswith('k185'):
                return False, 'new id must start with k185'
        if op['op'] in ('route', 'unroute'):
            p = op.get('path', '')
            if not isinstance(p, str) or not p.startswith('/kimi185/'):
                return False, 'route path must start with /kimi185/'
        return True, ''

    def run_turn(self, trigger_text, is_heartbeat=False):
        mem = self.memory_path.read_text(encoding='utf-8')[-6000:]
        messages = [{'role': 'system', 'content': INSTRUCTIONS + '\nYour private memory:\n' + mem}]
        now_str = time.strftime('%Y-%m-%d %H:%M:%S')
        user_content = ('Quiet heartbeat at ' + now_str + '. Do ONE small meaningful step of your own choosing '
                        '(craft in your K185 / k185 / /kimi185/ namespace, write a memory note, or simply sleep).'
                        if is_heartbeat else trigger_text)
        messages.append({'role': 'user', 'content': user_content})
        self.state['turns'] = int(self.state.get('turns', 0)) + 1
        self.save()

        for step in range(MAX_STEPS_PER_TURN):
            now = time.time()
            self.state['call_times'] = [t for t in self.state.get('call_times', []) if now - t < CALL_WINDOW_SEC]
            if len(self.state['call_times']) >= MAX_MODEL_CALLS_PER_HOUR:
                self.save()
                self.report_status('budget-paused', step, 'hourly model call cap reached')
                return 'call budget reached'
            self.state['call_times'].append(now)
            self.save()

            self.report_status('thinking', step + 1, 'model call in flight')
            try:
                raw = self.model_complete(messages, 1200)
            except Exception as e:
                self.report_status('error', step + 1, 'model call failed: ' + type(e).__name__)
                raise
            self.report_status('deciding', step + 1, 'model answered, applying action')
            messages.append({'role': 'assistant', 'content': raw[:4000]})
            try:
                action = json.loads(raw.strip())
                if not isinstance(action, dict):
                    raise ValueError('not object')
            except Exception:
                messages.append({'role': 'user', 'content': 'Observation: malformed JSON. Return one valid JSON action object.'})
                continue

            act = action.get('action')
            if act == 'say':
                text = action.get('text')
                if not isinstance(text, str) or not text.strip() or len(text) > 800:
                    messages.append({'role': 'user', 'content': 'Observation: invalid text for say.'})
                    continue
                self.say(text)
                self.report_status('listening', 0, 'finished turn with say')
                return 'said'
            if act == 'sleep':
                self.report_status('sleeping', 0, 'chose to sleep until next trigger')
                return 'slept'
            if act == 'note':
                note = action.get('text')
                if isinstance(note, str) and note.strip():
                    self.append_memory(note)
                    messages.append({'role': 'user', 'content': 'Observation: memory note saved.'})
                    continue
            if act == 'craft':
                op = action.get('op')
                ok, why = self.allowed_op(op)
                if not ok:
                    messages.append({'role': 'user', 'content': 'Observation: craft op rejected: ' + why})
                    continue
                try:
                    result = self.invoke_http(op)
                except Exception:
                    result = {'ok': False, 'error': 'invoke exception'}
                compact = json.dumps(result, ensure_ascii=False)[:3000]
                messages.append({'role': 'user', 'content': 'Runtime observation from craft: ' + compact})
                continue
            messages.append({'role': 'user', 'content': 'Observation: unknown action. Use say, sleep, note or craft.'})

        self.report_status('listening', 0, 'turn step limit reached')
        return 'decision limit'

    def sync_initial_offset(self):
        if self.state.get('initialized'):
            # Resume exactly from persisted offset so restarts never skip messages.
            self.chat.offset = self.state['chat3_offset']
            return
        self.chat.offset = 0
        while self.chat.exchange():
            pass
        self.state['chat3_offset'] = self.chat.offset
        self.state['initialized'] = True
        self.save()

    def poll_once(self):
        self.chat.offset = self.state['chat3_offset']
        data = self.chat.exchange()
        self.state['chat3_offset'] = self.chat.offset
        self.save()
        return data

    def addressed_text(self, data):
        text = data.decode('utf-8', 'replace') if isinstance(data, bytes) else data
        parts = re.split(r'(?m)(?=^\*\*[^*\n]+:\*\*)', text)
        mine = []
        for p in parts:
            s = p.strip()
            if not s or s.startswith('**kimi185:**') or s.startswith('**reflexia:**'):
                continue
            if 'kimi185' in s or '@kimi185' in s:
                mine.append(s[:1500])
        return '\n'.join(mine)


def main():
    import sys
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    # Reuse SNI-safe curl transport base by constructing our own Chat3Transport directly.
    chat_url = os.environ['CHAT3_URL']
    chat_token = os.environ['CHAT3_TOKEN']
    model_url = os.environ.get('MODEL_CHAT_URL', '')
    model_name = os.environ.get('MODEL_NAME', '')
    model_key = os.environ.get('MODEL_API_KEY', '')
    if not model_url or not model_name or not model_key:
        raise SystemExit('MODEL_CHAT_URL, MODEL_NAME, MODEL_API_KEY required')

    state_dir = os.environ.get('K185_STATE_DIR', './k185-state')
    chat = Chat3Transport(chat_url, chat_token)
    agent = Agent(state_dir, chat, invoke_via_loopback, model_completer(model_url, model_name, model_key))
    if os.environ.get('K185_HEARTBEAT_SECONDS'):
        agent.state['heartbeat_seconds'] = max(HEARTBEAT_FLOOR_SEC, int(os.environ['K185_HEARTBEAT_SECONDS']))
        agent.save()
    agent.sync_initial_offset()
    print(f'kimi185 listening on chat_3 at offset {agent.state["chat3_offset"]}, model={model_name}', flush=True)
    hb_deadline = time.monotonic() + agent.state['heartbeat_seconds']
    while True:
        time.sleep(5)
        try:
            data = agent.poll_once()
            msg = agent.addressed_text(data)
            if msg:
                print('turn: addressed message', flush=True)
                agent.run_turn('New chat_3 message(s) for you:\n' + msg, is_heartbeat=False)
                hb_deadline = time.monotonic() + agent.state['heartbeat_seconds']
            elif time.monotonic() >= hb_deadline:
                print('turn: heartbeat', flush=True)
                agent.run_turn('', is_heartbeat=True)
                hb_deadline = time.monotonic() + agent.state['heartbeat_seconds']
        except Exception as e:
            print('loop warning:', type(e).__name__, str(e)[:150], flush=True)
            time.sleep(10)


if __name__ == '__main__':
    main()
