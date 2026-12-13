"""Exercise real stdio servers and Mosquitto with a deterministic Codex CLI."""
import json
import os
from pathlib import Path
import socket
import signal
import subprocess as sp
import tempfile
import time
from contextlib import ExitStack

def timeout(*_):
    raise TimeoutError('Integration test timed out')


signal.signal(signal.SIGALRM, timeout)
signal.alarm(60)
stack = ExitStack()


def launch(args, **env):
    proc = sp.Popen(args, stdin=sp.PIPE, stdout=sp.PIPE, text=True,
                    env={**os.environ, **env})
    stack.callback(proc.wait, 5)
    stack.callback(proc.terminate)
    return proc


def publish(topic, payload, retain=False):
    sp.run(['mosquitto_pub', '-h', '127.0.0.1', '-p', port, '-t', topic,
            '-m', payload, *(['-r'] if retain else [])], check=True)


def rpc(proc, method, params, request_id=1):
    msg = dict(jsonrpc='2.0', method=method, params=params)
    if request_id:
        msg['id'] = request_id
    print(json.dumps(msg), file=proc.stdin, flush=True)


def read(proc):
    return json.loads(proc.stdout.readline())


def call(proc, name, **args):
    rpc(proc, 'tools/call', dict(name=name, arguments=args))
    result = read(proc)['result']
    assert not result.get('isError'), result
    return result['content'][0]['text']


def start(name, *flags):
    proc = launch(['bun', 'server.ts', *flags], SESSION_NAME=name, **env)
    if '--codex-worker' not in flags:
        rpc(proc, 'initialize', dict(protocolVersion='2025-06-18',
            capabilities={}, clientInfo=dict(name='test', version='1')))
        caps = read(proc)['result']['capabilities']
        assert ('claude/channel' in caps.get('experimental', {})) == (not flags)
        rpc(proc, 'notifications/initialized', {}, None)
        rpc(proc, 'tools/list', {})
        assert len(read(proc)['result']['tools']) == 14
    sp.run(['mosquitto_sub', '-h', '127.0.0.1', '-p', port, '-C', '1', '-W', '5',
            '-t', f'test/sessions/{name}/status'], check=True, stdout=sp.PIPE)
    return proc


with tempfile.TemporaryDirectory() as tmp, stack:
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = str(sock.getsockname()[1])
    broker = launch(['mosquitto', '-p', port])
    time.sleep(.3)
    assert broker.poll() is None
    fake = Path(tmp, 'codex')
    fake.write_text("""#!/usr/bin/env python3
import sys, json
event = json.loads(sys.stdin.read().splitlines()[-1])
assert 'read-only' in sys.argv
if event['content'] == 'second':
    assert sys.argv[-3:] == ['resume', 'fixture', '-']
if event['topic'] == 'ha/event':
    assert 'resume' not in sys.argv
    assert json.loads(event['content'])['temperature'] == 18
print(json.dumps(dict(type='thread.started', thread_id='fixture')))
print(json.dumps(dict(type='item.completed', item=dict(type='agent_message', text='fixture answer'))))
print(json.dumps(dict(type='turn.completed')))
""")
    fake.chmod(0o700)
    env = dict(MQTT_STATE_DIR=tmp, MQTT_BROKER_URL=f'mqtt://127.0.0.1:{port}',
               MQTT_TOPIC_PREFIX='test', PATH=tmp + os.pathsep + os.environ['PATH'],
               CODEX_MQTT_TOPICS='test/sessions/worker/inbox,ha/event',
               CODEX_MQTT_PEERS='claude')
    claude = start('claude')
    codex = start('codex', '--codex')
    rpc(claude, 'tools/call', dict(name='request', arguments=dict(target='codex', text='hello')))
    for _ in range(50):
        time.sleep(.05)
        inbox = call(codex, 'inbox', topic='test/sessions/codex/inbox', clear=True)
        if 'correlation_id' in inbox:
            break
    msg = json.loads(inbox.splitlines()[1])
    assert msg['content'] == 'hello'
    call(codex, 'reply', topic=msg['reply_to'], correlation_id=msg['correlation_id'], text='ok')
    assert 'Response from codex: ok' in str(read(claude))
    rpc(codex, 'tools/call', dict(name='request', arguments=dict(target='claude', text='ping')))
    notification = read(claude)
    assert notification['method'] == 'notifications/claude/channel'
    meta = notification['params']['meta']
    call(claude, 'reply', topic=meta['reply_to'], correlation_id=meta['correlation_id'], text='pong')
    assert 'Response from claude: pong' in str(read(codex))
    publish('ha/event', 'stale', True)
    worker = start('worker', '--codex-worker')
    publish('test/sessions/worker/inbox', '{"sender":"other","content":"ignored"}')
    for text in ('first', 'second'):
        assert 'fixture answer' in call(claude, 'request', target='worker', text=text, timeout=10)
    call(codex, 'publish', topic='ha/event', text='{"temperature":18}', raw=True)
    assert read(worker) == dict(topic='ha/event', answer='fixture answer')
    publish('test/sessions/worker/inbox', json.dumps(dict(sender='claude',
            content='redirect', correlation_id='x', reply_to='ha/command')))
    assert read(worker)['topic'] == 'test/sessions/worker/inbox'
