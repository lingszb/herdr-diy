"""Read selected local collaboration logs. Default output is counts only."""
import argparse
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import uuid
from collections import Counter
from datetime import datetime
from pathlib import Path

HC = re.compile(r'<hc from="((?:[^/\s"]+/)?t[a-z0-9]+)(?: [^"]*)?"(?: reach="[^"]*")?>(.*?)</hc>', re.S)
TEAM = re.compile(r'<teammate-message teammate_id="([^"]+)"[^>]*>(.*?)</teammate-message>', re.S)
HEADER = re.compile(r'^Message Type: ([A-Z_]+)\r?\nTask name: [^\n]*\nSender: [^\n]*\nPayload:\s*')


def records(path, counts, cursor):
    # Skip an incomplete last write. Byte offsets remain stable on the next read.
    with path.open('rb') as stream:
        stream.seek(cursor.get('offset', 0))
        while True:
            offset = stream.tell()
            line = stream.readline()
            if not line:
                break
            if not line.endswith(b'\n'):
                counts['unfinished'] += 1
                break
            cursor['offset'] = stream.tell()
            if not any(k in line for k in (b'session_meta', b'agent_message', b'function_call',
                                           b'<hc ', b'teammate-message', b'SendMessage', b'"Agent"', b'"Task"')):
                continue
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                counts['malformed'] += 1
                continue
            if isinstance(row, dict):
                yield offset, row


def family(root, home):
    # Only follow explicit spawn edges. Never match on cwd, title or time.
    db = home / 'state_5.sqlite'
    conn = sqlite3.connect(db.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        rows = conn.execute("""
            WITH RECURSIVE tree(id) AS (
              SELECT ? UNION SELECT child_thread_id FROM thread_spawn_edges JOIN tree
              ON parent_thread_id=tree.id
            )
            SELECT tree.id,threads.rollout_path FROM tree LEFT JOIN threads ON threads.id=tree.id
        """, (root,)).fetchall()
    finally:
        conn.close()
    if not any(key == root and path for key, path in rows):
        raise ValueError('Selected Codex root is not indexed')
    for key, path in rows:
        if path and path.startswith('\\\\?\\') and len(path) > 5 and path[5] == ':':
            path = path[4:]
        file = Path(path).resolve() if path else None
        if file and not any(file.is_relative_to((home / sub).resolve()) for sub in ('sessions', 'archived_sessions')):
            raise ValueError('Unexpected rollout location')
        yield key, file


def events(path, source, counts, expected=None, cursor=None):
    cursor = cursor if cursor is not None else {}
    session = cursor.get('session')
    actor = cursor.get('actor', '/root')
    inherited = cursor.get('inherited', False)
    for offset, row in records(path, counts, cursor):
        p = row.get('payload')
        if source == 'codex':
            if not isinstance(p, dict):
                continue
            if row.get('type') == 'session_meta':
                # Forked logs start with their own metadata followed by inherited parent context.
                if session:
                    inherited = cursor['inherited'] = p.get('id') != session
                    continue
                session = p.get('id')
                if not isinstance(session, str) or not session or (expected and expected != session):
                    raise ValueError('Codex session identity mismatch')
                src = p.get('source')
                if isinstance(src, dict):
                    sub = src.get('subagent')
                    if isinstance(sub, dict) and isinstance(sub.get('thread_spawn'), dict):
                        actor = sub['thread_spawn'].get('agent_path') or session
                cursor.update(session=session, actor=actor)
                continue
            if not session or row.get('type') != 'response_item':
                continue
        else:
            session = row.get('sessionId')
            if not isinstance(session, str) or not session:
                continue
            actor = row.get('agentId') or session
            p = row.get('message')
            if not isinstance(p, dict):
                continue

        def emit(kind, sender, recipient, text, key=None, encrypted=False):
            if not all(isinstance(x, str) and x.strip() for x in (sender, recipient)):
                return
            if not encrypted and (not isinstance(text, str) or not text.strip()):
                return
            visibility = 'readable'
            if encrypted:
                text = None
                visibility = 'encrypted'
            elif re.fullmatch(r'[A-Za-z0-9_+/=-]{96,}', text.strip()):
                # Opaque sender argument: no assumption that the message is readable.
                text = None
                visibility = 'opaque'
            key = key or p.get('id') or row.get('uuid') or str(offset)
            if not isinstance(key, str):
                return
            stamp = row.get('timestamp')
            try:
                time = int(datetime.fromisoformat(stamp).timestamp() * 1000) if stamp else None
            except (TypeError, ValueError, OverflowError):
                time = None
            yield dict(source=source, session=session, id=key, visibility=visibility,
                       time=time, kind=kind, sender=sender, recipient=recipient, text=text.strip() if text else None)

        kind = p.get('type')
        if inherited and kind != 'agent_message':
            continue
        if source == 'codex' and kind == 'function_call':
            tool = p.get('name')
            if p.get('namespace') != 'collaboration' or tool not in ('spawn_agent', 'send_message', 'followup_task'):
                continue
            try:
                args = json.loads(p['arguments'])
            except (KeyError, ValueError, TypeError):
                counts['malformed'] += 1
                continue
            if not isinstance(args, dict):
                continue
            dest = args.get('task_name') if tool == 'spawn_agent' else args.get('target')
            if isinstance(dest, str) and dest and not dest.startswith('/') and actor.startswith('/'):
                dest = actor + '/' + dest
            yield from emit(tool, actor, dest, args.get('message'), p.get('call_id'))
            continue

        content = p.get('content')
        blocks = content if isinstance(content, list) else [{'type': 'text', 'text': content}]
        blocks = [b for b in blocks if isinstance(b, dict)]
        if source == 'codex' and kind == 'agent_message':
            text = '\n'.join(b['text'] for b in blocks if b.get('type') == 'input_text' and isinstance(b.get('text'), str))
            header = HEADER.match(text)
            if p.get('recipient') != actor:
                continue
            if header and header[1] == 'NEW_TASK':
                inherited = cursor['inherited'] = False
            if inherited:
                continue
            label = 'final' if header and header[1] == 'FINAL_ANSWER' else 'received'
            encrypted = any(b.get('type') == 'encrypted_content' for b in blocks)
            yield from emit(label, p.get('author'), p.get('recipient'), HEADER.sub('', text, count=1),
                            encrypted=encrypted)
        elif source == 'claude' and row.get('type') == 'assistant':
            for b in blocks:
                if b.get('type') != 'tool_use' or b.get('name') not in ('Agent', 'Task', 'SendMessage'):
                    continue
                args = b.get('input')
                if not isinstance(args, dict):
                    continue
                if b['name'] == 'SendMessage':
                    yield from emit('send_message', actor, args.get('to') or args.get('recipient'),
                                    args.get('message') or args.get('content'), b.get('id'))
                else:
                    yield from emit('spawn_agent', actor, args.get('name') or args.get('description'),
                                    args.get('prompt'), b.get('id'))
        elif p.get('role') == 'user' and (kind == 'message' if source == 'codex' else row.get('type') == 'user'):
            for i, b in enumerate(blocks):
                if b.get('type') not in ('input_text', 'text') or not isinstance(b.get('text'), str):
                    continue
                text = b['text'].strip()
                key = str(row.get('uuid') or p.get('id') or offset) + ':' + str(i)
                match = HC.fullmatch(text)
                if match:
                    yield from emit('hc_marker', match[1], session, match[2], key)
                elif source == 'claude' and (match := TEAM.fullmatch(text)):
                    yield from emit('teammate_marker', match[1], actor, match[2], key)


def collect(inputs):
    counts = Counter()
    timeline = {}
    for source, path, expected in inputs:
        if not path or not path.is_file():
            counts['missing'] += 1
            continue
        counts['files'] += 1
        for item in events(path, source, counts, expected):
            key = (source, item['session'], item['id'])
            if key in timeline:
                counts['duplicates'] += 1
                continue
            timeline[key] = item
            counts[item['kind']] += 1
            counts[item['visibility']] += 1
    return counts, sorted(timeline.values(), key=lambda m: (m['time'] is None, m['time'] or 0))


def anchor(path, offset):
    # Detect replacement and truncate-and-rewrite without rereading the whole transcript.
    with path.open('rb') as stream:
        stream.seek(max(0, offset - 256))
        return hashlib.sha256(stream.read(min(256, offset))).hexdigest()[:24]


def incremental(source, path, expected, previous, counts):
    stat = path.stat()
    offset = previous.get('offset', 0)
    reset = (previous.get('inode') != str(stat.st_ino) or offset > stat.st_size or
             previous.get('anchor') != anchor(path, offset) or
             (previous.get('size') == stat.st_size and previous.get('mtime') != str(stat.st_mtime_ns)))
    cursor = {} if reset else previous.copy()
    items = list(events(path, source, counts, expected, cursor))
    end = cursor.get('offset', 0)
    cursor.update(inode=str(stat.st_ino), anchor=anchor(path, end), mtime=str(stat.st_mtime_ns), size=stat.st_size)
    return cursor, items, reset


def panel(request, home):
    inputs = [(source, Path(name), None) for source in ('codex', 'claude') for name in request.get(source, [])]
    if request.get('root'):
        inputs.extend(('codex', path, key) for key, path in family(request['root'], Path.home() / '.codex'))
    counts = Counter()
    results = {}
    cursors = request.get('cursors', {})
    for source, path, expected in inputs:
        if not path or not path.is_file():
            counts['missing'] += 1
            continue
        if path.suffix.lower() != '.jsonl':
            raise ValueError('Expected a JSONL session')
        key = hashlib.sha256((source + str(path.resolve())).encode()).hexdigest()[:24]
        if key in results:
            continue
        cursor, items, reset = incremental(source, path, expected, cursors.get(key, {}), counts)
        if expected and cursor.get('session') != expected:
            raise ValueError('Unexpected selected session')
        results[key] = dict(cursor=cursor, items=items, reset=reset)
    directory = home / 'data'
    files = sorted(directory.glob('diy-msg-*.json'), reverse=True)[:300]
    stamp = hashlib.sha256(''.join(f.name for f in files).encode()).hexdigest()[:24]
    report = dict(files=results, counts=counts, stamp=stamp)
    if stamp != request.get('stamp'):
        items = []
        for f in files:
            try:
                if f.is_symlink() or f.stat().st_size > 256 * 1024:
                    continue
                m = json.loads(f.read_bytes())
                if not isinstance(m, dict) or not all(isinstance(m.get(k), str) for k in
                    ('id', 'sender', 'recipient', 'text', 'kind')) or not isinstance(m.get('time'), int):
                    raise ValueError('Bad record')
                items.append(dict(m, source='diy', session='journal'))
            except (OSError, ValueError):
                counts['malformed'] += 1
        report['journal'] = items
    return report


def core(*args):
    result = subprocess.run(['hc', *args], capture_output=True, timeout=100, check=True)
    return json.loads(result.stdout)


def relay(address, text, home):
    sender = os.environ.get('HC_TERMINAL_ID', '')
    pattern = r'(?:[^/\s-][^/\s]*/)?t[a-z0-9]+'
    if not re.fullmatch(pattern, sender) or not re.fullmatch(pattern, address) or sender == address:
        raise ValueError('Expected a Herdr sender and a different exact target address')
    if not text.strip() or len(text) > 8000 or re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', text):
        raise ValueError('Expected plain text up to 8000 characters')
    directory = home / 'data'
    if not directory.is_dir():
        raise ValueError('Herdr data directory does not exist')
    caller = core('get', '--json', sender)
    if caller.get('state') != 'live' or caller.get('address') != sender:
        raise ValueError('Sender unavailable')

    def inspect():
        t = core('get', '--json', address)
        status = t.get('status') or {}
        if (t.get('address') != address or t.get('state') != 'live' or not t.get('created_ms')
                or not t.get('pid') or not status.get('app') or status.get('state') not in ('idle', 'working')):
            raise ValueError('Recipient not accepting messages')
        return (t['created_ms'], t['pid'], t.get('turn'), (t.get('foreground') or {}).get('pid'),
                t.get('status_ms'), status['app'], status['state'])

    target = inspect()
    if inspect() != target:
        raise ValueError('Recipient changed')
    result = 'unconfirmed'
    try:
        reply = core('send', '--json', '--if', target[-1], '--', address, text)
        if isinstance(reply, dict) and type(reply.get('turn')) is int:
            result = 'submitted'
    except (subprocess.SubprocessError, ValueError, OSError):
        pass  # Never retry a possibly successful send.
    now = int(time.time() * 1000)
    key = str(now) + '-' + uuid.uuid4().hex
    record = dict(id=key, time=now, sender=sender, recipient=address, text=text, kind=result)
    temp = directory / ('diy-msg-' + key + '.tmp')
    try:
        with temp.open('x', encoding='utf8') as stream:
            json.dump(record, stream, ensure_ascii=False)
        temp.replace(temp.with_suffix('.json'))
    except OSError:
        temp.unlink(missing_ok=True)
        return dict(status=result, recorded=False)
    return dict(status=result, recorded=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--codex', type=Path, action='append', default=[])
    parser.add_argument('--claude', type=Path, action='append', default=[])
    parser.add_argument('--codex-root', help='Explicit root thread ID, including indexed descendants')
    parser.add_argument('--messages', action='store_true', help='Include message text in stdout')
    parser.add_argument('--panel', help=argparse.SUPPRESS)
    parser.add_argument('--send-to', help='Send stdin from the current Herdr terminal and journal the result')
    args = parser.parse_args()
    home = Path(os.environ.get('HERDR_APP_HOME') or Path.home() / '.config/herdr-app')
    if args.panel:
        request = json.loads(args.panel)
        print(json.dumps(panel(request, Path(request['home'])), ensure_ascii=False))
        return
    if args.send_to:
        result = relay(args.send_to, sys.stdin.buffer.read(32001).decode('utf8').rstrip('\r\n'), home)
        print(json.dumps(result))
        if result['status'] != 'submitted' or not result['recorded']:
            raise SystemExit(2)
        return
    inputs = [(src, p, None) for src in ('codex', 'claude') for p in getattr(args, src)]
    if args.codex_root:
        inputs.extend(('codex', file, key) for key, file in family(args.codex_root, Path.home() / '.codex'))
    if not inputs:
        parser.error('Select a session file or Codex thread ID')
    counts, timeline = collect(inputs)
    report = dict(counts=counts)
    if args.messages:
        # A tool call is a request, not independent proof of delivery.
        requests = {'spawn_agent', 'send_message', 'followup_task'}
        report['requests'] = [m for m in timeline if m['kind'] in requests]
        report['messages'] = [m for m in timeline if m['kind'] not in requests]
    print(json.dumps(report))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError) as exc:
        # Do not include subprocess argv (which may contain private text) in diagnostics.
        sys.exit('Messages: ' + (str(exc) if type(exc) is ValueError else type(exc).__name__))
