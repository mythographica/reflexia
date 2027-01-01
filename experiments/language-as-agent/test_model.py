"""A fake loopback model, real host bridge, actual Node workers, no external traffic."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import json
import os
import signal
import subprocess
import tempfile
import threading
import time
from bridge import HERE

seen = []
waiting = threading.Event()
proceed = threading.Event()
actions = [
    dict(name='Learn',word='Lag',examples=[['subtract',[3,9,4,12],[1,3]]],check=['subtract',[8,2,5,9,7],[-3,7,2]]),
    dict(name='Lag',op='maximum',xs=[8,3,7,6]),
    dict(name='Say',text='Готово [8,6]\nno second record'),
]


class Endpoint(BaseHTTPRequestHandler):
    def do_POST(self):
        assert self.path=='/v1/chat/completions'
        assert self.headers['Authorization']=='Bearer fixture'
        req=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert req['model']=='test-model'
        seen.append(req['messages'])
        if len(seen)==1:
            waiting.set()
            assert proceed.wait(10)
        value=dict(choices=[dict(message=dict(content=json.dumps(actions[len(seen)-1])))])
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(value).encode())


def wait_for(log,needle):
    for _ in range(150):
        if needle in log.read_text():
            return
        time.sleep(.1)
    raise AssertionError('Missing '+needle)


with tempfile.TemporaryDirectory() as d, HTTPServer(('127.0.0.1',0),Endpoint) as server:
    threading.Thread(target=server.serve_forever,daemon=True).start()
    log=Path(d)/'chat.log'
    log.touch()
    env=dict(os.environ,CHAT_LOG=str(log),XDG_RUNTIME_DIR=d,KIMI_MODEL='test-model',
        KIMI_SEATS='viktor',KIMI_API_KEY='fixture',KIMI_MAX_CALLS='3',
        KIMI_CHAT_URL=f'http://127.0.0.1:{server.server_port}/v1/chat/completions')
    child=subprocess.Popen(['python3','-c',"""from bridge import *
import signal
signal.signal(signal.SIGINT,lambda *_:sys.exit(0))
run(Path(os.environ['CHAT_LOG']),{b'viktor',b'other'},['node','room.js'])"""],
        cwd=HERE,env=env,stdout=subprocess.PIPE)
    def send(msg):
        with log.open('a') as f:
            f.write('2026-12-31 00:01:02 '+msg+'\n')
    try:
        assert child.stdout.readline().startswith(b'Listening')
        send('other> @reflexia Kimi forbidden')
        send('viktor> unrelated')
        send('viktor> @reflexia Kimi test the new operator')
        assert waiting.wait(10)
        send('viktor> @reflexia Status')
        wait_for(log,'"phase":"ready"')
        proceed.set()
        wait_for(log,'Kimi | Готово [8,6] no second record')
        send('viktor> @reflexia Kimi again')
        wait_for(log,'budget reached')
        assert len(seen)==3 and 'forbidden' not in str(seen) and 'unrelated' not in str(seen)
        assert '[8,6]' in seen[2][-1]['content']
        assert 'fixture' not in log.read_text()
        print('Model feedback, parallel room, filtering and budget passed')
    finally:
        proceed.set()
        child.send_signal(signal.SIGINT)
        child.wait(timeout=10)
        server.shutdown()
