#!/usr/bin/env python3
"""Loopback-only TCP forwarder from host 127.0.0.1:9229 to container CDP inspector.

Container keeps network_mode: none and loopback-only --inspect=127.0.0.1:9229.
Each incoming host loopback connection spawns a fresh `docker exec -i` pipe to
container's pipe.js inspector, so container restarts are handled per connection.
Never bind this to a public interface — CDP grants code execution in room.
"""
import select
import socketserver
import subprocess


class CDPHandler(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            proc = subprocess.Popen(
                ['docker', 'exec', '-i', 'reflexia-room', 'node', '/app/pipe.js', 'inspector'],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
        except Exception:
            return
        sock = self.request
        try:
            sock.setblocking(False)
            while True:
                rlist, _, _ = select.select([sock, proc.stdout], [], [], 30)
                if not rlist:
                    break
                if sock in rlist:
                    data = sock.recv(65536)
                    if not data:
                        try:
                            proc.stdin.close()
                        except Exception:
                            pass
                        break
                    proc.stdin.write(data)
                    proc.stdin.flush()
                if proc.stdout in rlist:
                    data = proc.stdout.read(65536)
                    if not data:
                        break
                    sock.sendall(data)
        except Exception:
            pass
        finally:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass


class ThreadedServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 16


if __name__ == '__main__':
    server = ThreadedServer(('127.0.0.1', 9229), CDPHandler)
    server.serve_forever()
