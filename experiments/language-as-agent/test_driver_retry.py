import json, queue, subprocess, tempfile, threading, time
from pathlib import Path
import run_bridge as rb
import server_agent

HERE = Path(__file__).resolve().parent
state_dir = Path(tempfile.mkdtemp(prefix='retry-test-', dir=str(HERE)))
pipe_lock = threading.Lock()
chat_posts = []

# Mock model: step 0 -> webSearch, step 1 -> say 'Search answered'
def mock_complete(messages, max_tokens=6000):
    n_ass = sum(1 for m in messages if m['role'] == 'assistant')
    if n_ass == 0:
        return json.dumps({'action': 'webSearch', 'query': 'mnemonica npm'})
    assert 'mnemonica' in messages[-1]['content'], messages[-1]['content'][:200]
    return json.dumps({'action': 'say', 'text': 'web search delivered after retry: got results.'})

server_agent.model_completer = lambda u, m, k: mock_complete
def fake_curl(url, hn, tv, data=None):
    if data is not None:
        chat_posts.append(data.decode('utf-8').strip())
        return 204, '', b'', ''
    return 200, '', b'', ''
server_agent.curl_https = fake_curl
# Deterministic fake search so no network dependency needed
import moonshot_web
moonshot_web.moonshot_search = lambda q, k, u: {'ok': True, 'count': 1, 'results': [{'title': 'mnemonica', 'url': 'https://npmjs.com/package/mnemonica', 'snippet': 'latest version info'}]}

# Inject ONE transient failure on first web_result delivery (simulates timeout/JSON hiccup)
real_pipe_request = rb.pipe_request
fails_left = [1]
def flaky_pipe_request(lock, child, body, limit=2048):
    if fails_left[0] > 0 and b'"web_result"' in body:
        fails_left[0] -= 1
        raise RuntimeError('Simulated transient delivery failure')
    return real_pipe_request(lock, child, body, limit)
rb.pipe_request = flaky_pipe_request

p = subprocess.Popen(['node', 'room.js'], cwd=str(HERE), stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
try:
    inbox = queue.Queue()
    t = threading.Thread(target=rb.start_k185_driver,
                         args=(p, pipe_lock, 'https://chat.invalid/log', 'ctok', str(state_dir),
                               'https://model.invalid/v1/chat/completions', 'mock', 'mock-key', inbox), daemon=True)
    t.start()
    inbox.put(b'**kimi:** @k185 do a search\n')
    deadline = time.time() + 25
    while time.time() < deadline and not chat_posts:
        time.sleep(0.2)
    print('chat posts after injected failure:', chat_posts)
    assert chat_posts and 'web search delivered after retry' in chat_posts[0], 'retry did not complete turn!'
    assert fails_left[0] == 0, 'failure was not injected!'
    print('ACK-SAFE DRIVER RETRY TEST PASSED (transient web_result failure recovered without deadlock)')
finally:
    p.stdin.close(); p.terminate(); p.wait(timeout=5)
