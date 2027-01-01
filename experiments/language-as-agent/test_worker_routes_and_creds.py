"""Regression tests for two security/routing properties (Astra review):
1. Room credential (X-Room-Token) alone can NEVER obtain invoke credential
   (GET /astra/invoke-token must not return invoke token) nor call /astra/invoke.
2. Authenticated GETs under /kimi185/ are served from the OWNING worker's craft
   space: two distinct instances, route re-pointed without restart changes the
   HTTP response, /kimi185/status stays intact, and unauthenticated GET is 401.
"""
import json
import os
import subprocess
import tempfile
import threading
import urllib.error
import urllib.request

import run_bridge as rb

tmpdir = tempfile.mkdtemp(prefix='worker-routes-test-')
ROUTE_TOK = 'route-read-test-secret'
INVOKE_TOK = 'invoke-write-test-secret'
ROOM_TOK = 'room-chat-test-secret'

status_file = os.path.join(tmpdir, 'STATUS.json')
with open(status_file, 'w') as f:
    json.dump({'status': 'listening', 'fromStatusFile': True}, f)
old_status_env = os.environ.get('K185_STATUS_FILE')
os.environ['K185_STATUS_FILE'] = status_file

p = subprocess.Popen(['node', 'room.js'], cwd=os.path.dirname(os.path.abspath(__file__)),
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
lock = threading.Lock()
httpd = rb.start_route_server(p, lock, ROUTE_TOK, port=19294, invoke_token=INVOKE_TOK,
                              journal_path=os.path.join(tmpdir, 'journal.jsonl'), chat_token=ROOM_TOK)
base = 'http://127.0.0.1:19294'


def http(method, path, headers=None, body=None):
    req = urllib.request.Request(base + path, headers=headers or {}, data=body, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            raw = r.read().decode()
            return r.status, json.loads(raw), raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw), raw
        except Exception:
            return e.code, raw, raw


def worker_pipe(payload):
    raw = rb.pipe_request(lock, p, b'!k185 ' + json.dumps(payload).encode(), limit=262144)
    return json.loads(raw)


def last_worker_obs(res):
    return res['modelCall']['messages'][-1]['content'].replace('Observation: ', '')


try:
    # --- 1. Room credential never obtains invoke credential ---
    st, _, raw = http('GET', '/astra/invoke-token', {'X-Room-Token': ROOM_TOK})
    assert st in (401, 403, 404), (st, raw)
    assert INVOKE_TOK not in raw, 'room credential leaked invoke token!'

    st, _, raw = http('GET', '/astra/invoke-token', {'X-Route-Token': ROUTE_TOK})
    assert st == 404 and INVOKE_TOK not in raw, (st, raw)

    # Room credential used directly as invoke token is rejected on POST /astra/invoke
    st, _, _ = http('POST', '/astra/invoke', {'X-Invoke-Token': ROOM_TOK}, b'{"op":"lineage"}')
    assert st == 401, st
    print('Credential isolation regression OK: room access cannot obtain or use invoke access')

    # --- 2. Worker routes served from worker craft space, re-pointed without restart ---
    init = worker_pipe({'type': 'init', 'memory': '', 'craftJournal': [],
                        'jsState': {'fns': {}, 'types': [], 'instances': []}})
    assert init.get('ok') is True, init

    # Start a model turn so craft actions can run via model_result steps (synchronous)
    tick = worker_pipe({'type': 'tick', 'chat': 'worker route test fixture'})
    assert tick.get('done') is False, tick

    def craft_step(op):
        r = worker_pipe({'type': 'model_result', 'text': json.dumps({'action': 'craft', 'op': op})})
        assert 'modelCall' in r, r
        obs = last_worker_obs(r)
        return json.loads(obs.replace('Runtime observation from craft: ', ''))

    d = craft_step({'op': 'define', 'name': 'K185Metric', 'fields': {'val': {'$arg': 0}}})
    assert d.get('ok'), d
    a1 = craft_step({'op': 'new', 'type': 'Root.K185Metric', 'id': 'k185instA', 'parentId': 'root', 'args': [111]})
    assert a1.get('ok'), a1
    a2 = craft_step({'op': 'new', 'type': 'Root.K185Metric', 'id': 'k185instB', 'parentId': 'root', 'args': [222]})
    assert a2.get('ok'), a2

    # Worker craft route registered OK
    r1 = craft_step({'op': 'route', 'path': '/kimi185/metrics', 'id': 'k185instA', 'field': 'val'})
    assert r1.get('ok'), r1
    # Main thread !http space does NOT have this route (proves spaces are distinct)
    main_http = json.loads(rb.pipe_request(lock, p, b'!http ' + json.dumps({'method': 'GET', 'path': '/kimi185/metrics'}).encode(), limit=262144))
    assert main_http['status'] == 404, main_http

    # Auth required on worker route
    st, _, _ = http('GET', '/kimi185/metrics')
    assert st == 401, st

    # Authenticated bridge GET reaches worker craft -> instance A value 111
    st, body, _ = http('GET', '/kimi185/metrics', {'X-Route-Token': ROUTE_TOK})
    assert st == 200 and body == {'value': 111}, (st, body)

    # Re-point SAME route path to instance B without any restart -> second response changes
    r2 = craft_step({'op': 'route', 'path': '/kimi185/metrics', 'id': 'k185instB', 'field': 'val'})
    assert r2.get('ok'), r2
    st, body, _ = http('GET', '/kimi185/metrics', {'X-Route-Token': ROUTE_TOK})
    assert st == 200 and body == {'value': 222}, (st, body)

    # /kimi185/status still preserved
    st, body, _ = http('GET', '/kimi185/status', {'X-Route-Token': ROUTE_TOK})
    assert st == 200 and body.get('fromStatusFile') is True, (st, body)

    print('Worker route dispatch OK: two instances 111 -> 222 on re-point without restart, auth enforced, /status preserved')
    print('ALL WORKER ROUTE + CREDENTIAL REGRESSION TESTS PASSED')
finally:
    try:
        p.stdin.close()
    except Exception:
        pass
    p.terminate()
    try:
        p.wait(timeout=5)
    except Exception:
        p.kill()
    httpd.shutdown()
    httpd.server_close()
    if old_status_env is None:
        os.environ.pop('K185_STATUS_FILE', None)
    else:
        os.environ['K185_STATUS_FILE'] = old_status_env
