"""Measure one external wake on a disposable Codex server. Requires websockets >= 14."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

from websockets.sync.client import unix_connect


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        self.send_error(400, 'Local dispatch test only')


def call(client, method, params, number):
    client.send(json.dumps(dict(method=method, params=params, id=number)))
    while True:
        reply = json.loads(client.recv(timeout=5))
        if reply.get('id') == number:
            if 'error' in reply:
                raise RuntimeError(reply['error'])
            return reply['result']


def connect(stack, path, name):
    client = stack.enter_context(unix_connect(path, open_timeout=3))
    call(client, 'initialize', dict(clientInfo=dict(name=name, version='1')), 1)
    client.send(json.dumps(dict(method='initialized')))
    return client


def run():
    with tempfile.TemporaryDirectory(dir='/tmp') as home, ExitStack() as stack:
        stub = stack.enter_context(HTTPServer(('127.0.0.1', 0), Stub))
        Thread(target=stub.serve_forever, daemon=True).start()
        stack.callback(stub.shutdown)
        Path(home, 'config.toml').write_text(f'''model_provider="fixture"
model="gpt-5"
[model_providers.fixture]
name="fixture"
base_url="http://127.0.0.1:{stub.server_port}/v1"
wire_api="responses"
''')
        path = Path(home, 'fixture.sock')
        env = dict(PATH=os.environ['PATH'], HOME=home, CODEX_HOME=home)
        server = stack.enter_context(subprocess.Popen(
            ['codex', 'app-server', '--listen', f'unix://{path}'],
            env=env, cwd=home, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        stack.callback(server.terminate)
        deadline = time.monotonic() + 5
        while not path.is_socket():
            if server.poll() is not None or time.monotonic() >= deadline:
                raise RuntimeError('Local fixture failed to start')
            time.sleep(.02)
        owner = connect(stack, str(path), 'owner')
        relay = connect(stack, str(path), 'relay')
        thread = call(owner, 'thread/start', dict(
            ephemeral=False, sandbox='read-only', approvalPolicy='never'), 2)['thread']['id']
        if thread not in call(relay, 'thread/loaded/list', {}, 2)['data']:
            raise RuntimeError('Thread not visible to relay')
        call(owner, 'turn/start', dict(threadId=thread, input=[
            dict(type='text', text='Create temporary history')]), 3)
        while json.loads(owner.recv(timeout=5)).get('method') != 'turn/completed':
            pass
        print('Ready', home, thread, flush=True)
        if input() != 'wake':
            raise ValueError('Expected literal wake')
        start = time.time_ns()
        turn = call(relay, 'turn/start', dict(threadId=thread, input=[
            dict(type='text', text='Local timing fixture')]), 3)['turn']['id']
        while True:
            event = json.loads(owner.recv(timeout=5))
            if (event.get('method') == 'turn/started'
                    and event['params']['threadId'] == thread
                    and event['params']['turn']['id'] == turn):
                print('Dispatch epoch ms', start / 1e6, 'owner observed ms', time.time_ns() / 1e6)
                time.sleep(1) # Allow an attached CLI to render before teardown.
                break


if __name__ == '__main__':
    run()
