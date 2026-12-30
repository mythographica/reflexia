"""Fixed OpenAI-compatible endpoint for the Kimi worker. No redirects or proxy discovery."""
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection, HTTPSConnection
from urllib.parse import urlsplit
import json
import os


class Model:
    def __init__(self):
        self.url = urlsplit(os.environ['KIMI_CHAT_URL'])
        if (self.url.scheme not in ('http', 'https') or not self.url.hostname or
                self.url.username is not None or self.url.query or self.url.fragment or
                (self.url.scheme == 'http' and self.url.hostname not in ('localhost','::1','127.0.0.1'))):
            raise ValueError('Use a full HTTPS URL or loopback HTTP')
        self.name = os.environ['KIMI_MODEL']
        if not self.name.strip():
            raise ValueError('Missing KIMI_MODEL')
        self.headers = {'Content-Type':'application/json'}
        if os.getenv('KIMI_API_KEY'):
            self.headers['Authorization'] = 'Bearer ' + os.environ['KIMI_API_KEY']
        self.allowed = {x.strip() for x in os.environ['KIMI_SEATS'].split(',') if x.strip()}
        self.limit = int(os.getenv('KIMI_MAX_CALLS','24'))
        self.calls = 0
        self.future = None
        self.pool = ThreadPoolExecutor(max_workers=1)

    def complete(self, messages):
        client = HTTPSConnection if self.url.scheme=='https' else HTTPConnection
        conn = client(self.url.hostname, self.url.port, timeout=90)
        try:
            body = json.dumps(dict(model=self.name, messages=messages, stream=False, max_tokens=1024))
            conn.request('POST',self.url.path or '/',body,self.headers)
            response = conn.getresponse()
            if response.status != 200:
                raise ValueError('Model request failed')
            text = json.loads(response.read(262144))['choices'][0]['message']['content']
            if not isinstance(text,str) or len(text)>4000:
                raise ValueError('Invalid model reply')
            return text
        finally:
            conn.close()

    def start(self, seat, text, exchange):
        if seat not in self.allowed:
            return None
        if self.future:
            return 'Busy. Please retry after the current turn.'
        if self.calls>=self.limit:
            return 'Model call budget reached.'
        return self.advance(exchange, dict(type='start',text=f'{seat}> {text}'))

    def poll(self, exchange):
        if not self.future or not self.future.done():
            return None
        future, self.future = self.future, None
        try:
            text = future.result()
        except Exception:
            exchange(dict(type='abort'))
            return 'Endpoint failed. Turn stopped.'
        return self.advance(exchange,dict(type='resume',text=text))

    def advance(self, exchange, packet):
        response = exchange(packet)
        if 'reply' in response:
            # One prefixed log record, including for multiline model output.
            return ' '.join(''.join(c if c.isprintable() else ' ' for c in response['reply']).split()) or '(empty)'
        if 'messages' not in response:
            return 'Stopped without a valid reply.'
        if self.calls>=self.limit:
            exchange(dict(type='abort'))
            return 'Model call budget reached.'
        self.calls+=1
        self.future=self.pool.submit(self.complete,response['messages'])
        return None
