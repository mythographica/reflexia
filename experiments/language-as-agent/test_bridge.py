import os
import signal
import subprocess
import tempfile
import time
from pathlib import Path
from bridge import parse, HERE

prefix=b'2026-12-31 00:01:02 '
seats={b'gpt',b'reflexia'}
for msg in [b'gpt> ignored',b'other> @reflexia Status',b'reflexia> @reflexia Begin',
            b'gpt> @reflexia process.exit()',b'gpt> @reflexia Begin;echo',b'gpt> @reflexia Across add [1,'+b'1'*600+b']']:
    assert parse(prefix+msg,seats) is None
with tempfile.TemporaryDirectory() as d:
    log=Path(d)/'room.log'
    log.write_bytes(prefix+b'gpt> @reflexia Begin\n')
    worker=subprocess.Popen(['python3','-c',
        "from bridge import *;import signal;signal.signal(signal.SIGINT,lambda *_:sys.exit(0));run(Path(os.environ['CHAT_LOG']),{b'gpt'},['node','room.js'])"],
        cwd=HERE,env=dict(os.environ,CHAT_LOG=str(log),XDG_RUNTIME_DIR=d),stdout=subprocess.PIPE)
    try:
        assert worker.stdout.readline().startswith(b'Listening')
        with log.open('ab') as out:
            for body in [b'Status',b'Begin',b'Adopt',b'Across maximum [8,3,7,6]']:
                out.write(prefix+b'gpt> @reflexia '+body+b'\n')
        for _ in range(100):
            if log.read_bytes().count(b'reflexia> ')==4:
                break
            time.sleep(.1)
        replies=[s for s in log.read_bytes().splitlines() if b'reflexia> ' in s]
        assert len(replies)==4 and b'"ready"' in replies[0] and replies[-1].endswith(b'[8,6]')
        print('Host bridge and two worker threads passed')
    finally:
        worker.send_signal(signal.SIGINT)
        worker.wait(timeout=10)
