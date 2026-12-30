"""Local CHAT_LOG adapter. No chat log, seat credentials or shell in the data path to Docker."""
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


def request(child, command):
    child.stdin.write(command + b'\n')
    if not select.select([child.stdout], [], [], 30)[0]:
        raise TimeoutError('Room timed out')
    reply = child.stdout.readline(2049)
    if not reply.endswith(b'\n'):
        raise RuntimeError('No valid room reply')
    return reply[:-1].decode('ascii')


def run(log, seats, command):
    with log.open('rb') as reader:
        # Keep a single responder per log, independent of chat's append locks.
        lockfile = Path(os.environ.get('XDG_RUNTIME_DIR') or Path.home()) / '.reflexia-room.lock'
        with lockfile.open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            child = subprocess.Popen(command, cwd=HERE, stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, bufsize=0)
            try:
                if json.loads(request(child, b'Status'))['phase'] != 'ready':
                    raise RuntimeError('Unexpected room state')
                reader.seek(0, 2)
                print('Listening for new @reflexia commands', flush=True)
                skip = False
                while child.poll() is None:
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
                raise RuntimeError('Room exited')
            finally:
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
    seats = {s.strip().encode('ascii') for s in os.getenv('REFLEXIA_SEATS','gpt,viktor,kimi').split(',')}
    try:
        run(path, seats, ['docker','compose','run','--rm','-T','room'])
    except KeyboardInterrupt:
        pass
