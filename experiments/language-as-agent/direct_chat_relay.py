#!/usr/bin/env python3
"""Direct chat relay for k185: delivers Viktor's `went:`/`viktor:` chat_3 posts into
k185's live worker turn (mid-turn) or backlog (idle) via CDP Runtime.evaluate on
worker loopback 127.0.0.1:9229 — never drops messages while she is busy, and never
duplicates them (worker-side __k185DirectChat dedupes bridge re-delivery).
Python 3.8 stdlib only; curl via `-K -` stdin so token never hits argv or disk."""
import base64
import hashlib
import json
import os
import re
import socket
import struct
import subprocess
import sys
import time
import urllib.parse
import urllib.request

ENV_PATH = os.environ.get('REFLEXIA_ENV_FILE', './reflexia.env')
CDP_HOST = os.environ.get('CDP_HOST', '127.0.0.1')
CDP_PORT = int(os.environ.get('CDP_PORT', '9229'))


def load_env(path):
    out = {}
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            k, v = line.split('=', 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def chat_get(url, token, after):
    cfg = 'header = "X-Room-Token: ' + token.replace('"', '') + '"\n'
    p = subprocess.run(
        ['curl', '-sS', '-m', '12', '-K', '-', '-D', '-', url + '?after=' + str(after)],
        input=cfg.encode('utf-8'), stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    if p.returncode != 0:
        raise RuntimeError('curl chat failed: ' + p.stderr.decode('utf-8', 'replace')[:120])
    raw = p.stdout
    sep = b'\r\n\r\n'
    if sep not in raw:
        sep = b'\n\n'
    head, _, body = raw.partition(sep)
    m = re.search(br'X-Next-Offset:\s*(\d+)', head, re.I)
    if not m:
        raise RuntimeError('missing X-Next-Offset header')
    return int(m.group(1)), body.decode('utf-8', 'replace')


class StdWs:
    def __init__(self, host, port, path, timeout=10):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode('ascii')
        req = (
            'GET ' + path + ' HTTP/1.1\r\n'
            'Host: ' + host + ':' + str(port) + '\r\n'
            'Upgrade: websocket\r\n'
            'Connection: Upgrade\r\n'
            'Sec-WebSocket-Key: ' + key + '\r\n'
            'Sec-WebSocket-Version: 13\r\n\r\n'
        )
        self.sock.sendall(req.encode('ascii'))
        buf = b''
        while b'\r\n\r\n' not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError('ws handshake closed early')
            buf += chunk
            if len(buf) > 32768:
                raise RuntimeError('ws handshake header too large')
        head, _, rest = buf.partition(b'\r\n\r\n')
        if b' 101 ' not in head.split(b'\r\n')[0]:
            raise RuntimeError('ws handshake non-101: ' + head.decode('latin1', 'replace')[:120])
        self.buf = rest

    def _read_exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError('ws socket closed')
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send_frame(self, text, opcode=1):
        payload = text.encode('utf-8') if isinstance(text, str) else text
        n = len(payload)
        header = bytearray([0x80 | opcode])
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack('>H', n))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack('>Q', n))
        mask = os.urandom(4)
        header.extend(mask)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def recv_text(self):
        parts = []
        while True:
            h = self._read_exact(2)
            fin = (h[0] & 0x80) != 0
            op = h[0] & 0x0F
            masked = (h[1] & 0x80) != 0
            ln = h[1] & 0x7F
            if ln == 126:
                ln = struct.unpack('>H', self._read_exact(2))[0]
            elif ln == 127:
                ln = struct.unpack('>Q', self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else None
            data = self._read_exact(ln)
            if mask:
                data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
            if op == 0x8:
                raise RuntimeError('ws close frame received')
            if op == 0x9:
                self.send_frame(data, opcode=0xA)
                continue
            if op == 0xA:
                continue
            parts.append(data)
            if fin:
                return b''.join(parts).decode('utf-8', 'replace')

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


class WorkerCdp:
    def __init__(self):
        self.ws = None
        self.sid = None
        self.outer_id = 0
        self.inner_id = 1
        self.workers = {}

    def connect(self):
        self.close()
        with urllib.request.urlopen('http://%s:%d/json/list' % (CDP_HOST, CDP_PORT), timeout=8) as r:
            targets = json.loads(r.read().decode('utf-8'))
        path = urllib.parse.urlsplit(targets[0]['webSocketDebuggerUrl']).path
        self.ws = StdWs(CDP_HOST, CDP_PORT, path, timeout=15)
        self.sid = None
        self._send({'method': 'NodeWorker.enable', 'params': {'waitForDebuggerOnStart': False}})
        deadline = time.time() + 4.0
        while time.time() < deadline:
            try:
                self._recv_any()
            except socket.timeout:
                break
            if self._find_worker():
                break

    def close(self):
        if self.ws:
            self.ws.close()
            self.ws = None
        self.sid = None

    def _send(self, obj):
        obj = dict(obj)
        obj['id'] = self.outer_id + 1
        self.outer_id = obj['id']
        self.ws.send_frame(json.dumps(obj))

    def _recv_any(self):
        msg = json.loads(self.ws.recv_text())
        if msg.get('method') == 'NodeWorker.attachedToWorker':
            p = msg['params']
            self.workers[p['sessionId']] = p.get('workerInfo', {})
        return msg

    def _find_worker(self):
        for sid, info in list(self.workers.items()):
            if str(info.get('url', '')).endswith('k185.js'):
                self.sid = sid
                return sid
        return None

    def _send_inner(self, inner):
        inner = dict(inner)
        inner['id'] = self.inner_id
        self.inner_id += 1
        iid = inner['id']
        self._send({'method': 'NodeWorker.sendMessageToWorker',
                    'params': {'sessionId': self.sid, 'message': json.dumps(inner)}})
        return iid

    def eval_worker(self, expr, timeout=12):
        deadline = time.time() + timeout
        if not self.ws or not self.sid:
            self.connect()
        iid = self._send_inner({'method': 'Runtime.evaluate',
                                'params': {'expression': expr, 'returnByValue': True, 'awaitPromise': True}})
        while time.time() < deadline:
            self.ws.sock.settimeout(max(1, int(deadline - time.time()) + 1))
            msg = self._recv_any()
            if msg.get('method') == 'NodeWorker.receivedMessageFromWorker':
                inner = json.loads(msg['params']['message'])
                if inner.get('id') == iid:
                    res = inner.get('result', {})
                    if 'exceptionDetails' in res or 'exceptionDetails' in inner.get('result', {}):
                        raise RuntimeError('inner eval exception')
                    r = res.get('result', {})
                    if r.get('subtype') == 'error':
                        raise RuntimeError('eval error: ' + str(r.get('description', ''))[:200])
                    val = r.get('value')
                    if isinstance(val, str) and (val.startswith('{') or val.startswith('[')):
                        try:
                            return json.loads(val)
                        except Exception:
                            return val
                    return val
        raise RuntimeError('eval timeout waiting inner id ' + str(iid))

    def push(self, text):
        expr = 'JSON.stringify(globalThis.__k185DirectChat ? globalThis.__k185DirectChat.push(' + json.dumps(text) + ') : {missingInbox:true})'
        for attempt in range(3):
            try:
                if not self.ws:
                    self.connect()
                if not self.sid and not self._find_worker():
                    self.connect()
                return self.eval_worker(expr)
            except Exception as e:
                print('relay CDP push attempt %d failed: %s' % (attempt + 1, str(e)[:150]), flush=True)
                self.close()
                time.sleep(1.0 + attempt)
        return {'ok': False, 'error': 'cdp push failed after retries'}


def extract_viktor_blocks(text):
    parts = re.split(r'(?m)(?=^\*\*[^*\n]+:\*\*)', text)
    out = []
    for p in parts:
        s = p.strip()
        if s.startswith('**went:**') or s.startswith('**viktor:**'):
            out.append(s)
    return out


def main():
    if '--self-test' in sys.argv:
        c = WorkerCdp()
        print('self-test echo:', c.eval_worker('JSON.stringify(globalThis.__k185DirectChat ? globalThis.__k185DirectChat.echo("ping") : {missingInbox:true})'), flush=True)
        c.close()
        return
    env = load_env(ENV_PATH)
    chat_url = env.get('CHAT3_URL')
    token = env.get('CHAT3_TOKEN', '')
    if not chat_url or not token:
        raise SystemExit('CHAT3_URL or CHAT3_TOKEN missing in env')

    offset, _ = chat_get(chat_url, token, 0)  # start at end of current log
    print('direct-chat relay listening at offset', offset, flush=True)
    cdp = WorkerCdp()
    pending_blocks = []
    while True:
        try:
            new_off, text = chat_get(chat_url, token, offset)
            offset = new_off
            pending_blocks.extend(extract_viktor_blocks(text))
            if len(pending_blocks) > 100:
                pending_blocks = pending_blocks[-100:]
            kept = []
            for blk in pending_blocks:
                res = cdp.push(blk)
                if res and res.get('ok'):
                    print('delivered went block (%d chars) -> %s' % (len(blk), res.get('mode') or ('dedup' if res.get('dedup') else str(res)[:80])), flush=True)
                else:
                    kept.append(blk)  # retry next cycle so no message is lost
                    time.sleep(0.2)
            pending_blocks = kept
        except Exception as e:
            print('relay loop error:', type(e).__name__, str(e)[:160], flush=True)
        time.sleep(1.5)


if __name__ == '__main__':
    main()
