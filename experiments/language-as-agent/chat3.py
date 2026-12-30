"""Optional chat_3 HTTPS transport. Only the host reads the room token."""
from urllib.request import build_opener, HTTPRedirectHandler, Request
from urllib.parse import urlsplit
import json
import os
import re
import subprocess
import time

from bridge import HERE, COMMAND, request
from model import Model

MARKER = re.compile(rb'\*\*([A-Za-z0-9_-]+):\*\* @reflexia (.{1,512})')


def commands(data, seats):
    for line in data.splitlines():
        m = MARKER.fullmatch(line)
        if not m:
            continue
        seat, body = m[1].decode(), m[2]
        if seat == 'reflexia' or seat not in seats:
            continue
        if COMMAND.fullmatch(body) or body.startswith(b'Kimi '):
            yield seat, body


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Chat:
    def __init__(self):
        self.url = urlsplit(os.environ['CHAT3_URL'])
        if (self.url.scheme != 'https' or self.url.path != '/log' or
                not self.url.hostname or self.url.username is not None or
                self.url.query or self.url.fragment):
            raise ValueError('Pass an HTTPS URL ending in /log')
        self.key = os.environ['CHAT3_TOKEN']
        if not self.key:
            raise ValueError('Missing token')
        self.offset = 0

    def exchange(self, message=None):
        headers = {'X-Room-Token': self.key}
        url = self.url.geturl()
        body = None
        if message is None:
            url += '?after='+str(self.offset)
        else:
            headers['Content-Type'] = 'text/markdown; charset=utf-8'
            single = ' '.join(message.split())
            body = ('**reflexia:** '+single+'\n').encode()
        with build_opener(NoRedirect).open(Request(url,body,headers),timeout=20) as res:
            if res.status not in ((200,) if message is None else (200,201,204)):
                raise RuntimeError('chat_3 returned '+str(res.status))
            data = res.read(8388609)
            if len(data)>8388608:
                raise RuntimeError('Room response too large')
            if message is None:
                offset = int(res.getheader('X-Next-Offset'))
                if offset < self.offset or (data and offset == self.offset):
                    raise RuntimeError('Invalid room offset')
                self.offset = offset
                return data



def run(chat, child, seats, model):
    def exchange(packet):
        return json.loads(request(child,b'!kimi '+json.dumps(packet).encode(),131072))
    if json.loads(request(child,b'Status'))['phase']!='ready':
        raise RuntimeError('Unexpected room state')
    while chat.exchange():
        pass  # Discard backlog through the first empty read.
    print('Listening at offset',chat.offset,flush=True)
    while child.poll() is None:
        if model:
            reply = model.poll(exchange)
            if reply:
                chat.exchange('Kimi | '+reply)
        for seat, body in commands(chat.exchange(),seats):
            if COMMAND.fullmatch(body):
                chat.exchange(request(child,body))
            elif model:
                msg = body[5:].decode('utf8','replace').strip()
                if msg:
                    reply = model.start(seat,msg,exchange)
                    if reply:
                        chat.exchange('Kimi | '+reply)
        time.sleep(2)
    raise RuntimeError('Room process stopped')


if __name__=='__main__':
    chat = Chat()
    seats = {s.strip() for s in os.getenv('REFLEXIA_SEATS','astra,gpt,went,kimi,viktor').split(',')}
    model = Model() if os.getenv('KIMI_CHAT_URL') else None
    child = subprocess.Popen(['docker','compose','run','--rm','-T','--name','reflexia-room','room'],cwd=HERE,
        stdin=subprocess.PIPE,stdout=subprocess.PIPE,bufsize=0,
        env={k:v for k,v in os.environ.items() if not k.startswith(('CHAT3_','KIMI_'))})
    try:
        run(chat,child,seats,model)
    except KeyboardInterrupt:
        pass
    finally:
        if model:
            model.pool.shutdown(wait=False,cancel_futures=True)
        child.stdin.close()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.terminate()
            child.wait(timeout=5)
