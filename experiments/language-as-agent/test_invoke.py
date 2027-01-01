import json
import os
import subprocess
import tempfile
import threading
import urllib.error
import urllib.request

import run_bridge as rb

tmpdir = tempfile.mkdtemp(prefix='invoke-test-', )
journal_path = os.path.join(tmpdir, 'journal.jsonl')
ROUTE_TOK = 'route-read-secret'
INVOKE_TOK = 'invoke-write-secret'

p = subprocess.Popen(['node', 'room.js'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
lock = threading.Lock()
httpd = rb.start_route_server(p, lock, ROUTE_TOK, port=19292, invoke_token=INVOKE_TOK, journal_path=journal_path)
base = 'http://127.0.0.1:19292'


def post(path, payload, token=None):
    data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    headers = {}
    if token is not None:
        headers['X-Invoke-Token'] = token
    req = urllib.request.Request(base + path, data=data, headers=headers, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        try:
            return e.code, json.loads(body)
        except Exception:
            return e.code, body


def get(path, token):
    req = urllib.request.Request(base + path, headers={'X-Route-Token': token} if token else {})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode())


try:
    assert post('/astra/invoke', {'op': 'lineage'})[0] == 401
    assert post('/astra/invoke', {'op': 'lineage'}, 'wrong')[0] == 401
    # read token must NOT allow writes!
    assert post('/astra/invoke', {'op': 'lineage'}, ROUTE_TOK)[0] == 401
    # invoke token must NOT allow GET routes!
    assert get('/astra/x', INVOKE_TOK)[0] == 401
    assert get('/astra/invoke', ROUTE_TOK)[0] == 405
    assert post('/astra/other', {'op': 'lineage'}, INVOKE_TOK)[0] == 404
    assert post('/astra/invoke', b'x' * 12001, INVOKE_TOK)[0] == 413
    assert post('/astra/invoke', b'{broken', INVOKE_TOK) == (200, {'ok': False, 'error': 'Invalid JSON craft request'})

    st, r = post('/astra/invoke', {'op': 'define', 'name': 'HttpNode', 'fields': {'v': {'$arg': 0}, 'sq': {'$mul': [{'$arg': 0}, {'$arg': 0}]}}}, INVOKE_TOK)
    assert st == 200 and r['ok'] and r['defined'] == 'Root.HttpNode', r
    st, r = post('/astra/invoke', {'op': 'new', 'type': 'Root.HttpNode', 'id': 'h1', 'parentId': 'root', 'args': [6]}, INVOKE_TOK)
    assert st == 200 and r['ok'] and r['fields']['sq'] == 36, r
    # runtime error comes back as craft's actual JSON error (HTTP 200, ok:false)
    st, r = post('/astra/invoke', {'op': 'new', 'type': 'Root.HttpNode', 'id': 'h2', 'parentId': 'missing', 'args': [1]}, INVOKE_TOK)
    assert st == 200 and r['ok'] is False, (st, r)
    st, r = post('/astra/invoke', {'op': 'inspect', 'id': 'h1'}, INVOKE_TOK)
    assert r['ok'] and r['chain'][0]['constructor'] == 'HttpNode', r
    st, r = post('/astra/invoke', {'op': 'route', 'path': '/astra/httpnode', 'id': 'h1', 'field': 'sq'}, INVOKE_TOK)
    assert r['ok'] and r['route'] == '/astra/httpnode', r
    assert get('/astra/httpnode', ROUTE_TOK) == (200, {'value': 36})
    # journal must hold exactly 3 successful mutating ops (define, new h1, route) — NOT failed new h2
    assert len(rb.load_journal(journal_path)) == 3, rb.load_journal(journal_path)

    # Simulate restart: fresh room process, replay journal -> h1 and GET route restored
    p2 = subprocess.Popen(['node', 'room.js'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
    rb.replay_journal(p2, lock, journal_path)
    out = json.loads(rb.request(p2, b'!craft {"op":"inspect","id":"h1"}', limit=131072))
    assert out['ok'] and out['chain'][0]['own']['sq'] == 36, out
    out = json.loads(rb.request(p2, b'!http {"method":"GET","path":"/astra/httpnode"}', limit=262144))
    assert out == {'status': 200, 'body': {'value': 36}}, out
    p2.stdin.close(); p2.wait(timeout=5)

    print('ALL /astra/invoke LOCAL TESTS PASSED')
finally:
    httpd.shutdown(); httpd.server_close()
    p.stdin.close(); p.terminate(); p.wait(timeout=5)
