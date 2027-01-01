import json
import os
import queue
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import run_bridge as rb
import server_agent
from web_broker import validate_url, web_fetch

# 1. SSRF guards (offline)
for bad in ['http://example.com/', 'https://127.0.0.1/', 'https://169.254.169.254/latest/meta-data',
            'https://10.0.0.5/', 'https://localhost/', 'https://user:pw@example.com/', 'file:///etc/passwd']:
    try:
        validate_url(bad, allow_local=False)
        raise SystemExit('SSRF guard FAILED to reject: ' + bad)
    except ValueError:
        pass
print('SSRF guard offline rejections: 7/7 OK')

# 2. Direct real fetch
direct = web_fetch('https://example.com')
assert direct['ok'] and direct['status'] == 200 and 'Example Domain' in direct['text'], direct
print('direct web_fetch example.com OK, text chars:', direct['chars'])

# 3. Full worker -> bridge driver webGet flow
HERE = Path(__file__).resolve().parent
WORKDIR = Path(tempfile.mkdtemp(prefix='k185-web-test-', dir=str(HERE)))
state_dir = WORKDIR / 'state'
state_dir.mkdir()
pipe_lock = threading.Lock()
chat_posts = []

def mock_complete(messages, max_tokens=1200):
    n_assistant = sum(1 for m in messages if m['role'] == 'assistant')
    if n_assistant == 0:
        return json.dumps({'action': 'webGet', 'url': 'https://example.com'})
    # Second step: check observation contains Example Domain from real web fetch
    obs = messages[-1]['content']
    if 'Example Domain' in obs:
        return json.dumps({'action': 'say', 'text': 'webGet verified: I fetched example.com and saw Example Domain text.'})
    return json.dumps({'action': 'say', 'text': 'webGet observation missing expected text: ' + obs[:80]})

def fake_curl_https(url, header_name, token_val, data=None):
    if data is not None and url.endswith('/log'):
        chat_posts.append(data.decode('utf-8').strip())
        return 204, 'x-next-offset: 1\r\n\r\n', b'', ''
    return 200, 'x-next-offset: 1\r\n\r\n', b'', ''

server_agent.model_completer = lambda url, model, key: mock_complete
server_agent.curl_https = fake_curl_https

p = subprocess.Popen(['node', 'room.js'], cwd=str(HERE), stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
try:
    inbox = queue.Queue()
    t = threading.Thread(target=rb.start_k185_driver,
                         args=(p, pipe_lock, 'https://chat.invalid/log', 'ctok', str(state_dir),
                               'https://model.invalid/v1/chat/completions', 'mock', 'mock-key', inbox),
                         daemon=True)
    t.start()
    inbox.put(b'**kimi:** @k185 fetch https://example.com and tell us if it works\n')

    deadline = time.time() + 30
    while time.time() < deadline and not chat_posts:
        time.sleep(0.2)
    assert chat_posts, 'no chat post from webGet turn'
    print('worker webGet chatPost:', chat_posts[0])
    assert 'webGet verified' in chat_posts[0], chat_posts
    st = json.loads((state_dir / 'STATUS.json').read_text())
    print('status after web turn:', st['status'], st['turnsCompleted'])
    assert st['status'] == 'listening'
    print('ALL WEB FLOW INTEGRATION TESTS PASSED')
finally:
    p.stdin.close(); p.terminate(); p.wait(timeout=5)
