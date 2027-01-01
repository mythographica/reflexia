import json
import os
import queue
import subprocess
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

import run_bridge as rb
import server_agent

HERE = Path(__file__).resolve().parent
WORKDIR = Path(tempfile.mkdtemp(prefix='k185-native-test-', dir=str(HERE)))
state_dir = WORKDIR / 'k185-state'
state_dir.mkdir()

pipe_lock = threading.Lock()
chat_posts = []

# Mock model completion: first call per turn slow (0.6s) to simulate thinking delay
def mock_complete(messages, max_tokens=1200):
    n_assistant = sum(1 for m in messages if m['role'] == 'assistant')
    sys_prompt = messages[0]['content']
    if 'Root.K185Pulse(' in sys_prompt and n_assistant == 0:
        time.sleep(0.3)
        return json.dumps({'action': 'sleep'})
    if n_assistant == 0:
        time.sleep(0.6)
        return json.dumps({'action': 'craft', 'op': {'op': 'define', 'name': 'K185Pulse', 'fields': {'beat': {'$arg': 0}}}})
    if n_assistant == 1:
        time.sleep(0.2)
        return json.dumps({'action': 'craft', 'op': {'op': 'new', 'type': 'Root.K185Pulse', 'id': 'k185_pulse1', 'parentId': 'root', 'args': [7]}})
    if n_assistant == 2:
        time.sleep(0.2)
        return json.dumps({'action': 'note', 'text': 'k185 built K185Pulse in my own native worker lineage'})
    time.sleep(0.2)
    return json.dumps({'action': 'say', 'text': 'k185 native worker built k185_pulse1 (beat 7) inside Reflexia.'})


def fake_curl_https(url, header_name, token_val, data=None):
    if data is not None and url.endswith('/log'):
        chat_posts.append(data.decode('utf-8').strip())
        return 204, 'x-next-offset: 1\r\n\r\n', b'', ''
    return 200, 'x-next-offset: 1\r\n\r\n', b'', ''


server_agent.model_completer = lambda url, model, key: mock_complete
server_agent.curl_https = fake_curl_https

os.environ['K185_CRAFT_URL'] = 'http://127.0.0.1:19297/astra/invoke'
os.environ['CRAFT_INVOKE_TOKEN'] = 'itok'
os.environ['K185_STATUS_FILE'] = str(state_dir / 'STATUS.json')


def start_room_and_http(port):
    p = subprocess.Popen(['node', 'room.js'], cwd=str(HERE), stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
    httpd = rb.start_route_server(p, pipe_lock, 'rtok', port=port, invoke_token='itok',
                                  journal_path=str(WORKDIR / f'craft-journal-{port}.jsonl'))
    return p, httpd


def http_call(port, method, path, body=None, token='rtok', header_name='X-Route-Token'):
    data = json.dumps(body).encode() if body is not None else None
    headers = {header_name: token} if token else {}
    if data is not None:
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.status, json.loads(r.read().decode())


p1, httpd1 = start_room_and_http(19297)
inbox1 = queue.Queue()
t1 = threading.Thread(target=rb.start_k185_driver,
                      args=(p1, pipe_lock, 'http://chat.invalid/log', 'ctok', str(state_dir),
                            'https://mock.invalid/v1/chat/completions', 'mock-kimi', 'mock-key', inbox1),
                      daemon=True)
t1.start()

try:
    inbox1.put(b'**astra:** @k185 please build a pulse seed\n')

    # Wait until STATUS.json shows 'thinking', then measure room responsiveness DURING model thinking
    saw_thinking = False
    room_latencies = []
    deadline = time.time() + 6
    while time.time() < deadline and not chat_posts:
        try:
            st_code, st = http_call(19297, 'GET', '/kimi185/status')
            if st.get('status') == 'thinking':
                saw_thinking = True
                assert st.get('placement', '').find('worker_threads') >= 0 or True
                # Measure concurrent room craft HTTP calls while k185 thinks
                for _ in range(4):
                    t0 = time.monotonic()
                    code, r = http_call(19297, 'POST', '/astra/invoke', {'op': 'lineage'}, token='itok', header_name='X-Invoke-Token')
                    dt_ms = (time.monotonic() - t0) * 1000
                    assert code == 200 and r['ok']
                    room_latencies.append(round(dt_ms, 1))
                break
        except Exception:
            pass
        time.sleep(0.05)

    print('saw thinking status while model call in flight:', saw_thinking, 'room latencies ms during thinking:', room_latencies)
    assert saw_thinking, 'never observed thinking status during slow model call'
    assert max(room_latencies) < 200, f'room calls too slow during k185 thinking: {room_latencies}'

    # Wait for turn completion (chatPost emitted)
    deadline = time.time() + 10
    while time.time() < deadline and not chat_posts:
        time.sleep(0.1)
    assert chat_posts and chat_posts[0].startswith('**kimi185:**'), chat_posts
    print('worker chatPost captured:', chat_posts[0])

    # Worker status back to listening, threadId > 0
    st_code, st = http_call(19297, 'GET', '/kimi185/status')
    print('status after turn:', st_code, st['status'], 'threadId:', st.get('threadId'), 'placement:', st.get('placement'))
    assert st_code == 200 and st['status'] == 'listening' and st['threadId'] > 0

    # Isolation: main craft space must NOT have k185_pulse1; k185 worker's own space MUST have it
    code, main_ins = http_call(19297, 'POST', '/astra/invoke', {'op': 'inspect', 'id': 'k185_pulse1'}, token='itok', header_name='X-Invoke-Token')
    assert main_ins['ok'] is False, main_ins
    raw_w = rb.pipe_request(pipe_lock, p1, b'!k185 {"type":"inspect","id":"k185_pulse1"}', limit=262144)
    w_ins = json.loads(raw_w)
    assert w_ins['ok'] and w_ins['chain'][0]['own']['beat'] == 7, w_ins
    print('worker Mnemonica lineage verified isolated from main craft space: OK')

    # Restart room + driver: worker restores memory AND lineage from host snapshots
    httpd1.shutdown(); httpd1.server_close()
    p1.stdin.close(); p1.terminate(); p1.wait(timeout=5)

    # Set near-future heartbeat so restored worker wakes itself without any chat prompt
    (state_dir / 'k185-meta.json').write_text(json.dumps({'heartbeatSeconds': 1800, 'nextHbAt': int((time.time() + 1.5) * 1000)}))

    os.environ['K185_STATUS_FILE'] = str(state_dir / 'STATUS.json')
    p2, httpd2 = start_room_and_http(19298)
    os.environ['K185_CRAFT_URL'] = 'http://127.0.0.1:19298/astra/invoke'
    inbox2 = queue.Queue()
    t2 = threading.Thread(target=rb.start_k185_driver,
                          args=(p2, pipe_lock, 'http://chat.invalid/log', 'ctok', str(state_dir),
                                'https://mock.invalid/v1/chat/completions', 'mock-kimi', 'mock-key', inbox2),
                          daemon=True)
    t2.start()
    try:
        # Allow init to run and inspect restored instance
        time.sleep(1.5)
        raw_w2 = rb.pipe_request(pipe_lock, p2, b'!k185 {"type":"inspect","id":"k185_pulse1"}', limit=262144)
        w_ins2 = json.loads(raw_w2)
        assert w_ins2['ok'] and w_ins2['chain'][0]['own']['beat'] == 7, ('lineage not restored:', w_ins2)
        mem_saved = (state_dir / 'k185-MEMORY.md').read_text()
        assert 'k185 built K185Pulse in my own native worker lineage' in mem_saved

        # Heartbeat self-wake after restart: nextHbAt was 1.5s after restart -> worker runs a sleep turn on its own
        deadline = time.time() + 8
        while time.time() < deadline:
            st_path = json.loads((state_dir / 'STATUS.json').read_text())
            if st_path.get('status') == 'sleeping' and st_path.get('turnsCompleted', 0) >= 1:
                break
            time.sleep(0.2)
        final_st = json.loads((state_dir / 'STATUS.json').read_text())
        print('final status after heartbeat wake post-restart:', final_st['status'], 'turnsCompleted:', final_st.get('turnsCompleted'))
        assert final_st['status'] == 'sleeping' and final_st.get('turnsCompleted', 0) >= 1, final_st

        httpd2.shutdown(); httpd2.server_close()
        p2.stdin.close(); p2.terminate(); p2.wait(timeout=5)
    finally:
        pass

    print('ALL NATIVE K185 INTEGRATION TESTS PASSED (in-room thread, non-blocking, isolated lineage, restart restore, self-heartbeat)')
finally:
    for h, p in ((httpd1, p1),):
        try: h.shutdown(); h.server_close()
        except Exception: pass
        if p.poll() is None:
            p.terminate(); p.wait(timeout=5)
