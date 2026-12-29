import json
import shutil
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

    def make_db(self, path=None, wal=False, user_version=32, include_providers=True):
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
                cache_creation=0, cost='0', status=200, latency=100,
                first_token_ms=None, duration_ms=None, data_source='proxy'):
        conn.execute(
            'INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, '
            'input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, '
            'total_cost_usd, latency_ms, first_token_ms, duration_ms, status_code, '
            'created_at, input_token_semantics, data_source, error_message) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (
                uuid.uuid4().hex, provider, app, model, input_tokens, output_tokens,
                cache_read, cache_creation, cost, latency, first_token_ms, duration_ms,
                status, int(when.timestamp()), semantics, data_source,
                'SECRET_ERROR_MESSAGE_VALUE',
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
        self.assertEqual(result['expected_user_version'], 32)
        self.assertEqual(result['totals']['requests'], 1)
        self.assertTrue(any('user_version_mismatch' in item for item in result['warnings']))

    def test_newer_compatible_user_version_stays_ok(self):
        conn = self.make_db(user_version=33)
        self.add_log(conn, NOW, input_tokens=10)
        conn.commit()
        result = self.collect('today')
        self.assertEqual(result['status'], 'ok')
        self.assertNotIn('reason', result)
        self.assertEqual(result['user_version'], 33)
        self.assertEqual(result['expected_user_version'], 32)
        self.assertEqual(result['totals']['requests'], 1)
        self.assertTrue(any('user_version_newer' in item for item in result['warnings']))

    def test_recent_logs_works_without_request_id_column(self):
        conn = self.make_db()
        conn.execute('DROP TABLE proxy_request_logs')
        conn.execute(
            'CREATE TABLE proxy_request_logs ('
            'provider_id TEXT, app_type TEXT, model TEXT, '
            'input_tokens INTEGER, output_tokens INTEGER, '
            'cache_read_tokens INTEGER, cache_creation_tokens INTEGER, '
            'input_token_semantics INTEGER, total_cost_usd REAL, '
            'latency_ms REAL, first_token_ms REAL, status_code INTEGER, '
            'created_at INTEGER, data_source TEXT)'
        )
        conn.execute(
            'INSERT INTO proxy_request_logs '
            '(provider_id, app_type, model, input_tokens, output_tokens, '
            'cache_read_tokens, cache_creation_tokens, input_token_semantics, '
            'total_cost_usd, latency_ms, first_token_ms, status_code, created_at, data_source) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            ('p1', 'claude', 'm1', 10, 5, 0, 0, 2, 0.01, 100, None, 200, int(NOW.timestamp()), 'proxy'),
        )
        conn.commit()
        result = self.collect('today')
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(len(result['recent_logs']), 1)
        self.assertEqual(result['recent_logs'][0]['model'], 'm1')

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
        self.add_provider(conn, 'same', app='gemini', name='Gemini Provider')
        self.add_health(conn, 'same', app='claude', is_healthy=1)
        self.add_health(conn, 'same', app='codex', is_healthy=0, consecutive_failures=2)
        self.add_log(conn, NOW, app='claude', provider='same', input_tokens=10)
        conn.commit()
        providers = {(p['app_type'], p['id']): p for p in self.collect('today')['providers']}
        self.assertIsNone(providers[('gemini', 'same')]['is_healthy'])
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
        for i in range(5):
            self.add_log(conn, NOW - timedelta(hours=i), app='claude', input_tokens=10, cost='0.01')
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
        self.assertEqual(result['totals']['requests'], 5)

        log_sql = [sql for sql in statements
                   if 'proxy_request_logs' in sql and not sql.lstrip().upper().startswith('PRAGMA')]
        self.assertTrue(log_sql)
        for sql in log_sql:
            upper = sql.upper()
            self.assertTrue(
                ' GROUP BY ' in upper or ' DISTINCT ' in upper or ' LIMIT ' in upper,
                sql,
            )

        # Minute-precise ranges still only use aggregated or bounded log reads
        # and never touch daily rollups.
        statements.clear()
        with patch.object(usage_stats.sqlite3, 'connect', side_effect=recording_connect):
            detail = self.collect('24h')
        self.assertEqual(detail['status'], 'ok')
        self.assertTrue(detail['detail_only'])
        self.assertEqual(detail['totals']['requests'], 5)
        self.assertFalse(any(
            'usage_daily_rollups' in sql and not sql.lstrip().upper().startswith('PRAGMA')
            for sql in statements
        ))
        detail_sql = [sql for sql in statements
                      if 'proxy_request_logs' in sql and not sql.lstrip().upper().startswith('PRAGMA')]
        self.assertTrue(detail_sql)
        for sql in detail_sql:
            upper = sql.upper()
            self.assertTrue(
                ' GROUP BY ' in upper or ' DISTINCT ' in upper or ' LIMIT ' in upper,
                sql,
            )

    # ------------------------------------------------------------------
    # Rolling 24h, minute-precise custom ranges and opt-in recap
    # ------------------------------------------------------------------

    def test_rolling_24h_window_bounds_and_fingerprint_per_minute(self):
        conn = self.make_db()
        self.add_log(conn, NOW - timedelta(hours=24, seconds=1), input_tokens=1)
        self.add_log(conn, NOW - timedelta(hours=24), input_tokens=10)  # start inclusive
        self.add_log(conn, NOW - timedelta(hours=13), input_tokens=20)
        self.add_log(conn, NOW, input_tokens=40)  # now inclusive
        self.add_log(conn, NOW + timedelta(seconds=1), input_tokens=80)  # future
        # A rollup covering today must not be mixed into a rolling window.
        self.add_rollup(conn, TODAY, request_count=50, success_count=50, input_tokens=5000, cost='5')
        conn.commit()

        first = self.collect('24h')
        self.assertEqual(first['status'], 'ok')
        self.assertEqual(first['window'], '24h')
        self.assertTrue(first['detail_only'])
        self.assertEqual(first['start_at'], '2026-12-21T12:00')
        self.assertEqual(first['end_at'], '2026-12-22T12:00')
        self.assertEqual(first['start_date'], '2026-12-21')
        self.assertEqual(first['end_date'], '2026-12-22')
        self.assertEqual(first['totals']['requests'], 3)
        self.assertEqual(first['totals']['total_input_tokens'], 70)
        self.assertEqual(first['sources']['rollup_rows'], 0)
        self.assertEqual([item['date'] for item in first['daily']], ['2026-12-21', '2026-12-22'])

        later_in_minute = NOW + timedelta(seconds=45)
        # 12:00:45 still has the same 24h start (yesterday 12:00:45), i.e. the
        # same minute bucket and the same displayed range, so it is cached.
        cached = self.collect('24h', now=later_in_minute, previous_fingerprint=first['fingerprint'])
        self.assertEqual(cached, {'unchanged': True, 'fingerprint': first['fingerprint']})

        next_minute = NOW + timedelta(minutes=1)
        refreshed = self.collect('24h', now=next_minute, previous_fingerprint=first['fingerprint'])
        self.assertNotIn('unchanged', refreshed)
        self.assertNotEqual(refreshed['fingerprint'], first['fingerprint'])
        self.assertEqual(refreshed['start_at'], '2026-12-21T12:01')
        self.assertEqual(refreshed['end_at'], '2026-12-22T12:01')
        # The oldest request falls out and the request one second after NOW enters.
        self.assertEqual(refreshed['totals']['requests'], 3)

        two_minutes = NOW + timedelta(minutes=2)
        dropped = self.collect('24h', now=two_minutes, previous_fingerprint=refreshed['fingerprint'])
        self.assertNotIn('unchanged', dropped)
        self.assertEqual(dropped['totals']['requests'], 3)
        self.assertEqual(dropped['totals']['total_input_tokens'], 140)

        self.assertEqual(self.collect('24h', app='codex')['fingerprint'] != first['fingerprint'], True)
        self.assertTrue(usage_stats.WINDOWS['24h'] is None)

    def test_custom_minute_range_reads_only_exact_logs_and_flags_detail_only(self):
        conn = self.make_db()
        target_day = TODAY - timedelta(days=1)
        inside_start = datetime.combine(target_day, time(10, 30))
        self.add_log(conn, inside_start - timedelta(seconds=1), input_tokens=1)  # before start
        self.add_log(conn, inside_start, input_tokens=10, cost='0.01')  # start inclusive
        self.add_log(conn, datetime.combine(target_day, time(12, 0, 59)), input_tokens=20)
        self.add_log(conn, datetime.combine(target_day, time(12, 1)), input_tokens=2)  # after end minute
        # Rollups on the range's dates cannot be attributed to minutes.
        self.add_rollup(conn, target_day, request_count=7, success_count=7, input_tokens=700, cost='0.7')
        self.add_rollup(conn, target_day - timedelta(days=1), request_count=3, success_count=3,
                        input_tokens=300, cost='0.3')
        conn.commit()

        start = '2026-12-21T10:30'
        end = '2026-12-21T12:00'
        result = self.collect('custom', start_date=start, end_date=end)
        self.assertEqual(result['status'], 'ok')
        self.assertTrue(result['detail_only'])
        self.assertEqual(result['start_at'], start)
        self.assertEqual(result['end_at'], end)
        self.assertEqual(result['start_date'], '2026-12-21')
        self.assertEqual(result['end_date'], '2026-12-21')
        self.assertEqual(result['totals']['requests'], 2)
        self.assertEqual(result['totals']['total_input_tokens'], 30)
        self.assertEqual(result['sources']['rollup_rows'], 0)
        self.assertEqual([item['created_at'] for item in result['recent_logs']],
                         [int(datetime.combine(target_day, time(12, 0, 59)).timestamp()),
                          int(inside_start.timestamp())])

        # Date + minute and date-only start share the same bounds and fingerprint.
        date_start = self.collect('custom', start_date='2026-12-21', end_date=end)
        self.assertTrue(date_start['detail_only'])
        self.assertEqual(date_start['start_at'], '2026-12-21T00:00')
        self.assertEqual(date_start['totals']['requests'], 3)
        self.assertEqual(date_start['fingerprint'], self.collect(
            'custom', start_date='2026-12-21T00:00', end_date=end)['fingerprint'])
        self.assertNotEqual(date_start['totals']['requests'], self.collect(
            'custom', start_date='2026-12-21', end_date='2026-12-21')['totals']['requests'])
        date_only = self.collect('custom', start_date='2026-12-21', end_date='2026-12-21')
        self.assertNotIn('detail_only', date_only)
        self.assertNotIn('start_at', date_only)

        # Fixed historical bounds do not move as the clock advances.
        cached = self.collect('custom', start_date=start, end_date=end,
                              previous_fingerprint=result['fingerprint'])
        self.assertEqual(cached, {'unchanged': True, 'fingerprint': result['fingerprint']})
        moved = self.collect('custom', start_date=start, end_date=end,
                             now=NOW + timedelta(minutes=1),
                             previous_fingerprint=result['fingerprint'])
        self.assertEqual(moved, cached)

        # Reversed or empty minute ranges are rejected, including degenerate ones.
        for bad_start, bad_end in (
            ('2026-12-21T12:01', '2026-12-21T12:00'),
            ('2026-12-21T12:00:30', '2026-12-21T12:00'),
            ('2026-12-22T13:00', '2026-12-21T12:00'),
        ):
            bad = self.collect('custom', start_date=bad_start, end_date=bad_end)
            self.assertEqual((bad['status'], bad['reason']), ('unavailable', 'invalid_range'))
        same_minute = self.collect('custom', start_date='2026-12-21T12:00', end_date='2026-12-21T12:00')
        self.assertEqual(same_minute['status'], 'ok')
        self.assertEqual(same_minute['end_at'], '2026-12-21T12:00')

    def test_custom_end_now_is_clamped_to_current_minute(self):
        conn = self.make_db()
        self.add_log(conn, NOW - timedelta(minutes=5), input_tokens=10)
        self.add_log(conn, NOW + timedelta(seconds=1), input_tokens=1)  # future
        conn.commit()

        start = (TODAY - timedelta(days=1)).isoformat()
        first = self.collect('custom', start_date=start, end_date='now')
        self.assertEqual(first['status'], 'ok')
        self.assertTrue(first['detail_only'])
        self.assertEqual(first['start_at'], start + 'T00:00')
        self.assertEqual(first['end_at'], '2026-12-22T12:00')
        self.assertEqual(first['start_date'], start)
        self.assertEqual(first['end_date'], '2026-12-22')
        self.assertEqual(first['totals']['requests'], 1)

        cached = self.collect('custom', start_date=start, end_date='now',
                              now=NOW + timedelta(seconds=20),
                              previous_fingerprint=first['fingerprint'])
        self.assertEqual(cached, {'unchanged': True, 'fingerprint': first['fingerprint']})

        later = self.collect('custom', start_date=start, end_date='now',
                             now=NOW + timedelta(minutes=1),
                             previous_fingerprint=first['fingerprint'])
        self.assertNotIn('unchanged', later)
        self.assertNotEqual(later['fingerprint'], first['fingerprint'])
        self.assertEqual(later['end_at'], '2026-12-22T12:01')
        self.assertEqual(later['totals']['requests'], 2)  # NOW + 1 second is now in the past
        # A minute end in the future is clamped to now, like future dates.
        clamped = self.collect('custom', start_date=start, end_date='2026-12-22T15:00')
        self.assertEqual(clamped['status'], 'ok')
        self.assertTrue(clamped['detail_only'])
        self.assertEqual(clamped['end_at'], '2026-12-22T12:00')
        self.assertEqual(clamped['totals']['requests'], 1)
        self.assertEqual(clamped['fingerprint'], first['fingerprint'])

        # Legacy date-only ranges do not depend on the current minute.
        date_only_a = self.collect('custom', start_date=start, end_date=TODAY.isoformat())
        date_only_b = self.collect('custom', start_date=start, end_date=TODAY.isoformat(),
                                   now=NOW + timedelta(minutes=7))
        self.assertEqual(date_only_a['fingerprint'], date_only_b['fingerprint'])
        self.assertNotIn('detail_only', date_only_a)

    def test_inclusive_input_is_clamped_per_request_before_grouping(self):
        conn = self.make_db()
        self.add_log(conn, NOW, semantics=1, input_tokens=10, cache_read=20)
        self.add_log(conn, NOW, semantics=1, input_tokens=100, cache_read=0)
        conn.commit()

        result = self.collect('today', hourly=True)
        self.assertEqual(result['totals']['uncached_input_tokens'], 100)
        self.assertEqual(result['totals']['total_input_tokens'], 120)
        self.assertEqual(result['hourly'][0]['uncached_input_tokens'], 100)

    def test_recap_is_opt_in_and_degrades_independently(self):
        conn = self.make_db()
        self.add_log(conn, NOW, app='claude', input_tokens=10)
        self.add_log(conn, NOW, app='codex', input_tokens=20)
        conn.commit()

        # Opt-in only: default results have no recap field.
        plain = self.collect('today')
        self.assertNotIn('recap', plain)

        calls = []

        class FakeModule:
            @staticmethod
            def collect_recap(conn_, where, params, apps):
                calls.append((list(where), list(params), list(apps)))
                return {'status': 'ok', 'headline': 'synthetic'}

        with patch.object(usage_stats, '_load_recap', return_value=FakeModule):
            result = self.collect('custom', start_date='2026-12-22T10:00', end_date='now', app='codex',
                                  recap=True)
            self.assertEqual(result['status'], 'ok')
            self.assertEqual(result['recap'], {'status': 'ok', 'headline': 'synthetic'})
            self.assertEqual(len(calls), 1)
            where, params, apps = calls[0]
            self.assertEqual(where, ['created_at IS NOT NULL', 'created_at < ?', 'created_at >= ?'])
            self.assertEqual(params, [int(NOW.timestamp()) + 1,
                                      int(datetime(2026, 12, 22, 10, 0).timestamp())])
            self.assertEqual(apps, ['codex'])

            # Session metadata can change without changing the usage DB.
            self.assertNotEqual(result['fingerprint'], plain['fingerprint'])
            FakeModule.collect_recap = staticmethod(lambda *_: {'status': 'ok', 'headline': 'updated'})
            refreshed = self.collect('custom', start_date='2026-12-22T10:00', end_date='now', app='codex',
                                     recap=True, previous_fingerprint=result['fingerprint'])
            self.assertEqual(refreshed['recap']['headline'], 'updated')
            without_fake = self.collect('custom', start_date='2026-12-22T10:00', end_date='now',
                                        app='codex', recap=False, previous_fingerprint=result['fingerprint'])
            self.assertNotIn('unchanged', without_fake)
            self.assertNotIn('recap', without_fake)
            self.assertEqual(without_fake['fingerprint'], self.collect(
                'custom', start_date='2026-12-22T10:00', end_date='now', app='codex')['fingerprint'])

        # Missing module: stats stay ok and recap degrades on its own.
        with patch.object(usage_stats, '_recap_module_path', return_value=self.dir / 'absent.py'):
            missing = self.collect('today', recap=True)
        self.assertEqual(missing['status'], 'ok')
        self.assertEqual(missing['totals']['requests'], 2)
        self.assertEqual(missing['recap'], {'status': 'unavailable', 'reason': 'recap_unavailable'})

        class BrokenModule:
            @staticmethod
            def collect_recap(conn_, where, params, apps):
                raise RuntimeError('recap exploded')

        with patch.object(usage_stats, '_load_recap', return_value=BrokenModule):
            broken = self.collect('today', recap=True)
        self.assertEqual(broken['status'], 'ok')
        self.assertEqual(broken['totals']['requests'], 2)
        self.assertEqual(broken['recap']['status'], 'unavailable')
        self.assertEqual(broken['recap']['reason'], 'recap_unavailable')
        self.assertNotIn('exploded', json.dumps(broken))

    def test_cli_recap_loads_sibling_module_under_isolated_python(self):
        conn = self.make_db()
        self.add_log(conn, datetime.now(), input_tokens=10, output_tokens=2, cost='0.01')
        conn.commit()

        # Run a copy of the collector next to a synthetic recap module so the
        # test never touches a real usage_recap.py in the worktree.
        app_dir = self.dir / 'app'
        app_dir.mkdir()
        script = app_dir / 'usage_stats.py'
        shutil.copyfile(SCRIPT, script)
        sibling = app_dir / 'usage_recap.py'
        sibling.write_text(
            'def collect_recap(conn, where, params, apps):\n'
            '    rows = conn.execute("SELECT COUNT(*) FROM proxy_request_logs WHERE " '
            '+ " AND ".join(where), params).fetchone()[0]\n'
            '    return {"status": "ok", "count": rows, "apps": list(apps)}\n',
            encoding='utf-8',
        )
        base = [sys.executable, '-I', '-B', '-X', 'utf8', str(script)]
        proc = subprocess.run(
            base + ['--window', 'today', '--db', str(self.db), '--app', 'claude', '--recap'],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data['status'], 'ok')
        self.assertEqual(data['totals']['requests'], 1)
        self.assertEqual(data['recap'], {'status': 'ok', 'count': 1, 'apps': ['claude']})

        plain = subprocess.run(
            base + ['--window', 'today', '--db', str(self.db)],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        plain_data = json.loads(plain.stdout)
        self.assertNotIn('recap', plain_data)
        self.assertNotEqual(plain_data['fingerprint'], data['fingerprint'])

        fp_proc = subprocess.run(
            base + ['--window', 'today', '--db', str(self.db), '--app', 'claude', '--recap',
                    '--fingerprint', data['fingerprint']],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        self.assertEqual(json.loads(fp_proc.stdout)['recap'], data['recap'])

        sibling.write_text('def collect_recap(conn, where, params, apps):\n'
                           '    raise RuntimeError("boom")\n', encoding='utf-8')
        failing = subprocess.run(
            base + ['--window', 'today', '--db', str(self.db), '--recap'],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        self.assertEqual(failing.returncode, 0, failing.stderr)
        failing_data = json.loads(failing.stdout)
        self.assertEqual(failing_data['status'], 'ok')
        self.assertEqual(failing_data['totals']['requests'], 1)
        self.assertEqual(failing_data['recap']['status'], 'unavailable')

        sibling.write_text('raise ImportError("incomplete")\n', encoding='utf-8')
        import_error = subprocess.run(
            base + ['--window', 'today', '--db', str(self.db), '--recap'],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        self.assertEqual(import_error.returncode, 0, import_error.stderr)
        self.assertEqual(json.loads(import_error.stdout)['status'], 'ok')
        self.assertEqual(json.loads(import_error.stdout)['recap']['status'], 'unavailable')

        # No sibling module at all: stats still succeed, recap degrades.
        sibling.unlink()
        no_recap = subprocess.run(
            base + ['--window', 'today', '--db', str(self.db), '--recap'],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        self.assertEqual(no_recap.returncode, 0, no_recap.stderr)
        no_recap_data = json.loads(no_recap.stdout)
        self.assertEqual(no_recap_data['status'], 'ok')
        self.assertEqual(no_recap_data['recap'],
                         {'status': 'unavailable', 'reason': 'recap_unavailable'})

    def test_cli_minute_window_and_end_now(self):
        conn = self.make_db()
        self.add_log(conn, datetime.now() - timedelta(minutes=2), input_tokens=10)
        self.add_log(conn, datetime.now() - timedelta(hours=2), input_tokens=20)
        self.add_log(conn, datetime.now() - timedelta(hours=25), input_tokens=40)
        conn.commit()

        base = [sys.executable, '-I', '-B', '-X', 'utf8', str(SCRIPT)]
        proc = subprocess.run(
            base + ['--window', '24h', '--db', str(self.db)],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data['status'], 'ok')
        self.assertTrue(data['detail_only'])
        self.assertEqual(data['totals']['requests'], 2)

        start = (datetime.now() - timedelta(hours=3)).strftime('%Y-%m-%dT%H:%M')
        proc_now = subprocess.run(
            base + ['--window', 'custom', '--start', start, '--end', 'now', '--db', str(self.db)],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        self.assertEqual(proc_now.returncode, 0, proc_now.stderr)
        now_data = json.loads(proc_now.stdout)
        self.assertEqual(now_data['status'], 'ok')
        self.assertTrue(now_data['detail_only'])
        self.assertEqual(now_data['totals']['requests'], 2)

        proc_bad = subprocess.run(
            base + ['--window', 'custom', '--start', (date.today() + timedelta(days=1)).isoformat() + 'T13:00',
                    '--end', 'now', '--db', str(self.db)],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        self.assertEqual(json.loads(proc_bad.stdout)['reason'], 'invalid_range')

    # ------------------------------------------------------------------
    # Opt-in hourly aggregation and recent-log speed metrics
    # ------------------------------------------------------------------

    def hour_at(self, hours_ago, minute=0, second=0):
        return NOW.replace(minute=0, second=0, microsecond=0) - timedelta(hours=hours_ago) \
            + timedelta(minutes=minute, seconds=second)

    def test_hourly_is_opt_in_and_absent_by_default(self):
        conn = self.make_db()
        self.add_log(conn, NOW - timedelta(minutes=30), input_tokens=10)
        conn.commit()
        plain = self.collect('today')
        self.assertEqual(plain['status'], 'ok')
        self.assertNotIn('hourly', plain)
        self.assertNotIn('hourly_truncated', plain)
        with_hourly = self.collect('today', hourly=True)
        self.assertEqual(len(with_hourly['hourly']), 1)
        self.assertFalse(with_hourly['hourly_truncated'])
        self.assertNotEqual(plain['fingerprint'], with_hourly['fingerprint'])
        # fingerprint flag roundtrip: hourly result is cached only with hourly=True
        cached = self.collect('today', hourly=True, previous_fingerprint=with_hourly['fingerprint'])
        self.assertTrue(cached.get('unchanged'))
        refreshed = self.collect('today', previous_fingerprint=with_hourly['fingerprint'])
        self.assertNotIn('unchanged', refreshed)
        self.assertNotIn('hourly', refreshed)

    def test_hourly_groups_local_hours_with_app_filter_and_semantics(self):
        conn = self.make_db()
        # Local natural hours: 11:00 today has two claude rows + one codex row.
        self.add_log(conn, self.hour_at(1, minute=10),
                     app='claude', input_tokens=100, output_tokens=10, cache_read=50,
                     cache_creation=20, semantics=2)
        self.add_log(conn, self.hour_at(1, minute=59, second=59),
                     app='claude', input_tokens=1000, output_tokens=5, cache_read=400,
                     cache_creation=30, semantics=1)
        self.add_log(conn, NOW.replace(minute=0, second=0) - timedelta(hours=1),
                     app='codex', input_tokens=7, output_tokens=3, cache_read=0,
                     cache_creation=0, semantics=2)
        self.add_log(conn, self.hour_at(2, minute=5), app='codex', input_tokens=1,
                     output_tokens=1, cache_read=1, cache_creation=1, semantics=2)
        conn.commit()

        result = self.collect('today', hourly=True)
        self.assertEqual(result['status'], 'ok')
        hours = {item['hour']: item for item in result['hourly']}
        labels = [item['hour'] for item in result['hourly']]
        self.assertEqual(labels, sorted(labels))
        hour11 = (NOW - timedelta(hours=1)).strftime('%Y-%m-%d %H:00')
        hour10 = (NOW - timedelta(hours=2)).strftime('%Y-%m-%d %H:00')
        self.assertEqual(labels, [hour10, hour11])
        self.assertEqual(result['hourly'][0], {
            'hour': hour10,
            'requests': 1,
            'uncached_input_tokens': 1,
            'output_tokens': 1,
            'cache_read_tokens': 1,
            'cache_creation_tokens': 1,
            'total_tokens': 4,
        })
        # Semantics 2: uncached = input; semantics 1: uncached = input - cache_read.
        self.assertEqual(result['hourly'][1], {
            'hour': hour11,
            'requests': 3,
            'uncached_input_tokens': 100 + 600 + 7,
            'output_tokens': 10 + 5 + 3,
            'cache_read_tokens': 50 + 400,
            'cache_creation_tokens': 20 + 30,
            'total_tokens': 707 + 18 + 450 + 50,
        })
        self.assertFalse(result['hourly_truncated'])

        codex = self.collect('today', app='codex', hourly=True)
        self.assertEqual([item['hour'] for item in codex['hourly']], [hour10, hour11])
        self.assertEqual([item['requests'] for item in codex['hourly']], [1, 1])
        self.assertEqual(codex['hourly'][1]['total_tokens'], 10)
        multi = self.collect('today', apps=['codex', 'claude'], hourly=True)
        self.assertEqual(multi['hourly'], result['hourly'])

        # 24h skips rollups and respects exact bounds; a rollup never leaks in.
        self.add_rollup(conn, TODAY, request_count=9, success_count=9, input_tokens=9000,
                        output_tokens=900, cost='1')
        conn.commit()
        rolling = self.collect('24h', hourly=True)
        self.assertEqual(rolling['hourly'], result['hourly'])
        self.assertEqual(sum(item['requests'] for item in rolling['hourly']), 4)
        empty = self.collect('today', app='agy', hourly=True)
        self.assertEqual(empty['hourly'], [])
        self.assertFalse(empty['hourly_truncated'])

    def test_hourly_caps_at_168_most_recent_hours(self):
        conn = self.make_db()
        for hours_ago in range(175):
            self.add_log(conn, NOW - timedelta(hours=hours_ago + 1), input_tokens=1)
        conn.commit()
        result = self.collect('all', hourly=True)
        self.assertEqual(result['status'], 'ok')
        self.assertTrue(result['hourly_truncated'])
        self.assertEqual(len(result['hourly']), usage_stats.HOURLY_LIMIT)
        self.assertEqual(usage_stats.HOURLY_LIMIT, 168)
        newest = (NOW - timedelta(hours=1)).strftime('%Y-%m-%d %H:00')
        oldest_kept = (NOW - timedelta(hours=168)).strftime('%Y-%m-%d %H:00')
        self.assertEqual(result['hourly'][-1]['hour'], newest)
        self.assertEqual(result['hourly'][0]['hour'], oldest_kept)
        self.assertTrue(all(item['requests'] == 1 for item in result['hourly']))

        week = self.collect('7d', hourly=True)
        self.assertFalse(week['hourly_truncated'])
        # 7 calendar days up to and including noon today: 6 full days + 12 hours.
        self.assertEqual(len(week['hourly']), 6 * 24 + 12)
        self.assertEqual(sum(item['requests'] for item in week['hourly']),
                         week['totals']['requests'])

    def test_hourly_queries_stay_aggregated_and_schema_change_marks_empty(self):
        conn = self.make_db()
        self.add_log(conn, NOW - timedelta(hours=1), input_tokens=10)
        conn.commit()
        statements = []
        real_connect = sqlite3.connect

        def recording_connect(*args, **kwargs):
            wrapped = real_connect(*args, **kwargs)
            wrapped.set_trace_callback(statements.append)
            return wrapped

        with patch.object(usage_stats.sqlite3, 'connect', side_effect=recording_connect):
            result = self.collect('today', hourly=True)
        self.assertEqual(result['status'], 'ok')
        log_sql = [sql for sql in statements
                   if 'proxy_request_logs' in sql and not sql.lstrip().upper().startswith('PRAGMA')]
        for sql in log_sql:
            upper = sql.upper()
            self.assertTrue(' GROUP BY ' in upper or ' DISTINCT ' in upper or ' LIMIT ' in upper, sql)
        self.assertFalse(any(word in ' '.join(log_sql).lower()
                             for word in ('error_message', 'session_id', 'settings_config')))

        broken = self.dir / 'broken.db'
        bconn = self.make_db(path=broken)
        bconn.execute('ALTER TABLE proxy_request_logs DROP COLUMN latency_ms')
        bconn.commit()
        degraded = usage_stats.collect('today', db_path=broken, now=NOW, hourly=True)
        self.assertEqual(degraded['status'], 'degraded')
        self.assertEqual(degraded['hourly'], [])
        self.assertFalse(degraded['hourly_truncated'])

    def test_recent_logs_speed_metrics_follow_cc_switch_formulas(self):
        conn = self.make_db()
        base = NOW - timedelta(minutes=20)
        # Exact proxy speed: output 300, latency 3000, first token 1000 -> 150 tok/s.
        self.add_log(conn, base, output_tokens=300, latency=3000, first_token_ms=1000,
                     duration_ms=3200)
        # Too few output tokens (< 100) -> no speed.
        self.add_log(conn, base + timedelta(seconds=1), output_tokens=99, latency=3000,
                     first_token_ms=1000)
        # Generation window below 100 ms -> burst excluded.
        self.add_log(conn, base + timedelta(seconds=2), output_tokens=500, latency=1050,
                     first_token_ms=1000)
        # Implausible speed (> 10,000 tok/s) -> excluded.
        self.add_log(conn, base + timedelta(seconds=3), output_tokens=2000, latency=1100,
                     first_token_ms=1000)
        # Non-streaming / missing first token -> null speed and ttft.
        self.add_log(conn, base + timedelta(seconds=4), output_tokens=500, latency=2000)
        # Failed request with timing -> null ttft and speed.
        self.add_log(conn, base + timedelta(seconds=5), output_tokens=500, latency=3000,
                     first_token_ms=1000, status=500)
        # Session-log import: estimated speed = output / (latency / 1000), >= 200 tokens,
        # latency >= 1000 ms; first token is not used for the estimate.
        self.add_log(conn, base + timedelta(seconds=6), output_tokens=400, latency=2000,
                     first_token_ms=500, data_source='claude_session', duration_ms=2100)
        # Session-log import below estimate thresholds -> null speed.
        self.add_log(conn, base + timedelta(seconds=7), output_tokens=150, latency=2000,
                     data_source='claude_session')
        # Negative first token is invalid -> null ttft and speed.
        self.add_log(conn, base + timedelta(seconds=8), output_tokens=300, latency=3000,
                     first_token_ms=-1)
        conn.commit()

        result = self.collect('today')
        logs = result['recent_logs']
        self.assertEqual(len(logs), 9)
        for log in logs:
            for key in ('ttft_ms', 'output_tps', 'cache_hit_rate', 'duration_ms'):
                self.assertIn(key, log)

        def by_offset(seconds):
            return next(log for log in logs
                        if log['created_at'] == int((base + timedelta(seconds=seconds)).timestamp()))

        exact = by_offset(0)
        self.assertEqual(exact['ttft_ms'], 1000)
        self.assertEqual(exact['output_tps'], 150.0)
        self.assertEqual(exact['duration_ms'], 3200)
        self.assertIsNone(exact['cache_hit_rate'])  # no input tokens at all
        self.assertEqual(by_offset(1)['output_tps'], None)
        self.assertEqual(by_offset(2)['output_tps'], None)
        self.assertEqual(by_offset(3)['output_tps'], None)
        no_ttft = by_offset(4)
        self.assertIsNone(no_ttft['ttft_ms'])
        self.assertIsNone(no_ttft['output_tps'])
        self.assertIsNone(no_ttft['duration_ms'])
        failed = by_offset(5)
        self.assertEqual(failed['ttft_ms'], 1000)  # measured time remains visible even if the request fails
        self.assertIsNone(failed['output_tps'])
        session = by_offset(6)
        self.assertEqual(session['ttft_ms'], 500)
        self.assertEqual(session['output_tps'], 200.0)
        self.assertEqual(session['duration_ms'], 2100)
        self.assertIsNone(by_offset(7)['output_tps'])
        negative = by_offset(8)
        self.assertIsNone(negative['ttft_ms'])
        self.assertIsNone(negative['output_tps'])

        # Boundary: exactly 100 output tokens and 100 ms generation is eligible.
        self.assertEqual(usage_stats._output_tokens_per_second(100, 1100, 1000), 1000.0)
        self.assertIsNone(usage_stats._output_tokens_per_second(100, 1099, 1000))
        # 10,000 tok/s exactly is allowed; above is not.
        self.assertEqual(usage_stats._output_tokens_per_second(1000, 1100, 1000), 10000.0)
        self.assertIsNone(usage_stats._output_tokens_per_second(1001, 1100, 1000))
        # Session estimate boundaries: 200 tokens, 1000 ms latency.
        self.assertEqual(usage_stats._output_tokens_per_second(
            200, 1000, None, data_source='codex_session'), 200.0)
        self.assertIsNone(usage_stats._output_tokens_per_second(
            200, 999, None, data_source='codex_session'))
        self.assertIsNone(usage_stats._output_tokens_per_second(
            199, 1000, None, data_source='codex_session'))
        # Failed or zero-output rows never get a speed, even with timing.
        self.assertIsNone(usage_stats._output_tokens_per_second(300, 3000, 1000, success=False))
        self.assertIsNone(usage_stats._output_tokens_per_second(0, 3000, 1000))
        # Null data_source is treated like 'proxy' (COALESCE(data_source, 'proxy')).
        self.assertEqual(usage_stats._output_tokens_per_second(300, 3000, 1000, data_source=''), 150.0)
        self.assertIsNone(usage_stats._output_tokens_per_second(300, 3000, None, data_source=''))

    def test_recent_logs_cache_hit_rate_and_missing_duration_column(self):
        conn = self.make_db()
        self.add_log(conn, NOW - timedelta(minutes=1), input_tokens=200, cache_read=600,
                     cache_creation=200, semantics=2)
        self.add_log(conn, NOW - timedelta(minutes=2), input_tokens=1000, cache_read=400,
                     cache_creation=100, semantics=1)
        conn.commit()
        logs = self.collect('today')['recent_logs']
        # cache hit rate = cache_read / (fresh input + cache_creation + cache_read)
        self.assertEqual(logs[0]['cache_hit_rate'], round(600 / 1000, 6))
        self.assertEqual(logs[1]['cache_hit_rate'], round(400 / (600 + 100 + 400), 6))
        self.assertIsNone(logs[0]['duration_ms'])

        # Older schema without duration_ms still returns recent logs with null duration.
        old = self.dir / 'old.db'
        oconn = self.make_db(path=old)
        self.add_log(oconn, NOW - timedelta(minutes=1), output_tokens=300, latency=3000,
                     first_token_ms=1000)
        oconn.execute('ALTER TABLE proxy_request_logs DROP COLUMN duration_ms')
        oconn.commit()
        old_result = usage_stats.collect('today', db_path=old, now=NOW)
        self.assertEqual(old_result['status'], 'ok')
        self.assertEqual(len(old_result['recent_logs']), 1)
        self.assertIsNone(old_result['recent_logs'][0]['duration_ms'])
        self.assertEqual(old_result['recent_logs'][0]['output_tps'], 150.0)

    def test_cli_hourly_flag(self):
        conn = self.make_db()
        self.add_log(conn, datetime.now() - timedelta(minutes=5), input_tokens=10,
                     output_tokens=2, latency=1500, first_token_ms=500)
        conn.commit()
        base = [sys.executable, '-I', '-B', '-X', 'utf8', str(SCRIPT)]
        plain = subprocess.run(base + ['--window', 'today', '--db', str(self.db)],
                               capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir))
        self.assertEqual(plain.returncode, 0, plain.stderr)
        plain_data = json.loads(plain.stdout)
        self.assertNotIn('hourly', plain_data)

        proc = subprocess.run(base + ['--window', 'today', '--db', str(self.db), '--hourly'],
                              capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data['status'], 'ok')
        self.assertEqual(len(data['hourly']), 1)
        self.assertEqual(data['hourly'][0]['requests'], 1)
        self.assertFalse(data['hourly_truncated'])
        self.assertEqual(data['hourly'][0]['total_tokens'],
                         data['hourly'][0]['uncached_input_tokens'] + 2)
        self.assertNotEqual(data['fingerprint'], plain_data['fingerprint'])
        self.assertIn('output_tps', data['recent_logs'][0])
        self.assertIn('ttft_ms', data['recent_logs'][0])
        self.assertIn('duration_ms', data['recent_logs'][0])

        cached = subprocess.run(
            base + ['--window', 'today', '--db', str(self.db), '--hourly',
                    '--fingerprint', data['fingerprint']],
            capture_output=True, text=True, encoding='utf-8', cwd=str(self.dir),
        )
        self.assertEqual(json.loads(cached.stdout),
                         {'unchanged': True, 'fingerprint': data['fingerprint']})


if __name__ == '__main__':
    unittest.main()
