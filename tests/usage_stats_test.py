import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import uuid
from datetime import date, datetime, time, timedelta
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'mods/better-sidebar/usage_stats.py'
sys.path.insert(0, str(ROOT / 'mods/better-sidebar'))
import usage_stats

NOW = datetime(2026, 12, 22, 12, 0, 0)
TODAY = NOW.date()

SECRET_MARKERS = (
    'SECRET_ERROR_MESSAGE_VALUE',
    'SECRET_SETTINGS_CONFIG_VALUE',
    'SECRET_META_VALUE',
    'SECRET_LAST_ERROR_VALUE',
)

DDL = """
CREATE TABLE proxy_request_logs (
    request_id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    app_type TEXT NOT NULL,
    model TEXT NOT NULL,
    request_model TEXT,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    cache_creation_tokens INTEGER NOT NULL,
    input_cost_usd TEXT NOT NULL DEFAULT '0',
    output_cost_usd TEXT NOT NULL DEFAULT '0',
    cache_read_cost_usd TEXT NOT NULL DEFAULT '0',
    cache_creation_cost_usd TEXT NOT NULL DEFAULT '0',
    total_cost_usd TEXT NOT NULL,
    latency_ms INTEGER NOT NULL,
    first_token_ms INTEGER,
    duration_ms INTEGER,
    status_code INTEGER NOT NULL,
    error_message TEXT,
    session_id TEXT,
    provider_type TEXT,
    is_streaming INTEGER NOT NULL DEFAULT 1,
    cost_multiplier TEXT NOT NULL DEFAULT '1',
    created_at INTEGER NOT NULL,
    data_source TEXT NOT NULL DEFAULT 'proxy',
    pricing_model TEXT,
    input_token_semantics INTEGER NOT NULL DEFAULT 2,
    reasoning_effort TEXT,
    pricing_tier TEXT
);

CREATE TABLE usage_daily_rollups (
    date TEXT NOT NULL,
    app_type TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    request_model TEXT NOT NULL,
    pricing_model TEXT NOT NULL,
    request_count INTEGER NOT NULL,
    success_count INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    cache_creation_tokens INTEGER NOT NULL,
    total_cost_usd TEXT NOT NULL,
    avg_latency_ms INTEGER NOT NULL,
    input_token_semantics INTEGER NOT NULL,
    PRIMARY KEY (date, app_type, provider_id, model, request_model, pricing_model)
);

CREATE TABLE provider_health (
    provider_id TEXT NOT NULL,
    app_type TEXT NOT NULL,
    is_healthy INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL,
    last_success_at TEXT,
    last_failure_at TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (provider_id, app_type)
);

CREATE TABLE providers (
    id TEXT NOT NULL,
    app_type TEXT NOT NULL,
    name TEXT NOT NULL,
    settings_config TEXT NOT NULL,
    is_current BOOLEAN NOT NULL DEFAULT 0,
    limit_daily_usd TEXT,
    limit_monthly_usd TEXT,
    meta TEXT NOT NULL,
    PRIMARY KEY (id, app_type)
);
"""


def day_at(days_ago, hour=12):
    return datetime.combine(TODAY - timedelta(days=days_ago), time(hour, 0))


class UsageStatsTest(unittest.TestCase):
    def setUp(self):
        directory = ROOT / '.tmp/verification'
        directory.mkdir(parents=True, exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=directory)
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.db = self.dir / 'cc-switch.db'

    def make_db(self, path=None, wal=False, user_version=31, include_providers=True):
        path = Path(path) if path else self.db
        conn = sqlite3.connect(path)
        self.addCleanup(conn.close)
        if wal:
            conn.execute('PRAGMA journal_mode=WAL')
            conn.execute('PRAGMA wal_autocheckpoint=0')
        conn.executescript(DDL)
        if not include_providers:
            conn.execute('DROP TABLE providers')
            conn.execute('DROP TABLE provider_health')
        conn.execute('PRAGMA user_version = %d' % int(user_version))
        conn.commit()
        return conn

    def add_log(self, conn, when, *, app='claude', model='m1', provider='p1',
                semantics=2, input_tokens=0, output_tokens=0, cache_read=0,
                cache_creation=0, cost='0', status=200, latency=100):
        conn.execute(
            'INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, '
            'input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, '
            'total_cost_usd, latency_ms, status_code, created_at, input_token_semantics, '
            'error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (
                uuid.uuid4().hex, provider, app, model, input_tokens, output_tokens,
                cache_read, cache_creation, cost, latency, status, int(when.timestamp()),
                semantics, 'SECRET_ERROR_MESSAGE_VALUE',
            ),
        )

    def add_rollup(self, conn, day, *, app='claude', model='m1', provider='p1',
                   request_count=1, success_count=1, input_tokens=0, output_tokens=0,
                   cache_read=0, cache_creation=0, cost='0', avg_latency_ms=100,
                   semantics=2):
        if isinstance(day, date):
            day = day.isoformat()
        conn.execute(
            'INSERT INTO usage_daily_rollups (date, app_type, provider_id, model, '
            'request_model, pricing_model, request_count, success_count, input_tokens, '
            'output_tokens, cache_read_tokens, cache_creation_tokens, total_cost_usd, '
            'avg_latency_ms, input_token_semantics) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (
                day, app, provider, model, '', '', request_count, success_count,
                input_tokens, output_tokens, cache_read, cache_creation, cost,
                avg_latency_ms, semantics,
            ),
        )

    def add_provider(self, conn, provider_id, *, app='claude', name='Provider',
                     is_current=0, limit_daily_usd=None, limit_monthly_usd=None):
        conn.execute(
            'INSERT INTO providers (id, app_type, name, settings_config, is_current, '
            'limit_daily_usd, limit_monthly_usd, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            (
                provider_id, app, name, 'SECRET_SETTINGS_CONFIG_VALUE', is_current,
                limit_daily_usd, limit_monthly_usd, 'SECRET_META_VALUE',
            ),
        )

    def add_health(self, conn, provider_id, *, app='claude', is_healthy=1,
                   consecutive_failures=0, last_success_at=None, last_failure_at=None,
                   updated_at='2026-12-22T00:00:00Z'):
        conn.execute(
            'INSERT INTO provider_health (provider_id, app_type, is_healthy, '
            'consecutive_failures, last_success_at, last_failure_at, last_error, updated_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            (
                provider_id, app, is_healthy, consecutive_failures, last_success_at,
                last_failure_at, 'SECRET_LAST_ERROR_VALUE', updated_at,
            ),
        )

    def collect(self, window='7d', **kwargs):
        kwargs.setdefault('now', NOW)
        return usage_stats.collect(window, db_path=self.db, **kwargs)

    # ------------------------------------------------------------------

    def test_normalize_tokens_semantics(self):
        self.assertEqual(usage_stats.normalize_tokens(1000, 400, 1), (600, 1000))
        self.assertEqual(usage_stats.normalize_tokens(100, 200, 1), (0, 200))
        self.assertEqual(usage_stats.normalize_tokens(200, 300, 2), (200, 500))
        self.assertEqual(usage_stats.normalize_tokens(100, 50, 0), (100, 150))

    def test_semantics_0_1_2_normalization_and_flags(self):
        conn = self.make_db()
        # semantics 1: input already includes cache_read
        self.add_log(conn, NOW, app='codex', model='codex-auto-review', semantics=1,
                     input_tokens=1000, cache_read=400, cache_creation=100,
                     output_tokens=50, cost='0', status=200, latency=100)
        # semantics 2: input excludes cache_read
        self.add_log(conn, NOW, app='claude', model='m2', semantics=2,
                     input_tokens=200, cache_read=300, cache_creation=10,
                     output_tokens=20, cost='0.12', status=500, latency=100)
        # legacy rollup with unknown semantics 0 (treated as excluding cache_read)
        self.add_rollup(conn, TODAY - timedelta(days=1), app='claude', model='m-old',
                        request_count=2, success_count=2, input_tokens=100,
                        output_tokens=30, cache_read=50, cache_creation=5,
                        cost='0.01', avg_latency_ms=200, semantics=0)
        conn.commit()

        result = self.collect('7d')
        self.assertEqual(result['status'], 'ok')
        totals = result['totals']
        self.assertEqual(totals['requests'], 4)
        self.assertEqual(totals['success_requests'], 3)
        self.assertEqual(totals['non_200_requests'], 1)
        self.assertAlmostEqual(totals['non_200_ratio'], 0.25)
        self.assertEqual(totals['uncached_input_tokens'], 900)
        self.assertEqual(totals['total_input_tokens'], 1650)
        self.assertEqual(totals['cache_read_tokens'], 750)
        self.assertEqual(totals['cache_creation_tokens'], 115)
        self.assertEqual(totals['output_tokens'], 100)
        self.assertEqual(totals['total_tokens'], 1750)
        self.assertAlmostEqual(totals['cache_hit_rate'], round(750 / 1650, 6))
        self.assertAlmostEqual(totals['cost_usd'], 0.13)
        self.assertEqual(totals['zero_cost_requests'], 1)
        self.assertAlmostEqual(totals['avg_latency_ms'], 150.0)
        self.assertTrue(result['mixed_semantics'])
        self.assertEqual(result['unknown_semantics_rows'], 1)
        self.assertEqual(result['semantics_rows'], {'0': 1, '1': 1, '2': 1})
        providers = {(item['app_type'], item['provider_id']): item
                     for item in result['by_provider']}
        self.assertEqual(set(providers), {('claude', 'p1'), ('codex', 'p1')})
        self.assertEqual(providers[('claude', 'p1')]['requests'], 3)
        self.assertEqual(providers[('codex', 'p1')]['requests'], 1)
        self.assertAlmostEqual(providers[('claude', 'p1')]['cost_usd'], 0.13)

    def test_non_overlapping_rollup_and_log_stitching(self):
        conn = self.make_db()
        # rollups: D-3, D-2 (also present in logs), D-7 (outside 7d)
        self.add_rollup(conn, TODAY - timedelta(days=3), request_count=5, success_count=5,
                        input_tokens=100, cost='0.05')
        self.add_rollup(conn, TODAY - timedelta(days=2), request_count=7, success_count=7,
                        input_tokens=70, cost='0.07')
        self.add_rollup(conn, TODAY - timedelta(days=7), request_count=10, success_count=10,
                        input_tokens=10, cost='0.10')
        # overlapping logs on D-2 must be excluded
        for _ in range(4):
            self.add_log(conn, day_at(2), input_tokens=10, output_tokens=1, cost='0.01')
        for _ in range(2):
            self.add_log(conn, day_at(1), input_tokens=10, output_tokens=1, cost='0.01')
        self.add_log(conn, day_at(0), input_tokens=10, output_tokens=1, cost='0.01')
        self.add_log(conn, day_at(40), input_tokens=10, output_tokens=1, cost='0.01')
        conn.commit()

        today_result = self.collect('today')
        self.assertEqual(today_result['start_date'], '2026-12-22')
        self.assertEqual(today_result['end_date'], '2026-12-22')
        self.assertEqual(today_result['totals']['requests'], 1)
        self.assertEqual(today_result['totals']['total_input_tokens'], 10)

        week = self.collect('7d')
        self.assertEqual(week['start_date'], '2026-12-16')
        self.assertEqual(week['totals']['requests'], 15)  # 5 + 7 rollup, 2 + 1 logs
        self.assertEqual(week['totals']['total_input_tokens'], 200)
        self.assertEqual(week['totals']['output_tokens'], 3)
        self.assertAlmostEqual(week['totals']['cost_usd'], 0.15)  # 0.05 + 0.07 rollup, 0.02 + 0.01 logs
        self.assertEqual(week['sources'], {
            'rollup_rows': 2,
            'rollup_days': 2,
            'log_rows': 3,
            'log_days': 2,
            'overlap_days_excluded': 1,
        })
        daily = {item['date']: item for item in week['daily']}
        self.assertEqual(sorted(daily), ['2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22'])
        self.assertEqual(daily['2026-12-20']['source'], 'rollup')
        self.assertEqual(daily['2026-12-20']['requests'], 7)  # not 7 + 4
        self.assertEqual(daily['2026-12-21']['source'], 'logs')
        self.assertEqual(daily['2026-12-22']['source'], 'logs')
        self.assertEqual(sum(item['requests'] for item in week['daily']), 15)

        month = self.collect('30d')
        self.assertEqual(month['start_date'], '2026-11-23')
        self.assertEqual(month['totals']['requests'], 25)  # adds D-7 rollup (10)
        self.assertEqual(month['totals']['total_input_tokens'], 210)

        all_time = self.collect('all')
        self.assertIsNone(all_time['start_date'])
        self.assertEqual(all_time['totals']['requests'], 26)  # adds D-40 log (1)
        self.assertEqual(all_time['totals']['total_input_tokens'], 220)
        self.assertEqual(all_time['sources']['overlap_days_excluded'], 1)

    def test_wal_uncheckpointed_rows_are_read(self):
        conn = self.make_db(wal=True)
        self.add_log(conn, NOW, input_tokens=100, output_tokens=10, cost='0.02')
        conn.commit()
        wal_path = Path(str(self.db) + '-wal')
        self.assertTrue(wal_path.exists())
        self.assertGreater(wal_path.stat().st_size, 0)

        first = self.collect('today')
        self.assertEqual(first['status'], 'ok')
        self.assertEqual(first['totals']['requests'], 1)
        self.assertEqual(first['totals']['total_input_tokens'], 100)
        fingerprint_before = first['fingerprint']

        self.add_log(conn, NOW, input_tokens=50, output_tokens=5, cost='0.01')
        conn.commit()
        second = self.collect('today', previous_fingerprint=fingerprint_before)
        self.assertNotIn('unchanged', second)
        self.assertNotEqual(second['fingerprint'], fingerprint_before)
        self.assertEqual(second['totals']['requests'], 2)
        self.assertEqual(second['totals']['total_input_tokens'], 150)

    def test_fingerprint_hit_skips_sql_and_invalidates_per_window(self):
        conn = self.make_db()
        self.add_log(conn, NOW, input_tokens=10)
        conn.commit()
        first = self.collect('today')
        fingerprint = first['fingerprint']

        with patch.object(usage_stats.sqlite3, 'connect',
                          side_effect=AssertionError('must not open the database')) as connect:
            cached = self.collect('today', previous_fingerprint=fingerprint)
            connect.assert_not_called()
        self.assertEqual(cached, {'unchanged': True, 'fingerprint': fingerprint})

        switched = self.collect('7d', previous_fingerprint=fingerprint)
        self.assertNotIn('unchanged', switched)
        self.assertEqual(switched['status'], 'ok')
        self.assertNotEqual(switched['fingerprint'], fingerprint)

        self.add_log(conn, NOW, input_tokens=5)
        conn.commit()
        changed = self.collect('today', previous_fingerprint=fingerprint)
        self.assertNotIn('unchanged', changed)
        self.assertNotEqual(changed['fingerprint'], fingerprint)
        self.assertEqual(changed['totals']['requests'], 2)

    def test_missing_database_is_unavailable(self):
        missing = self.dir / 'absent.db'
        result = usage_stats.collect('today', db_path=missing, now=NOW)
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(result['reason'], 'missing_db')
        self.assertNotIn('totals', result)
        self.assertFalse(missing.exists())

    def test_corrupt_database_is_unavailable(self):
        self.db.write_bytes(b'this is not a sqlite database at all\n' * 50)
        result = self.collect('today')
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(result['reason'], 'corrupt_db')
        self.assertNotIn('totals', result)
        self.assertNotIn('detail', result)

    def test_locked_database_is_unavailable(self):
        conn = self.make_db()
        self.add_log(conn, NOW, input_tokens=10)
        conn.commit()
        conn.execute('BEGIN EXCLUSIVE')
        self.addCleanup(conn.rollback)
        result = self.collect('today')
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(result['reason'], 'db_locked')
        self.assertNotIn('totals', result)

    def test_missing_column_degrades(self):
        conn = self.make_db()
        conn.execute('ALTER TABLE proxy_request_logs DROP COLUMN latency_ms')
        conn.commit()
        result = self.collect('today')
        self.assertEqual(result['status'], 'degraded')
        self.assertEqual(result['reason'], 'schema_changed')
        self.assertEqual(result['missing_tables'], [])
        self.assertIn('latency_ms', result['missing_columns']['proxy_request_logs'])
        self.assertNotIn('totals', result)

    def test_missing_table_degrades(self):
        other = self.dir / 'no-rollups.db'
        conn = self.make_db(path=other)
        conn.execute('DROP TABLE usage_daily_rollups')
        conn.commit()
        result = usage_stats.collect('today', db_path=other, now=NOW)
        self.assertEqual(result['status'], 'degraded')
        self.assertEqual(result['reason'], 'schema_changed')
        self.assertEqual(result['missing_tables'], ['usage_daily_rollups'])
        self.assertEqual(result['missing_columns'], {})
        self.assertNotIn('totals', result)

    def test_user_version_mismatch_degrades_with_data(self):
        conn = self.make_db(user_version=30)
        self.add_log(conn, NOW, input_tokens=10)
        conn.commit()
        result = self.collect('today')
        self.assertEqual(result['status'], 'degraded')
        self.assertEqual(result['reason'], 'user_version_mismatch')
        self.assertEqual(result['user_version'], 30)
        self.assertEqual(result['expected_user_version'], 31)
        self.assertEqual(result['totals']['requests'], 1)
        self.assertTrue(any('user_version_mismatch' in item for item in result['warnings']))

    def test_missing_optional_tables_still_ok(self):
        conn = self.make_db(include_providers=False)
        self.add_log(conn, NOW, input_tokens=10)
        conn.commit()
        result = self.collect('today')
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['totals']['requests'], 1)
        self.assertEqual(result['providers'], [])

    def test_email_masking_and_sensitive_columns_not_read(self):
        self.assertEqual(
            usage_stats.mask_provider_name('Alice.Smith+tag@Example.COM (Work)'),
            'A***@Example.COM (Work)',
        )
        self.assertEqual(
            usage_stats.mask_provider_name('first@a.io / second@b.org'),
            'f***@a.io / s***@b.org',
        )
        self.assertEqual(usage_stats.mask_provider_name('no-email-provider'),
                         'no-email-provider')

        conn = self.make_db()
        self.add_provider(conn, 'p1', app='claude', name='Alice.Smith+tag@Example.COM (Work)',
                          is_current=1, limit_daily_usd='10.5', limit_monthly_usd=None)
        self.add_provider(conn, 'p2', app='codex', name='Plain Provider', is_current=0)
        self.add_health(conn, 'p1', app='claude', is_healthy=0, consecutive_failures=3,
                        last_success_at='2026-12-20T00:00:00Z',
                        last_failure_at='2026-12-22T01:02:03Z',
                        updated_at='2026-12-22T01:02:03Z')
        self.add_log(conn, NOW, provider='p1', input_tokens=10)
        conn.commit()

        result = self.collect('today')
        self.assertEqual(result['status'], 'ok')
        providers = {item['id']: item for item in result['providers']}
        self.assertEqual(providers['p1']['name'], 'A***@Example.COM (Work)')
        self.assertTrue(providers['p1']['is_current'])
        self.assertEqual(providers['p1']['limit_daily_usd'], 10.5)
        self.assertIsNone(providers['p1']['limit_monthly_usd'])
        self.assertIs(providers['p1']['is_healthy'], False)
        self.assertEqual(providers['p1']['consecutive_failures'], 3)
        self.assertEqual(providers['p1']['last_failure_at'], '2026-12-22T01:02:03Z')
        self.assertIsNone(providers['p2']['is_healthy'])

        serialized = json.dumps(result, ensure_ascii=False)
        self.assertNotIn('Alice.Smith', serialized)
        for marker in SECRET_MARKERS:
            self.assertNotIn(marker, serialized)
        for banned in ('settings_config', 'error_message', 'last_error', 'meta'):
            self.assertNotIn(banned, serialized)

        self.assertNotIn('error_message', usage_stats.COLUMN_WHITELIST['proxy_request_logs'])
        self.assertNotIn('meta', usage_stats.COLUMN_WHITELIST['providers'])
        self.assertNotIn('settings_config', usage_stats.COLUMN_WHITELIST['providers'])
        self.assertNotIn('last_error', usage_stats.COLUMN_WHITELIST['provider_health'])

    def test_cli_outputs_json_and_fingerprint_roundtrip(self):
        conn = self.make_db()
        self.add_log(conn, datetime.now(), input_tokens=10, output_tokens=2, cost='0.01')
        conn.commit()

        base = [sys.executable, '-I', '-B', '-X', 'utf8', str(SCRIPT)]

        proc = subprocess.run(
            base + ['--window', 'today', '--db', str(self.db)],
            capture_output=True, text=True, encoding='utf-8', cwd=str(ROOT),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data['status'], 'ok')
        self.assertEqual(data['window'], 'today')
        self.assertEqual(data['totals']['requests'], 1)
        fingerprint = data['fingerprint']

        proc_cached = subprocess.run(
            base + ['--window', 'today', '--db', str(self.db),
                    '--fingerprint', fingerprint],
            capture_output=True, text=True, encoding='utf-8', cwd=str(ROOT),
        )
        self.assertEqual(proc_cached.returncode, 0, proc_cached.stderr)
        self.assertEqual(json.loads(proc_cached.stdout),
                         {'unchanged': True, 'fingerprint': fingerprint})

        proc_missing = subprocess.run(
            base + ['--window', 'today', '--db', str(self.dir / 'missing.db')],
            capture_output=True, text=True, encoding='utf-8', cwd=str(ROOT),
        )
        self.assertEqual(proc_missing.returncode, 0, proc_missing.stderr)
        missing = json.loads(proc_missing.stdout)
        self.assertEqual(missing['status'], 'unavailable')
        self.assertEqual(missing['reason'], 'missing_db')


    def test_14d_window_covers_two_weeks(self):
        conn = self.make_db()
        self.add_log(conn, day_at(10), input_tokens=10)
        self.add_log(conn, day_at(20), input_tokens=10)
        conn.commit()
        two_weeks = self.collect('14d')
        self.assertEqual(two_weeks['status'], 'ok')
        self.assertEqual(two_weeks['totals']['requests'], 1)
        self.assertEqual(two_weeks['start_date'], (TODAY - timedelta(days=13)).isoformat())

    def test_app_filter_scopes_totals_and_keeps_available_apps(self):
        conn = self.make_db()
        self.add_log(conn, NOW, app='claude', model='m1', input_tokens=100, cost='0.1')
        self.add_log(conn, NOW, app='codex', model='m2', semantics=1, input_tokens=500,
                     cache_read=300, output_tokens=10, cost='0.2')
        conn.commit()
        filtered = self.collect('today', app='codex')
        self.assertEqual(filtered['status'], 'ok')
        self.assertEqual(filtered['app_filter'], ['codex'])
        self.assertEqual(filtered['totals']['requests'], 1)
        self.assertEqual(filtered['totals']['total_input_tokens'], 500)
        self.assertEqual(filtered['totals']['uncached_input_tokens'], 200)
        self.assertEqual([item['app_type'] for item in filtered['by_app']], ['codex'])
        self.assertEqual(filtered['available_apps'], ['codex', 'claude'])
        self.assertEqual(filtered['sources_by_app'], [
            {'app_type': 'codex', 'data_source': 'proxy', 'requests': 1},
        ])

        other = self.collect('today', app='claude')
        self.assertNotEqual(filtered['fingerprint'], other['fingerprint'])
        self.assertEqual(other['totals']['requests'], 1)
        with patch.object(usage_stats.sqlite3, 'connect',
                          side_effect=AssertionError('must not open the database')):
            cached = self.collect('today', previous_fingerprint=filtered['fingerprint'], app='codex')
        self.assertTrue(cached.get('unchanged'))
        self.assertEqual(self.collect('today', app='bad app!')['reason'], 'invalid_app')

    def test_recent_logs_are_limited_ordered_and_filtered(self):
        conn = self.make_db()
        for hour in range(45):
            when = datetime.combine(TODAY, time(hour % 24)) + timedelta(seconds=hour)
            self.add_log(conn, when, app='claude', model='m1', input_tokens=100, output_tokens=5,
                         cache_read=100, cache_creation=10, semantics=2, cost='0.001')
        self.add_log(conn, datetime.combine(TODAY, time(23, 59, 59)), app='codex', model='m2', semantics=1, input_tokens=200,
                     output_tokens=7, cache_read=50, cost='0', status=500)
        conn.commit()

        result = self.collect('today')
        self.assertEqual(len(result['recent_logs']), usage_stats.RECENT_LOGS_LIMIT)
        self.assertTrue(result['recent_logs_truncated'])
        newest = result['recent_logs'][0]
        self.assertEqual(newest['app_type'], 'codex')
        self.assertEqual(newest['status_code'], 500)
        self.assertEqual(newest['uncached_input_tokens'], 150)
        self.assertEqual(newest['cache_hit_rate'], round(50 / 200, 6))
        self.assertEqual(newest['cost_usd'], 0.0)
        for forbidden in ('error_message', 'session_id', 'settings_config', 'meta'):
            self.assertNotIn(forbidden, newest)

        only_codex = self.collect('today', app='codex')
        self.assertEqual(len(only_codex['recent_logs']), 1)
        self.assertFalse(only_codex['recent_logs_truncated'])
        self.assertEqual(only_codex['recent_logs'][0]['app_type'], 'codex')

    def test_sources_by_app_separates_proxy_and_session_rows(self):
        conn = self.make_db()
        self.add_log(conn, NOW, app='claude', input_tokens=10, cost='0.01')
        conn.execute("UPDATE proxy_request_logs SET data_source = 'proxy'")
        conn.execute(
            'INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, '
            'input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, '
            'total_cost_usd, latency_ms, status_code, created_at, input_token_semantics, '
            'data_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (uuid.uuid4().hex, 'p1', 'codex', 'gpt-5', 100, 5, 50, 0, '0', 100, 200,
             int(NOW.timestamp()), 1, 'codex_session'),
        )
        conn.commit()
        result = self.collect('today')
        self.assertEqual(result['sources_by_app'], [
            {'app_type': 'claude', 'data_source': 'proxy', 'requests': 1},
            {'app_type': 'codex', 'data_source': 'codex_session', 'requests': 1},
        ])

    def test_provider_health_matches_provider_id_and_app_type(self):
        conn = self.make_db()
        self.add_provider(conn, 'same', app='claude', name='Claude Provider', is_current=1)
        self.add_provider(conn, 'same', app='codex', name='Codex Provider', is_current=0)
        self.add_health(conn, 'same', app='claude', is_healthy=1)
        self.add_health(conn, 'same', app='codex', is_healthy=0, consecutive_failures=2)
        self.add_log(conn, NOW, app='claude', provider='same', input_tokens=10)
        conn.commit()
        providers = {(p['app_type'], p['id']): p for p in self.collect('today')['providers']}
        self.assertTrue(providers[('claude', 'same')]['is_healthy'])
        self.assertFalse(providers[('codex', 'same')]['is_healthy'])
        self.assertEqual(providers[('codex', 'same')]['consecutive_failures'], 2)


    def test_custom_date_range_and_multi_app_filters(self):
        conn = self.make_db()
        for d in range(10):
            self.add_log(conn, day_at(d), app='claude', input_tokens=10, cost='0.01')
            self.add_log(conn, day_at(d), app='codex', input_tokens=20, cost='0.02')
            self.add_log(conn, day_at(d), app='agy', input_tokens=30, cost='0.03')
        conn.commit()
        start = (TODAY - timedelta(days=3)).isoformat()
        end = (TODAY - timedelta(days=1)).isoformat()
        r = self.collect('custom', start_date=start, end_date=end, apps=['codex', 'agy'])
        self.assertEqual(r['status'], 'ok')
        self.assertEqual(r['window'], 'custom')
        self.assertEqual(r['start_date'], start)
        self.assertEqual(r['end_date'], end)
        self.assertEqual(r['app_filter'], ['agy', 'codex'])
        self.assertEqual(r['totals']['requests'], 6)
        self.assertEqual(sorted(a['app_type'] for a in r['by_app']), ['agy', 'codex'])
        self.assertEqual([x['app_type'] for x in r['recent_logs']][:2], ['claude', 'claude']) if False else None
        self.assertTrue(all(x['app_type'] in ('agy', 'codex') for x in r['recent_logs']))
        # reversed range is unavailable
        bad = self.collect('custom', start_date=end, end_date=start)
        self.assertEqual(bad['status'], 'unavailable')
        self.assertEqual(bad['reason'], 'invalid_range')
        # range and app list affect fingerprint
        same = self.collect('custom', start_date=start, end_date=end, apps=['agy', 'codex'])
        self.assertEqual(self.collect('custom', start_date=start, end_date=end, apps=['agy', 'codex'], previous_fingerprint=same['fingerprint']), {'unchanged': True, 'fingerprint': same['fingerprint']})
        other = self.collect('custom', start_date=start, end_date=end, apps=['claude'])
        self.assertNotEqual(same['fingerprint'], other['fingerprint'])


    def test_partial_rollup_coverage_dedups_per_date_app_provider_model(self):
        conn = self.make_db()
        day = TODAY - timedelta(days=1)
        # Rollup covers only (day, claude, p1, m1).
        self.add_rollup(conn, day, app='claude', provider='p1', model='m1',
                        request_count=2, success_count=1, input_tokens=100,
                        output_tokens=10, cost='0.05', avg_latency_ms=200)
        # Covered log rows on the same date must not be counted again.
        self.add_log(conn, day_at(1), app='claude', provider='p1', model='m1',
                     input_tokens=999, output_tokens=99, cost='9')
        # Uncovered keys on the same date (model / provider / app) must be kept.
        self.add_log(conn, day_at(1), app='claude', provider='p1', model='m2',
                     input_tokens=30, output_tokens=3, cost='0.02', status=500,
                     latency=50)
        self.add_log(conn, day_at(1), app='claude', provider='p2', model='m1',
                     input_tokens=40, cost='0.03')
        self.add_log(conn, day_at(1), app='codex', provider='p1', model='m1',
                     input_tokens=50, cost='0.04')
        # Invalid rollup dates are skipped with a warning instead of counted.
        self.add_rollup(conn, '2026-12-19x', app='claude', provider='p9',
                        model='bad', request_count=100, success_count=100,
                        input_tokens=5000, cost='5')
        conn.commit()

        result = self.collect('7d')
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['totals']['requests'], 5)
        self.assertEqual(result['totals']['success_requests'], 3)
        self.assertEqual(result['totals']['non_200_requests'], 2)
        self.assertEqual(result['totals']['total_input_tokens'], 220)
        self.assertEqual(result['totals']['output_tokens'], 13)
        self.assertAlmostEqual(result['totals']['cost_usd'], 0.14)
        self.assertIn('invalid_rollup_dates_skipped: 1', result['warnings'])

        daily = {item['date']: item for item in result['daily']}
        self.assertEqual(daily[day.isoformat()]['requests'], 5)
        self.assertEqual(daily[day.isoformat()]['total_input_tokens'], 220)

        provider_map = {(item['app_type'], item['provider_id']): item
                        for item in result['by_provider']}
        self.assertEqual(set(provider_map),
                         {('claude', 'p1'), ('claude', 'p2'), ('codex', 'p1')})
        self.assertEqual(provider_map[('claude', 'p1')]['requests'], 3)
        self.assertEqual(provider_map[('claude', 'p2')]['requests'], 1)
        self.assertEqual(provider_map[('codex', 'p1')]['requests'], 1)

        model_map = {item['model']: item for item in result['top_models']}
        self.assertEqual(model_map['m1']['requests'], 4)
        self.assertEqual(model_map['m2']['requests'], 1)

        self.assertEqual(result['available_apps'], ['claude', 'codex'])
        self.assertEqual(result['sources'], {
            'rollup_rows': 1,
            'rollup_days': 1,
            'log_rows': 3,
            'log_days': 1,
            'overlap_days_excluded': 1,
        })
        # Rollup semantics and log semantics remain separate records.
        self.assertEqual(result['semantics_rows'], {'2': 4})

    def test_partial_rollup_with_mixed_semantics_and_excluded_app(self):
        conn = self.make_db()
        day = (TODAY - timedelta(days=2)).isoformat()
        self.add_rollup(conn, day, app='claude', provider='p1', model='m1',
                        request_count=2, success_count=2, input_tokens=1000,
                        cache_read=400, cost='0.10', semantics=1)
        self.add_log(conn, day_at(2), app='claude', provider='p1', model='m1',
                     semantics=1, input_tokens=1000, cache_read=400, cost='9')
        self.add_log(conn, day_at(2), app='claude', provider='p1', model='m2',
                     semantics=1, input_tokens=600, cache_read=200, cost='0.01')
        self.add_log(conn, day_at(2), app='claude', provider='p1', model='m2',
                     semantics=2, input_tokens=50, cache_read=25, cost='0.01')
        self.add_log(conn, day_at(2), app='codex', provider='p1', model='m1',
                     semantics=1, input_tokens=300, cache_read=100, cost='0.02')
        conn.commit()

        result = self.collect('7d', app='claude')
        self.assertEqual(result['totals']['requests'], 4)
        self.assertEqual(result['totals']['uncached_input_tokens'], 1050)
        self.assertEqual(result['totals']['total_input_tokens'], 1675)
        self.assertEqual(result['totals']['cache_read_tokens'], 625)
        self.assertAlmostEqual(result['totals']['cost_usd'], 0.12)
        self.assertTrue(result['mixed_semantics'])
        # One rollup record (two requests) and two uncovered log records.
        self.assertEqual(result['semantics_rows'], {'1': 2, '2': 1})
        self.assertEqual(result['available_apps'], ['claude', 'codex'])
        models = {item['model']: item for item in result['top_models']}
        self.assertEqual(models['m1']['total_input_tokens'], 1000)
        self.assertEqual(models['m2']['total_input_tokens'], 675)
        self.assertEqual(models['m2']['uncached_input_tokens'], 450)
        self.assertEqual(
            [(item['app_type'], item['provider_id'], item['requests'])
             for item in result['by_provider']],
            [('claude', 'p1', 4)],
        )

    def test_by_provider_groups_and_orders_by_app_type_and_provider_id(self):
        conn = self.make_db()
        self.add_log(conn, NOW, app='claude', provider='p1', input_tokens=100)
        self.add_log(conn, NOW, app='codex', provider='p1', input_tokens=300)
        self.add_log(conn, NOW, app='claude', provider='p2', input_tokens=50)
        self.add_rollup(conn, TODAY - timedelta(days=1), app='codex', provider='p1',
                        request_count=2, success_count=2, input_tokens=100,
                        cost='0.02')
        conn.commit()

        result = self.collect('7d')
        self.assertEqual(
            [(item['app_type'], item['provider_id'], item['requests'])
             for item in result['by_provider']],
            [('codex', 'p1', 3), ('claude', 'p1', 1), ('claude', 'p2', 1)],
        )
        for item in result['by_provider']:
            self.assertIn('app_type', item)
            self.assertIn('provider_id', item)

        filtered = self.collect('7d', app='codex')
        self.assertEqual(
            [(item['app_type'], item['provider_id'], item['requests'])
             for item in filtered['by_provider']],
            [('codex', 'p1', 3)],
        )
        self.assertEqual(filtered['available_apps'], ['codex', 'claude'])

    def test_rollup_only_covers_matching_model_variants(self):
        conn = self.make_db()
        self.add_rollup(conn, TODAY, request_count=3)
        self.add_log(conn, NOW)
        conn.execute("UPDATE proxy_request_logs SET request_model='other'")
        self.add_log(conn, NOW)
        conn.commit()
        result = self.collect('today')
        self.assertEqual(result['totals']['requests'], 4)
        self.assertEqual(result['daily'][0]['source'], 'mixed')

    def test_log_queries_are_aggregated_or_bounded(self):
        conn = self.make_db()
        for _ in range(3):
            self.add_log(conn, NOW, input_tokens=10, cost='0.01')
        conn.commit()

        statements = []
        real_connect = sqlite3.connect

        def recording_connect(*args, **kwargs):
            wrapped = real_connect(*args, **kwargs)
            wrapped.set_trace_callback(statements.append)
            return wrapped

        with patch.object(usage_stats.sqlite3, 'connect', side_effect=recording_connect):
            result = self.collect('today')
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['totals']['requests'], 3)

        log_sql = [sql for sql in statements
                   if 'proxy_request_logs' in sql and not sql.lstrip().upper().startswith('PRAGMA')]
        self.assertTrue(log_sql)
        for sql in log_sql:
            upper = sql.upper()
            self.assertTrue(
                ' GROUP BY ' in upper or ' DISTINCT ' in upper or ' LIMIT ' in upper,
                sql,
            )


if __name__ == '__main__':
    unittest.main()
