import json
import sqlite3
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'mods/better-sidebar'))
import usage_recap

DDL = """
CREATE TABLE proxy_request_logs (
    request_id TEXT PRIMARY KEY,
    app_type TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    input_token_semantics INTEGER NOT NULL DEFAULT 2,
    total_cost_usd TEXT NOT NULL DEFAULT '0',
    session_id TEXT,
    created_at INTEGER NOT NULL,
    error_message TEXT
);
"""

CLAUDE_A = '11111111-1111-4111-8111-111111111111'
CLAUDE_B = '22222222-2222-4222-8222-222222222222'
CLAUDE_UNMATCHED = '33333333-3333-4333-8333-333333333333'


class UsageRecapTest(unittest.TestCase):
    def setUp(self):
        directory = ROOT / '.tmp/verification'
        directory.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=directory)
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.home = self.dir / 'home'
        self.home.mkdir()

    def make_db(self, ddl=DDL):
        db = self.dir / 'cc-switch.db'
        conn = sqlite3.connect(db)
        self.addCleanup(conn.close)
        conn.executescript(ddl)
        conn.commit()
        return conn

    def add_log(self, conn, when, *, app='claude', session=None, semantics=2,
                input_tokens=0, output_tokens=0, cache_read=0, cost='0'):
        conn.execute(
            'INSERT INTO proxy_request_logs (request_id, app_type, model, '
            'input_tokens, output_tokens, cache_read_tokens, '
            'input_token_semantics, total_cost_usd, session_id, created_at, '
            'error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (uuid.uuid4().hex, app, 'm1', input_tokens, output_tokens,
             cache_read, semantics, cost, session, when,
             'SECRET_ERROR_MARKER'),
        )

    def add_codex(self, rows, path=None):
        db = path or (self.home / '.codex' / 'state_5.sqlite')
        db.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(db)
        self.addCleanup(conn.close)
        conn.execute(
            'CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, '
            'title TEXT, first_user_message TEXT)'
        )
        for thread_id, cwd in rows:
            conn.execute(
                'INSERT INTO threads VALUES (?, ?, ?, ?)',
                (thread_id, cwd, 'SECRET_TITLE_MARKER', 'SECRET_DIALOGUE_MARKER'),
            )
        conn.commit()

    def add_claude(self, session_id, cwd=None, *, dirname='-work-proj',
                   session_field=None, extra=None, prefix_bytes=0):
        project_dir = self.home / '.claude' / 'projects' / dirname
        project_dir.mkdir(parents=True, exist_ok=True)
        record = {
            'type': 'user',
            'sessionId': session_id if session_field is None else session_field,
            'message': {'content': 'SECRET_DIALOGUE_MARKER'},
        }
        if cwd is not None:
            record['cwd'] = cwd
        if extra:
            record.update(extra)
        line = json.dumps(record)
        if prefix_bytes:
            # Put metadata early and pad the same line past the bounded head.
            padded = line[:-1] + ', "pad":"' + ('x' * prefix_bytes) + '"}'
            line = padded
        path = project_dir / (session_id + '.jsonl')
        path.write_text(line + '\n', encoding='utf-8')
        return path

    def test_basic_mapping_aggregation_and_unmatched(self):
        conn = self.make_db()
        self.add_codex([('thr-1', r'C:\work\proj-b')])
        self.add_claude(CLAUDE_A, '/work/proj-a')
        self.add_claude(CLAUDE_B, '/work/proj-a/')

        self.add_log(conn, 1000, session=CLAUDE_A, semantics=2,
                     input_tokens=100, output_tokens=20, cache_read=50, cost='0.5')
        self.add_log(conn, 2000, session=CLAUDE_A, semantics=2,
                     input_tokens=10, output_tokens=5, cost='0.25')
        self.add_log(conn, 3000, session=CLAUDE_B, semantics=2,
                     input_tokens=1, output_tokens=3, cache_read=2, cost='0.1')
        self.add_log(conn, 1500, app='codex', session='thr-1', semantics=1,
                     input_tokens=100, output_tokens=10, cache_read=60, cost='0.1')
        self.add_log(conn, 2500, app='codex', session='thr-1', semantics=1,
                     input_tokens=50, output_tokens=5, cache_read=80, cost='0.1')
        self.add_log(conn, 2600, app='codex', session='thr-1', semantics=1,
                     input_tokens=7, output_tokens=3, cost='0.1')
        # Unmatched variants.
        self.add_log(conn, 4000, session=CLAUDE_UNMATCHED, cost='0')
        self.add_log(conn, 4001, session='../../escape', cost='0')
        self.add_log(conn, 4002, session='../../escape', cost='0')
        self.add_log(conn, 4003, session=None, cost='0')
        self.add_log(conn, 4004, app='codex', session='missing-thread', cost='0')
        self.add_log(conn, 4005, app='gemini', session=CLAUDE_A, cost='0')
        conn.commit()

        result = usage_recap.collect_recap(conn, [], [], None, home=self.home)

        self.assertFalse(result['truncated'])
        self.assertEqual(result['log_requests'], 12)
        self.assertEqual(result['unmatched_requests'], 6)
        self.assertEqual(
            sum(p['requests'] for p in result['projects']), 6
        )
        self.assertEqual(
            [p['path'] for p in result['projects']],
            ['C:/work/proj-b', '/work/proj-a'],
        )
        proj_b, proj_a = result['projects']
        self.assertEqual(proj_b['requests'], 3)
        self.assertEqual(proj_b['tokens'], 205)
        self.assertAlmostEqual(proj_b['cost_usd'], 0.3)
        self.assertEqual(len(proj_b['sessions']), 1)
        sess = proj_b['sessions'][0]
        self.assertEqual(sess, {
            'id': 'thr-1', 'app_type': 'codex', 'requests': 3,
            'tokens': 205, 'cost_usd': 0.3, 'first': 1500, 'last': 2600,
        })
        self.assertEqual(proj_a['requests'], 3)
        self.assertEqual(proj_a['tokens'], 191)
        self.assertAlmostEqual(proj_a['cost_usd'], 0.85)
        self.assertEqual({s['id'] for s in proj_a['sessions']},
                         {CLAUDE_A, CLAUDE_B})
        self.assertEqual(
            set(proj_a['sessions'][0].keys()),
            {'id', 'app_type', 'requests', 'tokens', 'cost_usd', 'first', 'last'},
        )
        blob = json.dumps(result)
        for marker in ('SECRET_DIALOGUE_MARKER', 'SECRET_ERROR_MARKER',
                       'SECRET_TITLE_MARKER'):
            self.assertNotIn(marker, blob)

    def test_cache_write_matches_dashboard_and_extended_drive_paths(self):
        conn = self.make_db()
        conn.execute("ALTER TABLE proxy_request_logs ADD COLUMN cache_creation_tokens INTEGER DEFAULT 17")
        self.add_codex([('thread-1', '//?/D:/project')])
        self.add_log(conn, 1234, app='codex', session='thread-1', input_tokens=10)
        result = usage_recap.collect_recap(conn, [], [], None, home=self.home)
        self.assertEqual(result['projects'][0]['path'], 'D:/project')
        self.assertEqual(result['projects'][0]['tokens'], 27)

    def test_apps_and_where_filters_are_applied_and_preserved(self):
        conn = self.make_db()
        self.add_codex([('thr-1', '/work/p')])
        self.add_claude(CLAUDE_A, '/work/p')
        self.add_log(conn, 1000, session=CLAUDE_A)
        self.add_log(conn, 2000, session=CLAUDE_A)
        self.add_log(conn, 3000, app='codex', session='thr-1')
        conn.commit()
        where = ['created_at >= ?', 'created_at < ?']
        params = [1500, 2500]
        result = usage_recap.collect_recap(
            conn, where, params, ['claude'], home=self.home
        )
        self.assertEqual(where, ['created_at >= ?', 'created_at < ?'])
        self.assertEqual(params, [1500, 2500])
        self.assertEqual(result['log_requests'], 1)
        self.assertEqual(result['unmatched_requests'], 0)
        self.assertEqual(len(result['projects']), 1)
        self.assertEqual(result['projects'][0]['path'], '/work/p')
        self.assertEqual(result['projects'][0]['requests'], 1)
        self.assertEqual(result['projects'][0]['sessions'][0]['last'], 2000)

        all_apps = usage_recap.collect_recap(conn, [], [], None, home=self.home)
        self.assertEqual(all_apps['log_requests'], 3)
        self.assertEqual(all_apps['projects'][0]['requests'], 3)

    def test_codex_state_db_falls_back_to_latest_version(self):
        conn = self.make_db()
        codex_dir = self.home / '.codex'
        codex_dir.mkdir(parents=True, exist_ok=True)
        for name, cwd in (('state_4.sqlite', '/old'), ('state_6.sqlite', '/new')):
            db = sqlite3.connect(codex_dir / name)
            db.execute('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT)')
            db.execute('INSERT INTO threads (id, cwd) VALUES (?, ?)', ('thr-v6', cwd))
            db.commit()
            db.close()
        self.add_log(conn, 1000, app='codex', session='thr-v6')
        conn.commit()
        result = usage_recap.collect_recap(conn, [], [], None, home=self.home)
        self.assertEqual(result['unmatched_requests'], 0)
        self.assertEqual(len(result['projects']), 1)
        self.assertEqual(result['projects'][0]['path'], '/new')

    def test_session_limit_marks_truncated_and_unmatched(self):
        conn = self.make_db()
        self.add_codex([('thr-1', '/work/p')])
        self.add_claude(CLAUDE_A, '/work/p')
        for when in (1000, 2000):
            self.add_log(conn, when, app='codex', session='thr-1')
        self.add_log(conn, 3000, session=CLAUDE_A)
        conn.commit()
        with patch.object(usage_recap, 'MAX_SESSIONS', 1):
            result = usage_recap.collect_recap(conn, [], [], None, home=self.home)
        self.assertTrue(result['truncated'])
        self.assertEqual(result['log_requests'], 3)
        self.assertEqual(len(result['projects']), 1)
        self.assertEqual(result['projects'][0]['requests'], 2)
        self.assertEqual(result['projects'][0]['sessions'][0]['id'], 'thr-1')
        self.assertEqual(result['unmatched_requests'], 1)

    def test_rejects_traversal_relative_and_mismatched_metadata(self):
        conn = self.make_db()
        self.add_codex([
            ('bad-1', '../secret'),
            ('bad-2', 'relative/path'),
            ('good-1', '/work/ok'),
        ])
        outside_uuid = str(uuid.uuid4())
        outside = self.dir / 'outside' / (outside_uuid + '.jsonl')
        outside.parent.mkdir(parents=True)
        outside.write_text(json.dumps({
            'sessionId': outside_uuid, 'cwd': '/work/escaped',
        }) + '\n', encoding='utf-8')

        trav_uuid = str(uuid.uuid4())
        self.add_claude(trav_uuid, '/work/../etc')
        mismatch_uuid = str(uuid.uuid4())
        self.add_claude(mismatch_uuid, '/work/mismatch',
                        session_field=str(uuid.uuid4()))
        good_claude = str(uuid.uuid4())
        self.add_claude(good_claude, '/work/ok')

        self.add_log(conn, 1000, app='codex', session='bad-1')
        self.add_log(conn, 1000, app='codex', session='bad-2')
        self.add_log(conn, 1000, app='codex', session='good-1')
        self.add_log(conn, 1000, session=outside_uuid)
        self.add_log(conn, 1000, session=trav_uuid)
        self.add_log(conn, 1000, session=mismatch_uuid)
        self.add_log(conn, 1000, session=good_claude)
        self.add_log(conn, 1000, session='../' + good_claude)
        conn.commit()

        result = usage_recap.collect_recap(conn, [], [], None, home=self.home)
        self.assertEqual(result['log_requests'], 8)
        self.assertEqual(len(result['projects']), 1)
        self.assertEqual(result['projects'][0]['path'], '/work/ok')
        self.assertEqual(result['projects'][0]['requests'], 2)
        self.assertEqual(result['unmatched_requests'], 6)

    def test_bounded_head_read_extracts_leading_metadata_only(self):
        conn = self.make_db()
        long_uuid = '44444444-4444-4444-8444-444444444444'
        path = self.add_claude(
            long_uuid, '/work/long', prefix_bytes=usage_recap.CLAUDE_HEAD_BYTES * 2
        )
        self.assertGreater(path.stat().st_size, usage_recap.CLAUDE_HEAD_BYTES)
        self.add_log(conn, 1000, session=long_uuid)
        conn.commit()
        result = usage_recap.collect_recap(conn, [], [], None, home=self.home)
        self.assertEqual(result['projects'][0]['path'], '/work/long')
        self.assertNotIn('SECRET_DIALOGUE_MARKER', json.dumps(result))

    def test_missing_schema_or_bad_metadata_sources_degrade(self):
        conn = self.make_db('CREATE TABLE other (id INTEGER);')
        self.assertEqual(
            usage_recap.collect_recap(conn, [], [], None, home=self.home),
            {'projects': [], 'unmatched_requests': 0,
             'log_requests': 0, 'truncated': False},
        )

        conn2 = self.make_db_without_session()
        self.assertEqual(
            usage_recap.collect_recap(conn2, [], [], None, home=self.home),
            {'projects': [], 'unmatched_requests': 0,
             'log_requests': 0, 'truncated': False},
        )

        db = self.make_db()
        self.add_log(db, 1000, app='codex', session='thr-1')
        self.add_log(db, 2000, session=CLAUDE_A)
        db.commit()
        # Corrupt Codex state DB and a wrong-schema Claude directory.
        codex = self.home / '.codex' / 'state_5.sqlite'
        codex.parent.mkdir(parents=True)
        codex.write_text('not a database', encoding='utf-8')
        (self.home / '.claude' / 'projects' / 'x').mkdir(parents=True)
        result = usage_recap.collect_recap(db, [], [], None, home=self.home)
        self.assertEqual(result['log_requests'], 2)
        self.assertEqual(result['unmatched_requests'], 2)
        self.assertEqual(result['projects'], [])

    def make_db_without_session(self):
        db = self.dir / 'legacy.db'
        conn = sqlite3.connect(db)
        self.addCleanup(conn.close)
        conn.execute(
            'CREATE TABLE proxy_request_logs (app_type TEXT, created_at INTEGER)'
        )
        conn.commit()
        return conn


if __name__ == '__main__':
    unittest.main()
