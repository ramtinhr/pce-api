"""Loopback-only TCP relay to an internal Docker gateway; no public listener."""
import select
import socketserver
import sys
import subprocess

target=sys.argv[1]

class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        with subprocess.Popen(['docker','exec','-i',target,'nc','127.0.0.1','8080'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as upstream:
          try:
            sockets=[self.request,upstream.stdout]
            while True:
                ready,_,_=select.select(sockets,[],[],120)
                if not ready: return
                for source in ready:
                    data=source.recv(65536) if source is self.request else source.read1(65536)
                    if not data: return
                    if source is self.request:
                        upstream.stdin.write(data)
                        upstream.stdin.flush()
                    else: self.request.sendall(data)
          finally:
            upstream.terminate()

class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address=True
    daemon_threads=True

with Server(('127.0.0.1',18080),Relay) as server:
    print('Loopback lab relay ready on 127.0.0.1:18080',flush=True)
    server.serve_forever()
