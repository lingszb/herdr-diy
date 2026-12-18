import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'mods/better-sidebar'))
from agent_history import collect, family, panel, relay


def event(kind, **payload):
    return {'type': 'response_item', 'timestamp': '2026-12-17T02:00:00Z', 'payload': {'type': kind, **payload}}


def meta(name, **fields):
    return {'type': 'session_meta', 'payload': {'id': name, **fields}}


def call(name, text):
    return event('function_call', name='send_message', namespace='collaboration', call_id=name,
                 arguments=json.dumps({'target': '/root', 'message': text}))


class History(unittest.TestCase):
    def setUp(self):
        directory = ROOT / '.tmp/verification'
        directory.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=directory)
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.log = self.home / 'sessions/log.jsonl'
        self.log.parent.mkdir()

    def write(self, *rows):
        self.log.write_bytes(b''.join(json.dumps(r).encode() + b'\n' for r in rows))

    def test_fork_and_unreadable_payloads(self):
        src = {'subagent': {'thread_spawn': {'agent_path': '/root/worker'}}}
        self.write(meta('child', source=src), meta('parent'), call('copy', 'inherited'),
                   event('agent_message', id='incoming', author='/root', recipient='/root/worker',
                         content=[{'type': 'input_text', 'text': 'Message Type: NEW_TASK\nTask name: w\nSender: /root\nPayload:\n'},
                                  {'type': 'encrypted_content', 'encrypted_content': 'hidden'}]),
                   call('sent', 'A' * 128), call('reply', '中文'), call('again', '中文'))
        counts, items = collect([('codex', self.log, 'child')])
        self.assertEqual([i['text'] for i in items], [None, None, '中文', '中文'])
        self.assertEqual(counts['readable'], 2)
        self.assertEqual(items[-1]['sender'], '/root/worker')
        self.assertNotIn('hidden', json.dumps(items))
        with self.assertRaises(ValueError):
            collect([('codex', self.log, 'wrong')])

    def test_hc_marker_is_only_accepted_as_an_entire_user_block(self):
        text = '<hc from="lab/t7 reviewer" reach="hc send t7">测试</hc>'
        block = [{'type': 'input_text', 'text': text}]
        self.write(meta('session'), event('message', role='assistant', content=block),
                   event('message', role='user', content=[{'type': 'input_text', 'text': 'Example ' + text}]),
                   event('message', role='user', content=block), event('reasoning', text=text))
        counts, items = collect([('codex', self.log, None)] * 2)
        self.assertEqual(counts['duplicates'], 1)
        self.assertEqual([(i['sender'], i['text']) for i in items], [('lab/t7', '测试')])

    def test_claude_team_and_partial_tail(self):
        self.write({'type': 'assistant', 'sessionId': 's', 'message': {'content': [
            {'type': 'tool_use', 'id': 'k', 'name': 'SendMessage', 'input': {'to': 'review', 'message': 'check'}},
            {'type': 'tool_use', 'id': 'j', 'name': 'SendMessage', 'input': {'recipient': 'lead', 'content': 'ok'}},
            {'type': 'thinking', 'text': 'not a message'}]}},
            {'type': 'user', 'sessionId': 's', 'message': {'role': 'user',
             'content': '<teammate-message teammate_id="review" color="blue">done</teammate-message>'}})
        with self.log.open('ab') as f:
            f.write(b'{"message":"SendMessage"\n{"message":')
        counts, items = collect([('claude', self.log, None)])
        self.assertEqual(counts['unfinished'], 1)
        self.assertEqual(counts['malformed'], 1)
        self.assertEqual([m['text'] for m in items], ['check', 'ok', 'done'])

    def test_only_selected_tree_and_no_path_escape(self):
        db = sqlite3.connect(self.home / 'state_5.sqlite')
        try:
            db.executescript('CREATE TABLE threads(id,rollout_path); CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id);')
            db.executemany('INSERT INTO threads VALUES (?,?)', [('root', str(self.log)), ('other', str(self.home / 'outside'))])
            db.execute("INSERT INTO thread_spawn_edges VALUES ('root','missing')")
            db.commit()
            self.assertEqual(dict(family('root', self.home)), {'root': self.log, 'missing': None})
            with self.assertRaises(ValueError):
                list(family('other', self.home))
        finally:
            db.close()

    def test_incremental_append_partial_tail_and_replacement(self):
        self.write(meta('root'), call('a', 'start'))
        request = {'codex': [str(self.log)]}

        def refresh():
            data = panel(request, self.home)
            request['cursors'] = {k: v['cursor'] for k, v in data['files'].items()}
            return next(iter(data['files'].values()))

        self.assertEqual(refresh()['items'][0]['text'], 'start')
        self.assertEqual(refresh()['items'], [])
        with self.log.open('ab') as stream:
            stream.write(json.dumps(call('b', 'second')).encode())
        self.assertEqual(refresh()['items'], [])
        with self.log.open('ab') as stream:
            stream.write(b'\n')
        self.assertEqual([m['id'] for m in refresh()['items']], ['b'])
        self.write(meta('replacement'), call('c', 'replaced'))
        changed = refresh()
        self.assertTrue(changed['reset'])
        self.assertEqual(changed['items'][0]['session'], 'replacement')

    @patch.dict('os.environ', HC_TERMINAL_ID='t7')
    @patch('agent_history.core')
    def test_relay_rechecks_target_and_never_retries(self, core):
        (self.home / 'data').mkdir()
        sender = dict(address='t7', state='live')
        target = dict(address='t8', state='live', pid=10, created_ms=2,
                      status=dict(app='codex', state='idle'))
        core.side_effect = [sender, target, dict(target, pid=12)]
        with self.assertRaises(ValueError):
            relay('t8', 'hello', self.home)
        self.assertEqual(core.call_count, 3)
        core.reset_mock()
        core.side_effect = [sender, target, target, OSError()]
        result = relay('t8', 'hello', self.home)
        self.assertEqual(result, dict(status='unconfirmed', recorded=True))
        self.assertEqual(core.call_count, 4)
        core.assert_called_with('send', '--json', '--if', 'idle', '--', 't8', 'hello')
        data = panel({}, self.home)
        self.assertEqual(data['journal'][0]['sender'], 't7')
        self.assertEqual(data['journal'][0]['kind'], 'unconfirmed')
        self.assertNotIn('journal', panel({'stamp': data['stamp']}, self.home))

    @patch.dict('os.environ', HC_TERMINAL_ID='t7')
    @patch('agent_history.core')
    def test_blocked_or_self_never_receive(self, core):
        (self.home / 'data').mkdir()
        with self.assertRaises(ValueError):
            relay('t7', 'hello', self.home)
        core.assert_not_called()
        core.side_effect = [dict(address='t7', state='live'), dict(address='t8', state='live',
                            pid=11, created_ms=3, status=dict(app='codex', state='blocked'))]
        with self.assertRaises(ValueError):
            relay('t8', 'hello', self.home)
        self.assertEqual(core.call_count, 2)
        self.assertEqual(panel({}, self.home)['journal'], [])


if __name__ == '__main__':
    unittest.main()
