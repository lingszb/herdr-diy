#!/usr/bin/env python3
"""Read-only usage statistics collector for the local CC Switch database.

Usage:
    python -I -B -X utf8 usage_stats.py --window today|7d|14d|30d|all|custom|24h
        [--start YYYY-MM-DD|YYYY-MM-DDTHH:mm] [--end YYYY-MM-DD|YYYY-MM-DDTHH:mm|now]
        [--app <app_type>]... [--db <path>] [--fingerprint <previous>] [--recap]
        [--hourly]

``24h`` is a rolling 24 hour window ending at the current local time. Custom
ranges whose start or end carry a local minute (or ``--end now``) only use
raw request logs, because daily rollups cannot be attributed to a partial day;
such results carry ``detail_only: true``. Recap generation is opt-in and
degraded independently from the statistics. ``--hourly`` is opt-in and adds
raw-log token totals per local clock hour (the newest 168 hours at most).

Security posture:
- The database is only ever opened through an SQLite ``mode=ro`` URI with a
  3 second busy timeout. No other query parameter is appended, so SQLite is
  allowed to read committed WAL frames exactly like a normal reader would.
- Only whitelisted tables and columns are selected. Sensitive configuration,
  error and credential columns are never referenced, and no sidecar account or
  auth file is touched (only ``stat`` is used on ``<db>`` and ``<db>-wal`` for
  the cache fingerprint).
- Provider display names are masked before leaving this module.

The CLI always writes a single JSON object to stdout and exits with 0 for
``ok``, ``unchanged``, ``degraded`` and ``unavailable`` results.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
import re
import sqlite3
import sys
from datetime import date, datetime, time, timedelta
from pathlib import Path

EXPECTED_USER_VERSION = 32
DEFAULT_DB_RELATIVE = ('.cc-switch', 'cc-switch.db')
TOP_MODELS_LIMIT = 10
RECENT_LOGS_LIMIT = 40
HOURLY_LIMIT = 168

# CC Switch v4.0.60 speed thresholds (usage_stats.rs / components/usage/format.ts).
SPEED_MIN_OUTPUT_TOKENS = 100
SPEED_MIN_GENERATION_MS = 100
SPEED_MAX_TPS = 10000
SPEED_ESTIMATE_MIN_OUTPUT_TOKENS = 200
SPEED_ESTIMATE_MIN_DURATION_MS = 1000

# window name -> number of calendar days including today (None means all history
# or a window handled separately, i.e. "custom" and rolling "24h").
# "custom" uses --start/--end: local YYYY-MM-DD dates or YYYY-MM-DDTHH:mm
# minutes, and "--end now" for the current local time.
WINDOWS = {'today': 1, '7d': 7, '14d': 14, '30d': 30, 'all': None, 'custom': None, '24h': None}
MAX_CUSTOM_DAYS = 366
MINUTE_FORMAT = '%Y-%m-%dT%H:%M'

COLUMN_WHITELIST = {
    'proxy_request_logs': frozenset({
        'request_id', 'created_at', 'status_code', 'data_source', 'app_type',
        'provider_id', 'provider_type', 'model', 'request_model', 'pricing_model',
        'pricing_tier', 'reasoning_effort', 'session_id', 'input_tokens',
        'output_tokens', 'cache_read_tokens', 'cache_creation_tokens',
        'input_token_semantics', 'input_cost_usd', 'output_cost_usd',
        'cache_read_cost_usd', 'cache_creation_cost_usd', 'total_cost_usd',
        'cost_multiplier', 'latency_ms', 'first_token_ms', 'duration_ms',
        'is_streaming',
    }),
    'usage_daily_rollups': frozenset({
        'date', 'app_type', 'provider_id', 'model', 'request_model',
        'pricing_model', 'request_count', 'success_count', 'input_tokens',
        'output_tokens', 'cache_read_tokens', 'cache_creation_tokens',
        'total_cost_usd', 'avg_latency_ms', 'input_token_semantics',
    }),
    'provider_health': frozenset({
        'provider_id', 'app_type', 'is_healthy', 'consecutive_failures',
        'last_success_at', 'last_failure_at', 'updated_at',
    }),
    'providers': frozenset({
        'id', 'app_type', 'name', 'is_current', 'limit_daily_usd',
        'limit_monthly_usd',
    }),
}

REQUIRED_COLUMNS = {
    'proxy_request_logs': (
        'created_at', 'status_code', 'app_type', 'provider_id', 'model',
        'input_tokens', 'output_tokens', 'cache_read_tokens',
        'cache_creation_tokens', 'input_token_semantics', 'total_cost_usd',
        'latency_ms', 'data_source',
    ),
    'usage_daily_rollups': (
        'date', 'app_type', 'provider_id', 'model', 'request_count',
        'success_count', 'input_tokens', 'output_tokens', 'cache_read_tokens',
        'cache_creation_tokens', 'total_cost_usd', 'avg_latency_ms',
        'input_token_semantics',
    ),
}

ROLLUP_SELECT = (
    'date', 'app_type', 'provider_id', 'model', 'request_count',
    'success_count', 'input_tokens', 'output_tokens', 'cache_read_tokens',
    'cache_creation_tokens', 'total_cost_usd', 'avg_latency_ms',
    'input_token_semantics',
)

LOG_GROUP_COLUMNS = (
    'created_at', 'status_code', 'app_type', 'provider_id', 'model',
    'input_tokens', 'output_tokens', 'cache_read_tokens',
    'cache_creation_tokens', 'input_token_semantics', 'total_cost_usd',
    'latency_ms', 'data_source',
)

# Columns read for the recent-request list; optional so an older database still
# degrades to no list instead of failing the whole panel.
RECENT_LOG_COLUMNS = (
    'created_at', 'app_type', 'provider_id', 'model', 'data_source',
    'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens',
    'input_token_semantics', 'total_cost_usd', 'status_code', 'latency_ms',
    'first_token_ms',
)

PROVIDER_SELECT = (
    'id', 'app_type', 'name', 'is_current', 'limit_daily_usd',
    'limit_monthly_usd',
)

HEALTH_BASE_SELECT = (
    'provider_id', 'is_healthy', 'consecutive_failures', 'last_success_at',
    'last_failure_at', 'updated_at',
)

METRIC_KEYS = (
    'requests', 'success_requests', 'non_200_requests',
    'uncached_input_tokens', 'total_input_tokens', 'cache_read_tokens',
    'cache_creation_tokens', 'output_tokens', 'cost_usd',
    'zero_cost_requests', 'latency_sum', 'latency_count',
)

EMAIL_RE = re.compile(r'([A-Za-z0-9._%+\-]+)@([A-Za-z0-9.\-]+\.[A-Za-z]{2,})')
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
MINUTE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$')
APP_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.\-]{0,39}$')


# ---------------------------------------------------------------------------
# Small conversion helpers
# ---------------------------------------------------------------------------

def _to_int(value) -> int:
    if value is None:
        return 0
    if isinstance(value, bool):
        return int(value)
    try:
        return int(value)
    except (TypeError, ValueError):
        try:
            return int(float(value))
        except (TypeError, ValueError, OverflowError):
            return 0


def _to_float(value) -> float:
    if value is None:
        return 0.0
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    return number if math.isfinite(number) else 0.0


def _to_optional_float(value):
    if value is None:
        return None
    if isinstance(value, str) and not value.strip():
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _to_bool(value):
    if value is None:
        return None
    if isinstance(value, str):
        return value.strip().lower() in ('1', 'true', 'yes')
    return bool(value)


def _semantics(value) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def normalize_tokens(input_tokens, cache_read_tokens, semantics):
    """Normalize raw input tokens to (uncached_input, total_input).

    semantics 1: input_tokens already includes cache_read_tokens.
    semantics 2: input_tokens excludes cache_read_tokens.
    semantics 0 (or unknown): treated like semantics 2 and flagged separately.
    """
    raw_input = max(0, _to_int(input_tokens))
    cache_read = max(0, _to_int(cache_read_tokens))
    if _semantics(semantics) == 1:
        return max(0, raw_input - cache_read), max(raw_input, cache_read)
    return raw_input, raw_input + cache_read


def mask_provider_name(name) -> str:
    """Mask the local part of every email address in a provider name."""
    if not isinstance(name, str):
        return ''

    def replace(match):
        local, domain = match.group(1), match.group(2)
        return (local[0] if local else '') + '***@' + domain

    return EMAIL_RE.sub(replace, name)


# ---------------------------------------------------------------------------
# Fingerprint and time helpers
# ---------------------------------------------------------------------------

def _file_signature(path: Path):
    try:
        stat = path.stat()
    except OSError:
        return None
    return [stat.st_size, stat.st_mtime_ns]


def _iso_or_none(value):
    if value is None:
        return None
    return value.isoformat() if hasattr(value, 'isoformat') else str(value)


def compute_fingerprint(db_path: Path, window: str, today: date, apps=None, start=None, end=None,
                        *, detail_only=False, recap=False, hourly=False, now_bucket=None) -> str:
    """Fingerprint of everything that can change the collected result.

    ``day`` drives the local-day windows. For ``24h`` and custom ranges ending
    at ``now`` the window edge moves with the wall clock, so the fingerprint
    follows ``now_bucket`` (the current local minute).
    """
    resolved = Path(db_path)
    payload = {
        'v': 6,
        'path': str(resolved),
        'window': window,
        'apps': list(apps or []),
        'start': _iso_or_none(start),
        'end': _iso_or_none(end),
        'detail_only': bool(detail_only),
        'recap': bool(recap),
        'hourly': bool(hourly),
        'day': today.isoformat(),
        'now_bucket': now_bucket,
        'db': _file_signature(resolved),
        'wal': _file_signature(Path(str(resolved) + '-wal')),
    }
    blob = json.dumps(payload, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return hashlib.sha256(blob).hexdigest()


def _local_naive(now):
    if now is None:
        return datetime.now()
    if now.tzinfo is not None:
        return now.astimezone().replace(tzinfo=None)
    return now


def _window_start(window: str, today: date):
    days = WINDOWS[window]
    if days is None:
        return None
    return today - timedelta(days=days - 1)


def _day_start_ts(day: date) -> int:
    return int(datetime.combine(day, time.min).timestamp())


def _valid_day(value) -> bool:
    if not isinstance(value, str) or not DATE_RE.match(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _resolve_db_path(db_path) -> Path:
    if db_path:
        raw = Path(db_path).expanduser()
    else:
        raw = Path.home().joinpath(*DEFAULT_DB_RELATIVE)
    try:
        return raw.resolve()
    except OSError:
        return raw


# ---------------------------------------------------------------------------
# SQLite access (whitelisted only)
# ---------------------------------------------------------------------------

def _require_columns(table: str, columns) -> None:
    if table not in COLUMN_WHITELIST:
        raise ValueError('table is not whitelisted')
    allowed = COLUMN_WHITELIST[table]
    for column in columns:
        if column not in allowed:
            raise ValueError('column is not whitelisted: ' + str(column))


def _table_columns(conn: sqlite3.Connection, table: str) -> set:
    if table not in COLUMN_WHITELIST:
        raise ValueError('table is not whitelisted')
    rows = conn.execute('PRAGMA table_info("' + table + '")').fetchall()
    return {row[1] for row in rows}


def _select(conn, table, columns, where_clause='', params=(), order_by=''):
    _require_columns(table, columns)
    sql = 'SELECT ' + ', '.join(columns) + ' FROM ' + table
    if where_clause:
        sql += ' WHERE ' + where_clause
    if order_by:
        sql += ' ORDER BY ' + order_by
    return conn.execute(sql, params)


def _empty_metrics():
    return {key: (0.0 if key in ('cost_usd', 'latency_sum') else 0) for key in METRIC_KEYS}


def _add_metrics(target, addition):
    for key in METRIC_KEYS:
        target[key] += addition[key]


def _normalized_metrics(requests, success, input_tokens, output_tokens,
                        cache_read, cache_creation, sem, cost, zero_cost,
                        latency_sum, latency_count):
    uncached, total_input = normalize_tokens(input_tokens, cache_read, sem)
    return {
        'requests': max(0, requests),
        'success_requests': max(0, success),
        'non_200_requests': max(0, requests - success),
        'uncached_input_tokens': uncached,
        'total_input_tokens': total_input,
        'cache_read_tokens': max(0, cache_read),
        'cache_creation_tokens': max(0, cache_creation),
        'output_tokens': max(0, output_tokens),
        'cost_usd': cost,
        'zero_cost_requests': max(0, zero_cost),
        'latency_sum': latency_sum,
        'latency_count': latency_count,
    }


def _finalize_metrics(metrics):
    requests = metrics['requests']
    total_input = metrics['total_input_tokens']
    cache_read = metrics['cache_read_tokens']
    latency_count = metrics['latency_count']
    return {
        'requests': requests,
        'success_requests': metrics['success_requests'],
        'non_200_requests': metrics['non_200_requests'],
        'non_200_ratio': round(metrics['non_200_requests'] / requests, 6) if requests else 0.0,
        'uncached_input_tokens': metrics['uncached_input_tokens'],
        'total_input_tokens': total_input,
        'cache_read_tokens': cache_read,
        'cache_creation_tokens': metrics['cache_creation_tokens'],
        'output_tokens': metrics['output_tokens'],
        'total_tokens': total_input + metrics['output_tokens'],
        'cache_hit_rate': round(cache_read / total_input, 6) if total_input else 0.0,
        'cost_usd': round(metrics['cost_usd'], 6),
        'zero_cost_requests': metrics['zero_cost_requests'],
        'avg_latency_ms': round(metrics['latency_sum'] / latency_count, 2) if latency_count else None,
    }


# ---------------------------------------------------------------------------
# Result builders
# ---------------------------------------------------------------------------

def _db_failure(base, fingerprint, exc, corrupt=False):
    message = str(exc).lower()
    if 'locked' in message or 'busy' in message:
        reason = 'db_locked'
    elif corrupt or 'not a database' in message or 'malformed' in message or 'corrupt' in message:
        reason = 'corrupt_db'
    elif 'unable to open' in message or 'readonly' in message or 'permission' in message:
        reason = 'unreadable'
    else:
        reason = 'sqlite_error'
    result = {
        **base,
        'status': 'unavailable',
        'reason': reason,
        'fingerprint': fingerprint,
    }
    if reason != 'corrupt_db':
        detail = str(exc).strip().replace('\n', ' ')[:160]
        if detail:
            result['detail'] = detail
    return result


def _load_providers(conn):
    warnings = []
    try:
        provider_columns = _table_columns(conn, 'providers')
    except sqlite3.Error:
        return [], ['providers_unavailable']
    if not set(PROVIDER_SELECT).issubset(provider_columns):
        return [], ['providers_unavailable']
    try:
        provider_rows = _select(conn, 'providers', PROVIDER_SELECT,
                                order_by='app_type, id')
    except sqlite3.Error:
        return [], ['providers_unavailable']

    health_by_key = {}
    health_by_id = {}
    try:
        health_columns = _table_columns(conn, 'provider_health')
        if set(HEALTH_BASE_SELECT).issubset(health_columns):
            select = HEALTH_BASE_SELECT + (('app_type',) if 'app_type' in health_columns else ())
            for row in _select(conn, 'provider_health', select):
                if 'app_type' not in health_columns:
                    health_by_id.setdefault(row['provider_id'], row)
                else:
                    health_by_key[(row['provider_id'], row['app_type'])] = row
        elif health_columns:
            warnings.append('provider_health_unavailable')
    except sqlite3.Error:
        warnings.append('provider_health_unavailable')

    # Legacy schemas cannot distinguish providers with the same id across apps.
    if health_by_id:
        provider_rows = list(provider_rows)
        seen = set()
        for provider in provider_rows:
            if provider['id'] in seen:
                health_by_id.pop(provider['id'], None)
            seen.add(provider['id'])
    providers = []
    for row in provider_rows:
        health = health_by_key.get((row['id'], row['app_type'])) or health_by_id.get(row['id'])
        providers.append({
            'id': row['id'],
            'app_type': row['app_type'],
            'name': mask_provider_name(row['name']),
            'is_current': _to_bool(row['is_current']),
            'limit_daily_usd': _to_optional_float(row['limit_daily_usd']),
            'limit_monthly_usd': _to_optional_float(row['limit_monthly_usd']),
            'is_healthy': None if health is None else _to_bool(health['is_healthy']),
            'consecutive_failures': None if health is None else _to_int(health['consecutive_failures']),
            'last_success_at': None if health is None else health['last_success_at'],
            'last_failure_at': None if health is None else health['last_failure_at'],
            'updated_at': None if health is None else health['updated_at'],
        })
    return providers, warnings


def _output_tokens_per_second(output_tokens, latency_ms, first_token_ms, *,
                              data_source='', success=True):
    """Single-request output speed in tok/s, ported from CC Switch v4.0.60.

    Proxy rows use ``getOutputTokensPerSecond`` (components/usage/format.ts):
    ``output_tokens / ((latency_ms - first_token_ms) / 1000)`` for successful
    requests with output >= 100, first_token_ms >= 0, generation window
    >= 100 ms and speed <= 10,000 tok/s. Rows imported from session logs
    (non-empty data_source other than ``proxy``) use the estimate instead:
    ``output_tokens / (latency_ms / 1000)`` for successful requests with
    output >= 200, latency >= 1000 ms and speed <= 10,000 tok/s. Missing or
    ineligible timing yields ``None``; checks mirror the JS/SQL integer math.
    """
    if not success or output_tokens <= 0 or latency_ms is None:
        return None
    if data_source and data_source != 'proxy':
        if output_tokens < SPEED_ESTIMATE_MIN_OUTPUT_TOKENS \
                or latency_ms < SPEED_ESTIMATE_MIN_DURATION_MS:
            return None
        if output_tokens * 1000 > SPEED_MAX_TPS * latency_ms:
            return None
        tps = output_tokens / (latency_ms / 1000)
        return round(tps, 6) if tps > 0 else None
    if first_token_ms is None or first_token_ms < 0:
        return None
    generation = latency_ms - first_token_ms
    if output_tokens < SPEED_MIN_OUTPUT_TOKENS or generation < SPEED_MIN_GENERATION_MS:
        return None
    if output_tokens * 1000 > SPEED_MAX_TPS * generation:
        return None
    tps = output_tokens / (generation / 1000)
    return round(tps, 6) if tps > 0 else None


def _load_recent_logs(conn, params, where, app_filters=None):
    """Newest raw requests for the Logs tab; rollups carry no per-request detail."""
    try:
        columns = _table_columns(conn, 'proxy_request_logs')
    except sqlite3.Error:
        return [], False
    if not set(RECENT_LOG_COLUMNS).issubset(columns):
        return [], False
    # Rows written by CC Switch leave duration_ms NULL; it is echoed when set.
    has_duration = 'duration_ms' in columns
    selected_columns = RECENT_LOG_COLUMNS + (('duration_ms',) if has_duration else ())
    _require_columns('proxy_request_logs', selected_columns)
    selected = ', '.join(selected_columns)
    order_by = 'created_at DESC, request_id DESC' if 'request_id' in columns else 'created_at DESC'
    clause = list(where)
    query_params = list(params)
    if app_filters:
        placeholders = ', '.join('?' for _ in app_filters)
        clause.append('app_type IN (' + placeholders + ')')
        query_params.extend(app_filters)
    sql = (
        'SELECT ' + selected + ' FROM proxy_request_logs WHERE ' + ' AND '.join(clause) +
        ' ORDER BY ' + order_by + ' LIMIT ' + str(RECENT_LOGS_LIMIT + 1)
    )
    try:
        rows = conn.execute(sql, query_params).fetchall()
    except sqlite3.Error:
        return [], False
    truncated = len(rows) > RECENT_LOGS_LIMIT
    out = []
    for row in rows[:RECENT_LOGS_LIMIT]:
        sem = _semantics(row['input_token_semantics'])
        uncached, total_input = normalize_tokens(row['input_tokens'], row['cache_read_tokens'], sem)
        cache_read = max(0, _to_int(row['cache_read_tokens']))
        cache_creation = max(0, _to_int(row['cache_creation_tokens']))
        output_tokens = max(0, _to_int(row['output_tokens']))
        cacheable = uncached + cache_creation + cache_read
        latency_ms = _to_optional_float(row['latency_ms'])
        first_token_ms = _to_optional_float(row['first_token_ms'])
        duration_ms = _to_optional_float(row['duration_ms']) if has_duration else None
        if duration_ms is not None and duration_ms < 0:
            duration_ms = None
        success = 200 <= _to_int(row['status_code']) < 300
        out.append({
            'created_at': _to_int(row['created_at']),
            'app_type': row['app_type'] or '',
            'provider_id': row['provider_id'] or '',
            'model': row['model'] or '',
            'source': row['data_source'] or '',
            'status_code': _to_int(row['status_code']),
            'uncached_input_tokens': uncached,
            'total_input_tokens': total_input,
            'output_tokens': output_tokens,
            'cache_read_tokens': cache_read,
            'cache_creation_tokens': cache_creation,
            'cache_hit_rate': round(cache_read / cacheable, 6) if cacheable else None,
            'cost_usd': round(_to_float(row['total_cost_usd']), 6),
            'latency_ms': latency_ms,
            'first_token_ms': first_token_ms,
            'ttft_ms': first_token_ms if first_token_ms is not None and first_token_ms >= 0 else None,
            'output_tps': _output_tokens_per_second(
                output_tokens, latency_ms, first_token_ms,
                data_source=row['data_source'] or '', success=success,
            ),
            'duration_ms': duration_ms,
        })
    return out, truncated


def _load_hourly(conn, params, where, app_filters=None):
    """Per local clock hour token totals from raw logs (rollups are daily only)."""
    hour_expr = "strftime('%Y-%m-%d %H:00', created_at, 'unixepoch', 'localtime')"
    clause = list(where)
    query_params = list(params)
    if app_filters:
        placeholders = ', '.join('?' for _ in app_filters)
        clause.append('app_type IN (' + placeholders + ')')
        query_params.extend(app_filters)
    # Normalize each request before combining apps. Avoid materializing every
    # historical hour and a second strftime per request in the WHERE clause.
    sql = (
        'SELECT ' + hour_expr + ' AS hour, COUNT(*) AS requests, '
        'SUM(MAX(0, input_tokens - CASE WHEN input_token_semantics = 1 '
        'THEN cache_read_tokens ELSE 0 END)) AS uncached_input_tokens, '
        'SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens, '
        'SUM(cache_creation_tokens) AS cache_creation_tokens '
        'FROM proxy_request_logs WHERE ' + ' AND '.join(clause) +
        ' GROUP BY hour HAVING hour IS NOT NULL ORDER BY hour DESC LIMIT ?'
    )
    rows = conn.execute(sql, [*query_params, HOURLY_LIMIT + 1]).fetchall()
    hourly = []
    for row in reversed(rows[:HOURLY_LIMIT]):
        bucket = dict(row)
        bucket['total_tokens'] = sum(bucket[key] for key in (
            'uncached_input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'
        ))
        hourly.append(bucket)
    return hourly, len(rows) > HOURLY_LIMIT


def _collect(conn, path, window, start, end_date, generated_at, fingerprint, app_filters=None,
             start_ts=None, end_ts=None, recap=False, hourly=False, start_at=None, end_at=None):
    """Collect statistics inside ``[start_ts, end_ts)``.

    ``start``/``end_date`` are calendar dates used for rollup selection and for
    the reported ``start_date``/``end_date``. When ``start_ts``/``end_ts`` are
    given the range is a minute-precise range: only raw logs can be attributed
    exactly, so rollups are skipped and ``detail_only`` is set in the result.
    """
    user_version = conn.execute('PRAGMA user_version').fetchone()[0]
    start_str = start.isoformat() if start is not None else None
    end_str = end_date.isoformat()
    detail_only = start_ts is not None or end_ts is not None
    if not detail_only and start is not None:
        start_ts = _day_start_ts(start)
    if end_ts is None:
        end_ts = _day_start_ts(end_date + timedelta(days=1))
    result_meta = {}
    if detail_only:
        result_meta['detail_only'] = True
        if start_at is not None:
            result_meta['start_at'] = start_at
        if end_at is not None:
            result_meta['end_at'] = end_at

    missing_tables = []
    missing_columns = {}
    model_keys = ("request_model", "pricing_model")
    for table, required in REQUIRED_COLUMNS.items():
        columns = _table_columns(conn, table)
        model_keys = tuple(key for key in model_keys if key in columns)
        if not columns:
            missing_tables.append(table)
            continue
        absent = [column for column in required if column not in columns]
        if absent:
            missing_columns[table] = absent
    if missing_tables or missing_columns:
        return {
            'status': 'degraded',
            'reason': 'schema_changed',
            'window': window,
            'app_filter': app_filters if app_filters else None,
            'start_date': start_str,
            'end_date': end_str,
            'generated_at': generated_at,
            'fingerprint': fingerprint,
            'db': str(path),
            'user_version': user_version,
            'expected_user_version': EXPECTED_USER_VERSION,
            'missing_tables': missing_tables,
            'missing_columns': missing_columns,
            'warnings': ['schema_changed'],
            **result_meta,
            **({'hourly': [], 'hourly_truncated': False} if hourly else {}),
        }

    status = 'ok'
    reason = None
    warnings = []
    if user_version < EXPECTED_USER_VERSION:
        status = 'degraded'
        reason = 'user_version_mismatch'
        warnings.append(
            'user_version_mismatch: expected %d, got %d'
            % (EXPECTED_USER_VERSION, user_version)
        )
    elif user_version > EXPECTED_USER_VERSION:
        # Newer DB versions are accepted as ok when REQUIRED_COLUMNS match.
        warnings.append(
            'user_version_newer: expected %d, got %d'
            % (EXPECTED_USER_VERSION, user_version)
        )

    # --- Rollups in the window -------------------------------------------
    # Daily rollups cannot be split to the minute, so a minute-precise range
    # never reads them and reports only exactly attributable request logs.
    if detail_only:
        rollup_rows = []
    elif start is not None:
        rollup_rows = _select(
            conn, 'usage_daily_rollups', ROLLUP_SELECT + model_keys,
            'date >= ? AND date <= ?', (start_str, end_str), 'date',
        )
    else:
        rollup_rows = _select(
            conn, 'usage_daily_rollups', ROLLUP_SELECT + model_keys,
            'date <= ?', (end_str,), 'date',
        )

    total = _empty_metrics()
    by_day = {}
    day_source = {}
    by_app = {}
    by_model = {}
    by_provider = {}
    available_apps = {}
    sources_by_app = {}
    semantics_rows = {}
    rollup_days = set()
    invalid_rollup_dates = 0

    def accumulate(day, app_type, provider_id, model, sem, metrics, record_count, data_source=None):
        # The app chips list every app in the window, even while one is selected.
        _add_metrics(available_apps.setdefault(app_type, _empty_metrics()), metrics)
        if app_filters and app_type not in app_filters:
            return
        _add_metrics(total, metrics)
        _add_metrics(by_day.setdefault(day, _empty_metrics()), metrics)
        _add_metrics(by_app.setdefault(app_type, _empty_metrics()), metrics)
        _add_metrics(by_model.setdefault(model, _empty_metrics()), metrics)
        _add_metrics(by_provider.setdefault((app_type, provider_id), _empty_metrics()), metrics)
        if data_source:
            source_key = (app_type, data_source)
            _add_metrics(sources_by_app.setdefault(source_key, _empty_metrics()), metrics)
        semantics_rows[sem] = semantics_rows.get(sem, 0) + record_count

    # One key per rollup, never one per raw request. NULL variants in logs
    # correspond to empty strings in the non-null rollup primary key.
    covered = set()

    def coverage_key(day, row):
        return (day, row['app_type'], row['provider_id'], row['model'],
                *(row[key] or '' for key in model_keys))

    selected_rollup_days = set()
    selected_log_days = set()
    rollup_row_count = 0
    for row in rollup_rows:
        day = row['date']
        if not _valid_day(day):
            invalid_rollup_dates += 1
            continue
        rollup_days.add(day)
        covered.add(coverage_key(day, row))
        if not app_filters or row['app_type'] in app_filters:
            selected_rollup_days.add(day)
        rollup_row_count += 1
        requests = max(0, _to_int(row['request_count']))
        success = min(max(0, _to_int(row['success_count'])), requests)
        cost = _to_float(row['total_cost_usd'])
        zero_cost = requests if cost == 0.0 else 0
        raw_avg_latency = row['avg_latency_ms']
        if raw_avg_latency is None:
            latency_sum, latency_count = 0.0, 0
        else:
            latency_sum = _to_float(raw_avg_latency) * requests
            latency_count = requests
        sem = _semantics(row['input_token_semantics'])
        metrics = _normalized_metrics(
            requests, success,
            _to_int(row['input_tokens']), _to_int(row['output_tokens']),
            _to_int(row['cache_read_tokens']), _to_int(row['cache_creation_tokens']),
            sem, cost, zero_cost, latency_sum, latency_count,
        )
        accumulate(day, row['app_type'] or '', row['provider_id'] or '', row['model'] or '', sem, metrics, 1)

    if invalid_rollup_dates:
        warnings.append('invalid_rollup_dates_skipped: %d' % invalid_rollup_dates)

    # --- Raw logs in the window (grouped by local day) -------------------
    _require_columns('proxy_request_logs', LOG_GROUP_COLUMNS)
    end_ts = int(end_ts)
    where = ['created_at IS NOT NULL', 'created_at < ?']
    params = [end_ts]
    if start_ts is not None:
        where.append('created_at >= ?')
        params.append(int(start_ts))
    # Keep the full rollup key when available. Older schemas may lack model variants.
    variants = ''.join(', ' + key for key in model_keys) if covered else ''
    _require_columns('proxy_request_logs', model_keys)
    log_sql = (
        "SELECT date(created_at, 'unixepoch', 'localtime') AS day, "
        "app_type, provider_id, model, data_source, input_token_semantics AS sem" + variants + ", "
        "COUNT(*) AS requests, "
        "COALESCE(SUM(CASE WHEN status_code = 200 THEN 1 ELSE 0 END), 0) AS success, "
        # For inclusive inputs, SUM(max(input, cache)) - SUM(cache)
        # equals SUM(max(0, input - cache)) within each semantics group.
        "SUM(CASE WHEN input_token_semantics = 1 THEN "
        "MAX(COALESCE(input_tokens, 0), COALESCE(cache_read_tokens, 0)) "
        "ELSE COALESCE(input_tokens, 0) END) AS input_tokens, "
        "COALESCE(SUM(output_tokens), 0) AS output_tokens, "
        "COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens, "
        "COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens, "
        "COALESCE(SUM(CAST(total_cost_usd AS REAL)), 0) AS cost_usd, "
        "COALESCE(SUM(CASE WHEN CAST(total_cost_usd AS REAL) = 0 THEN 1 ELSE 0 END), 0) "
        "AS zero_cost_requests, "
        "COALESCE(SUM(latency_ms), 0) AS latency_sum, "
        "COALESCE(SUM(CASE WHEN latency_ms IS NOT NULL THEN 1 ELSE 0 END), 0) "
        "AS latency_count "
        "FROM proxy_request_logs WHERE " + ' AND '.join(where) + " "
        "GROUP BY day, app_type, provider_id, model, data_source, sem" + variants
    )

    excluded_days = set()
    included_log_days = set()
    log_row_count = 0
    for row in conn.execute(log_sql, params):
        day = row['day']
        if not _valid_day(day):
            continue
        if covered and coverage_key(day, row) in covered:
            excluded_days.add(day)
            continue
        included_log_days.add(day)
        if not app_filters or row['app_type'] in app_filters:
            selected_log_days.add(day)
        requests = max(0, _to_int(row['requests']))
        if requests == 0:
            continue
        success = min(max(0, _to_int(row['success'])), requests)
        sem = _semantics(row['sem'])
        metrics = _normalized_metrics(
            requests, success,
            _to_int(row['input_tokens']), _to_int(row['output_tokens']),
            _to_int(row['cache_read_tokens']), _to_int(row['cache_creation_tokens']),
            sem, _to_float(row['cost_usd']),
            _to_int(row['zero_cost_requests']),
            _to_float(row['latency_sum']), max(0, _to_int(row['latency_count'])),
        )
        accumulate(day, row['app_type'] or '', row['provider_id'] or '', row['model'] or '', sem, metrics,
                   requests, row['data_source'] or '')
        log_row_count += requests

    for day in by_day:
        if day in selected_rollup_days:
            day_source[day] = 'mixed' if day in selected_log_days else 'rollup'
        else:
            day_source[day] = 'logs'

    overlap_days = len(excluded_days)
    unknown_semantics_rows = sum(
        count for sem, count in semantics_rows.items() if sem not in (1, 2)
    )
    distinct_semantics = [sem for sem, count in semantics_rows.items() if count > 0]
    mixed_semantics = len(distinct_semantics) > 1 or unknown_semantics_rows > 0

    providers, provider_warnings = _load_providers(conn)
    warnings.extend(provider_warnings)

    by_app_list = [
        {'app_type': app_type, **_finalize_metrics(metrics)}
        for app_type, metrics in by_app.items()
    ]
    by_app_list.sort(key=lambda item: (-item['total_tokens'], -item['requests'], item['app_type']))

    model_list = [
        {'model': model, **_finalize_metrics(metrics)}
        for model, metrics in by_model.items()
    ]
    model_list.sort(key=lambda item: (-item['total_tokens'], -item['requests'], item['model']))
    top_models = model_list[:TOP_MODELS_LIMIT]

    provider_list = [
        {'app_type': app_type, 'provider_id': provider_id, **_finalize_metrics(metrics)}
        for (app_type, provider_id), metrics in by_provider.items()
    ]
    provider_list.sort(
        key=lambda item: (-item['total_tokens'], -item['requests'],
                           item['app_type'], item['provider_id'])
    )

    daily = [
        {'date': day, 'source': day_source[day], **_finalize_metrics(by_day[day])}
        for day in sorted(by_day)
    ]

    app_rank = sorted(
        available_apps,
        key=lambda item: (
            -_finalize_metrics(available_apps[item])['total_tokens'],
            -_finalize_metrics(available_apps[item])['requests'],
            item,
        ),
    )

    sources_by_app_list = [
        {'app_type': app_type, 'data_source': data_source, 'requests': metrics['requests']}
        for (app_type, data_source), metrics in sources_by_app.items()
        if metrics['requests']
    ]
    sources_by_app_list.sort(key=lambda item: (-item['requests'], item['app_type'], item['data_source']))

    recent_logs, recent_logs_truncated = _load_recent_logs(conn, params, where, app_filters)
    hourly_rows = None
    hourly_truncated = False
    if hourly:
        hourly_rows, hourly_truncated = _load_hourly(conn, params, where, app_filters)
    recap_result = None
    if recap:
        # Opt-in only: a missing or failing recap module must not affect stats.
        recap_result = _collect_recap(conn, where, params, app_filters or [])

    result = {
        'status': status,
        'window': window,
        'app_filter': app_filters if app_filters else None,
        **result_meta,
        'available_apps': app_rank,
        'start_date': start_str,
        'end_date': end_str,
        'generated_at': generated_at,
        'fingerprint': fingerprint,
        'db': str(path),
        'user_version': user_version,
        'expected_user_version': EXPECTED_USER_VERSION,
        'totals': _finalize_metrics(total),
        'mixed_semantics': mixed_semantics,
        'unknown_semantics_rows': unknown_semantics_rows,
        'semantics_rows': {str(sem): count for sem, count in sorted(semantics_rows.items())},
        'by_app': by_app_list,
        'top_models': top_models,
        'by_provider': provider_list,
        'daily': daily,
        'recent_logs': recent_logs,
        'recent_logs_truncated': recent_logs_truncated,
        'sources_by_app': sources_by_app_list,
        'providers': providers,
        'sources': {
            'rollup_rows': rollup_row_count,
            'rollup_days': len(rollup_days),
            'log_rows': log_row_count,
            'log_days': len(included_log_days),
            'overlap_days_excluded': overlap_days,
        },
        'warnings': warnings,
    }
    if recap:
        result['recap'] = recap_result
    if hourly:
        result['hourly'] = hourly_rows
        result['hourly_truncated'] = hourly_truncated
    if reason:
        result['reason'] = reason
    return result


# ---------------------------------------------------------------------------
# Optional recap module (loaded from the script directory, independent failure)
# ---------------------------------------------------------------------------

_RECAP_MODULE_NAME = '_herdr_usage_recap'


def _recap_module_path() -> Path:
    return Path(__file__).resolve().with_name('usage_recap.py')


def _load_recap():
    spec = importlib.util.spec_from_file_location(_RECAP_MODULE_NAME, _recap_module_path())
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _collect_recap(conn, where, params, apps):
    """Call the sibling ``usage_recap.collect_recap`` with independent degradation.

    ``python -I`` keeps the script directory off ``sys.path``, so the module is
    loaded by file path rather than by import name. Any failure degrades only
    the ``recap`` field; statistics remain untouched.
    """
    unavailable = {'status': 'unavailable', 'reason': 'recap_unavailable'}
    try:
        module = _load_recap()
        return module.collect_recap(conn, where, params, apps)
    except FileNotFoundError:
        return unavailable
    except Exception as exc:
        return {**unavailable, 'detail': type(exc).__name__}


# ---------------------------------------------------------------------------
# Public entry points
# ---------------------------------------------------------------------------

def _parse_day(value):
    if not isinstance(value, str) or not DATE_RE.match(value):
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _parse_custom_bound(value):
    """Parse a custom bound: local YYYY-MM-DD, YYYY-MM-DDTHH:mm, or 'now'.

    Returns ``('date', d)``, ``('minute', dt)``, ``('now', None)`` or None when
    the value is malformed. ``now`` is only meaningful for an end bound.
    """
    if not isinstance(value, str):
        return None
    if value == 'now':
        return ('now', None)
    if DATE_RE.match(value):
        day = _parse_day(value)
        return ('date', day) if day is not None else None
    if MINUTE_RE.match(value):
        try:
            return ('minute', datetime.strptime(value, MINUTE_FORMAT))
        except ValueError:
            return None
    return None


def _resolve_custom_range(current_time, today, start_date, end_date):
    """Resolve a custom range into dates plus optional exact timestamps.

    Returns ``(start_date, end_date, start_ts, end_ts, start_at, end_at,
    now_bucket)`` or None for an invalid/reversed range. ``start_ts``/``end_ts``
    are only set for minute-precise ranges (``[start_ts, end_ts)``). Only
    moving bounds need a minute bucket for fingerprint invalidation.
    """
    start_bound = _parse_custom_bound(start_date) if start_date else None
    end_bound = _parse_custom_bound(end_date) if end_date else None
    if start_date and (start_bound is None or start_bound[0] == 'now'):
        return None
    if end_date and end_bound is None:
        return None
    if start_bound is None:
        start_bound = ('date', today - timedelta(days=6))
    if end_bound is None:
        end_bound = ('date', today)
    now_bucket = current_time.strftime(MINUTE_FORMAT)

    if start_bound[0] == 'date' and end_bound[0] == 'date':
        start = start_bound[1]
        end_date_obj = end_bound[1]
        if end_date_obj > today:
            end_date_obj = today
        if start > end_date_obj:
            return None
        if (end_date_obj - start).days + 1 > MAX_CUSTOM_DAYS:
            start = end_date_obj - timedelta(days=MAX_CUSTOM_DAYS - 1)
        return start, end_date_obj, None, None, None, None, None

    if start_bound[0] == 'minute':
        start_boundary = start_bound[1]
    else:
        start_boundary = datetime.combine(start_bound[1], time.min)
    start_ts = int(start_boundary.timestamp())

    end_is_now = end_bound[0] == 'now'
    minute_end = end_bound[0] == 'minute' and end_bound[1] <= current_time
    if end_is_now:
        # Include requests up to and including the current second.
        end_ts = int(current_time.timestamp()) + 1
    elif minute_end:
        # A whole minute bound covers that minute inclusively.
        end_ts = int(end_bound[1].timestamp()) + 60
    elif end_bound[0] == 'minute':
        # A future minute is clamped to now, like future dates are clamped to today.
        end_ts = int(current_time.timestamp()) + 1
    else:
        end_day = end_bound[1]
        if end_day > today:
            end_day = today
        end_ts = _day_start_ts(end_day + timedelta(days=1))

    if start_ts >= end_ts:
        return None
    max_span = MAX_CUSTOM_DAYS * 86400
    if end_ts - start_ts > max_span:
        start_ts = end_ts - max_span
    start_display = datetime.fromtimestamp(start_ts)
    end_display = datetime.fromtimestamp(end_ts - 1)
    start_at = start_display.strftime(MINUTE_FORMAT)
    end_at = end_display.strftime(MINUTE_FORMAT)
    moving = end_is_now or (end_bound[0] == 'minute' and not minute_end)
    return (start_display.date(), end_display.date(), start_ts, end_ts,
            start_at, end_at, now_bucket if moving else None)


def collect(window, db_path=None, previous_fingerprint=None, now=None, app=None, apps=None,
            start_date=None, end_date=None, recap=False, hourly=False):
    """Collect usage statistics and always return a JSON-serializable dict."""
    if window not in WINDOWS:
        return {'status': 'unavailable', 'reason': 'invalid_window', 'window': str(window)}
    app_filters = []
    raw_apps = []
    if app is not None:
        raw_apps.append(app)
    if apps:
        raw_apps.extend(apps)
    for item in raw_apps:
        value = str(item)
        if not APP_RE.match(value):
            return {'status': 'unavailable', 'reason': 'invalid_app', 'window': window}
        if value not in app_filters:
            app_filters.append(value)
    app_filters.sort()

    current_time = _local_naive(now)
    today = current_time.date()
    generated_at = int(current_time.timestamp())
    start = None
    end_date_obj = today
    start_ts = None
    end_ts = None
    start_at = None
    end_at = None
    detail_only = False
    now_bucket = None

    if window == '24h':
        detail_only = True
        now_bucket = current_time.strftime(MINUTE_FORMAT)
        rolling_start = datetime.fromtimestamp(generated_at - 86400)
        start = rolling_start.date()
        end_date_obj = current_time.date()
        start_ts = generated_at - 86400
        end_ts = generated_at + 1
        start_at = rolling_start.strftime(MINUTE_FORMAT)
        end_at = current_time.strftime(MINUTE_FORMAT)
        fp_start, fp_end = start_at, end_at
    elif window == 'custom':
        resolved = _resolve_custom_range(current_time, today, start_date, end_date)
        if resolved is None:
            return {'status': 'unavailable', 'reason': 'invalid_range', 'window': window}
        start, end_date_obj, start_ts, end_ts, start_at, end_at, now_bucket = resolved
        fp_start, fp_end = start_at or start, end_at or end_date_obj
        detail_only = start_ts is not None or end_ts is not None
    else:
        start = _window_start(window, today)
        end_date_obj = today
        fp_start = start.isoformat() if start is not None else None
        fp_end = end_date_obj.isoformat()

    path = _resolve_db_path(db_path)
    filter_value = app_filters if app_filters else None
    base = {'window': window, 'app_filter': filter_value, 'db': str(path), 'generated_at': generated_at}
    if window in ('custom', '24h'):
        base['start_date'] = start.isoformat() if start is not None else None
        base['end_date'] = end_date_obj.isoformat()
    if detail_only:
        base['detail_only'] = True
        if start_at is not None:
            base['start_at'] = start_at
        if end_at is not None:
            base['end_at'] = end_at

    try:
        exists = path.is_file()
    except OSError:
        exists = False
    if not exists:
        return {**base, 'status': 'unavailable', 'reason': 'missing_db'}

    fingerprint = compute_fingerprint(
        path, window, today, app_filters, fp_start, fp_end,
        detail_only=detail_only, recap=bool(recap), hourly=bool(hourly), now_bucket=now_bucket,
    )
    # Recap also reads Codex and Claude metadata outside the usage DB.
    if not recap and previous_fingerprint and previous_fingerprint == fingerprint:
        return {'unchanged': True, 'fingerprint': fingerprint}

    conn = None
    try:
        # Read-only URI with busy timeout; WAL frames remain visible to readers.
        conn = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=3.0)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA query_only = ON')
        # Use one read snapshot if CC Switch rolls up logs during collection.
        conn.execute('BEGIN')
        return _collect(conn, path, window, start, end_date_obj, generated_at, fingerprint,
                        filter_value, start_ts=start_ts, end_ts=end_ts, recap=bool(recap),
                        hourly=bool(hourly), start_at=start_at, end_at=end_at)
    except sqlite3.OperationalError as exc:
        return _db_failure(base, fingerprint, exc)
    except sqlite3.DatabaseError as exc:
        return _db_failure(base, fingerprint, exc, corrupt=True)
    except OSError:
        return {**base, 'status': 'unavailable', 'reason': 'unreadable',
                'fingerprint': fingerprint}
    except Exception as exc:  # last-resort guard: never crash callers
        return {**base, 'status': 'unavailable', 'reason': 'internal_error',
                'fingerprint': fingerprint, 'detail': type(exc).__name__}
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def main(argv=None):
    parser = argparse.ArgumentParser(
        description='Read-only usage statistics collector for CC Switch.',
    )
    parser.add_argument('--window', required=True, choices=list(WINDOWS))
    parser.add_argument('--app', action='append', default=None)
    parser.add_argument('--start', default=None)
    parser.add_argument('--end', default=None)
    parser.add_argument('--db', default=None)
    parser.add_argument('--fingerprint', default=None)
    parser.add_argument('--recap', action='store_true')
    parser.add_argument('--hourly', action='store_true')
    args = parser.parse_args(argv)

    try:
        result = collect(args.window, args.db, args.fingerprint, apps=args.app,
                         start_date=args.start, end_date=args.end, recap=args.recap,
                         hourly=args.hourly)
    except Exception as exc:  # pragma: no cover - collect already guards everything
        result = {
            'status': 'unavailable',
            'reason': 'internal_error',
            'window': args.window,
            'detail': type(exc).__name__,
        }
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except (AttributeError, ValueError):
        pass
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + '\n')
    sys.stdout.flush()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
