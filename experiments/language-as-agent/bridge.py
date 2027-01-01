"""Local CHAT_LOG adapter. No chat log, seat credentials or shell in the data path to Docker."""
from model import Model
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import select
import subprocess
import sys
import time

# Seats are routing labels. They provide no authentication.
PREFIX = re.compile(rb"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ([A-Za-z0-9_-]+)> @reflexia (.+)$")
COMMAND = re.compile(rb"(?:Status|Begin|Adopt|Across (?:add|subtract|multiply|maximum|minimum) \[[-0-9., eE+]+\])")
HERE = Path(__file__).resolve().parent


def parse(line, seats):
    if len(line) > 600:
        return None
    match = PREFIX.fullmatch(line.rstrip(b'\r\n'))
    if not match or match[1] not in seats or match[1] == b'reflexia':
        return None
    body = match[2]
    return body if len(body) <= 512 and COMMAND.fullmatch(body) else None


def say(log, text):
    if not text or len(text) > 2048 or any(ord(c) < 32 for c in text):
        raise ValueError('Invalid reply')
    stamp = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    with log.open('ab', buffering=0) as writer:
        fcntl.flock(writer, fcntl.LOCK_EX)
        writer.write(f'{stamp} reflexia> {text}\n'.encode())


def request(child, command, limit=2048):
    child.stdin.write(command + b'\n')
    if not select.select([child.stdout], [], [], float(os.getenv('REFLEXIA_TIMEOUT','30')))[0]:
        raise TimeoutError('Room timed out')
    reply = child.stdout.readline(limit+1)
    if not reply.endswith(b'\n'):
        raise RuntimeError('No valid room reply')
    return reply[:-1].decode('utf8')


def run(log, seats, command):
    model = Model() if os.getenv('KIMI_CHAT_URL') else None
    with log.open('rb') as reader:
        # Keep a single responder per log, independent of chat's append locks.
        lockfile = Path(os.environ.get('XDG_RUNTIME_DIR') or Path.home()) / '.reflexia-room.lock'
        with lockfile.open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            child = subprocess.Popen(command, cwd=HERE, stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, bufsize=0,
                                     env={k:v for k,v in os.environ.items() if not k.startswith('KIMI_')})
            def exchange(data):
                frame = b'!kimi ' + json.dumps(data).encode()
                return json.loads(request(child, frame, 131072))
            def answer(text):
                if text:
                    say(log, 'Kimi | ' + text)
            try:
                if json.loads(request(child, b'Status'))['phase'] != 'ready':
                    raise RuntimeError('Unexpected room state')
                reader.seek(0, 2)
                print('Listening for new @reflexia commands', flush=True)
                skip = False
                if model:
                    print('Kimi endpoint enabled', flush=True)
                while child.poll() is None:
                    if model:
                        answer(model.poll(exchange))
                    if log.stat().st_ino != os.fstat(reader.fileno()).st_ino or log.stat().st_size < reader.tell():
                        raise RuntimeError('Log changed. Restart the bridge.')
                    start = reader.tell()
                    line = reader.readline(4096)
                    if len(line)==4096 and not line.endswith(b'\n'):
                        skip = True
                        continue
                    if not line.endswith(b'\n'):
                        reader.seek(start)
                        time.sleep(.25)
                        continue
                    if skip:
                        skip = False
                        continue
                    body = parse(line, seats)
                    if body:
                        say(log, request(child, body))
                    elif model and len(line)<=600:
                        match = PREFIX.fullmatch(line.rstrip(b'\r\n'))
                        if match and match[1] in seats and match[1]!=b'reflexia' and match[2].startswith(b'Kimi '):
                            text = match[2][5:].decode('utf8','replace').strip()
                            if text:
                                answer(model.start(match[1].decode(), text, exchange))
                raise RuntimeError('Room exited')
            finally:
                if model:
                    model.pool.shutdown(wait=False, cancel_futures=True)
                child.stdin.close()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.terminate()
                    child.wait(timeout=5)


if __name__ == '__main__':
    path = Path(os.environ['CHAT_LOG']).resolve(strict=True)
    if not path.is_file():
        sys.exit('CHAT_LOG must be an existing log file')
    seats = {s.strip().encode('ascii') for s in os.getenv('REFLEXIA_SEATS','gpt,viktor,kimi,went').split(',')}
    try:
        run(path, seats, ['docker','compose','run','--rm','-T','--name','reflexia-room','room'])
    except KeyboardInterrupt:
        pass
