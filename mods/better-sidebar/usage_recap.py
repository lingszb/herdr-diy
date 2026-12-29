#!/usr/bin/env python3
"""Read-only project attribution (recap) for usage logs.

collect_recap(conn, where, params, apps, home=None) groups detail log rows by
(app_type, session_id) and maps those sessions to local project paths using
only local session metadata:

- Codex: threads.id / threads.cwd in ~/.codex/state_5.sqlite
- Claude: sessionId / cwd in ~/.claude/projects/**/<uuid>.jsonl

Only metadata is retained. The bounded prefix of a matching Claude file
can contain message content, which is never returned.
"""
from __future__ import annotations

import json
import math
import os
import re
import sqlite3
from pathlib import Path

MAX_SESSIONS = 500
CLAUDE_HEAD_BYTES = 65536
SQL_BATCH = 400
MAX_PATH_LENGTH = 1024

UUID_RE = re.compile(
    r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-'
    r'[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
)

REQUIRED_COLUMNS = frozenset({
    'created_at', 'app_type', 'session_id', 'input_tokens', 'output_tokens',
    'cache_read_tokens', 'input_token_semantics', 'total_cost_usd',
})

EMPTY_RESULT = {
    'projects': [],
    'unmatched_requests': 0,
    'log_requests': 0,
    'truncated': False,
}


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


def _to_optional_int(value):
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _to_float(value) -> float:
    if value is None:
        return 0.0
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    return number if math.isfinite(number) else 0.0


def _normalize_cwd(value):
    """Return a normalized absolute cwd, or None for unsafe/non-absolute paths.

    Backslashes are normalized to '/', repeated separators and '.' segments are
    dropped, and any '..' segment rejects the path.
    """
    if not isinstance(value, str):
        return None
    value = value.strip()
    if not value or len(value) > MAX_PATH_LENGTH:
        return None
    if any(ord(ch) < 0x20 or ch == '\x7f' for ch in value):
        return None
    raw = value.replace('\\', '/')
    if raw.startswith('//?/') and raw[5:7] == ':/':
        raw = raw[4:]
    if raw.startswith('//'):
        head, rest = '//', raw[2:]
    elif raw.startswith('/'):
        head, rest = '/', raw[1:]
    elif len(raw) >= 3 and raw[0].isalpha() and raw[1] == ':' and raw[2] == '/':
        head, rest = raw[:3], raw[3:]
    else:
        return None
    parts = []
    for part in rest.split('/'):
        if part in ('', '.'):
            continue
        if part == '..':
            return None
        parts.append(part)
    if head == '//':
        return ('//' + '/'.join(parts)) if parts else None
    return head + '/'.join(parts)


def _valid_codex_id(value) -> bool:
    return (
        isinstance(value, str) and 0 < len(value) <= 256
        and not any(ord(ch) < 0x20 for ch in value)
    )


def _leading_metadata(text):
    # Decode complete top-level pairs only. Never mistake nested message fields
    # or a JSON example in the conversation for session metadata.
    decoder = json.JSONDecoder()
    rest = text.lstrip()
    fields = {}
    if not rest.startswith('{'):
        return fields
    while rest.startswith(('{', ',')):
        try:
            key, pos = decoder.raw_decode(rest[1:].lstrip())
            rest = rest[1:].lstrip()[pos:].lstrip()
            if not isinstance(key, str) or not rest.startswith(':'):
                break
            rest = rest[1:].lstrip()
            value, pos = decoder.raw_decode(rest)
            if key in ('sessionId', 'cwd'):
                fields[key] = value
                if len(fields) == 2:
                    break
            rest = rest[pos:].lstrip()
        except (ValueError, RecursionError):
            break
    return fields


def _read_claude_cwd(path: Path, session_id: str, root_real: Path):
    try:
        resolved = path.resolve(strict=True)
        resolved.relative_to(root_real)
    except (OSError, ValueError):
        return None
    try:
        with resolved.open('rb') as handle:
            raw = handle.read(CLAUDE_HEAD_BYTES)
    except OSError:
        return None
    if not raw:
        return None
    text = raw.decode('utf-8', 'replace')
    lines = text.split('\n')
    complete = lines if raw.endswith(b'\n') else lines[:-1]
    for line in complete:
        line = line.strip()
        if not line:
            continue
        try:
            data = json.loads(line)
        except ValueError:
            continue
        if isinstance(data, dict) and data.get('sessionId') == session_id:
            cwd = _normalize_cwd(data.get('cwd'))
            if cwd is not None:
                return cwd
    if not raw.endswith(b'\n'):
        # The bounded head may cut the metadata line before its end; metadata
        # fields precede message content, so inspect only that leading prefix.
        meta = _leading_metadata(lines[-1])
        if meta.get('sessionId') == session_id:
            return _normalize_cwd(meta.get('cwd'))
    return None


def _load_claude_projects(session_ids, home: Path):
    wanted = {
        sid for sid in session_ids
        if isinstance(sid, str) and UUID_RE.match(sid)
    }
    if not wanted:
        return {}
    root = home / '.claude' / 'projects'
    try:
        root_real = root.resolve(strict=True)
        if not root_real.is_dir():
            return {}
    except OSError:
        return {}
    result = {}
    remaining = set(wanted)
    try:
        with os.scandir(root_real) as directories:
            for directory in directories:
                if not remaining:
                    break
                try:
                    if not directory.is_dir(follow_symlinks=False) or getattr(os.path, 'isjunction', lambda _: False)(directory.path):
                        continue
                except OSError:
                    continue
                try:
                    with os.scandir(directory.path) as files:
                        for entry in files:
                            if not remaining:
                                break
                            name = entry.name
                            if not name.endswith('.jsonl'):
                                continue
                            sid = name[:-6]
                            if sid not in remaining:
                                continue
                            try:
                                if not entry.is_file(follow_symlinks=False):
                                    continue
                                cwd = _read_claude_cwd(
                                    Path(entry.path), sid, root_real
                                )
                            except OSError:
                                continue
                            if cwd is not None:
                                result[sid] = cwd
                                remaining.discard(sid)
                except OSError:
                    continue
    except OSError:
        pass
    return result


def _find_codex_state_db(home: Path):
    codex_dir = home / '.codex'
    preferred = codex_dir / 'state_5.sqlite'
    try:
        if preferred.is_file():
            return preferred
    except OSError:
        pass
    try:
        if not codex_dir.is_dir():
            return None
    except OSError:
        return None
    candidates = []
    version_re = re.compile(r'^state_(\d+)\.sqlite$')
    try:
        for entry in codex_dir.iterdir():
            match = version_re.match(entry.name)
            if not match:
                continue
            try:
                if entry.is_file():
                    candidates.append((int(match.group(1)), entry))
            except OSError:
                continue
    except OSError:
        return None
    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1]


def _load_codex_projects(session_ids, home: Path):
    wanted = sorted({sid for sid in session_ids if _valid_codex_id(sid)})
    if not wanted:
        return {}
    db_path = _find_codex_state_db(home)
    if db_path is None:
        return {}
    conn = None
    try:
        conn = sqlite3.connect(
            db_path.resolve().as_uri() + '?mode=ro', uri=True, timeout=3.0
        )
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA query_only = ON')
        columns = {
            row[1] for row in conn.execute('PRAGMA table_info("threads")')
        }
        if not {'id', 'cwd'}.issubset(columns):
            return {}
        result = {}
        for offset in range(0, len(wanted), SQL_BATCH):
            chunk = wanted[offset:offset + SQL_BATCH]
            sql = (
                'SELECT id, cwd FROM threads WHERE id IN ('
                + ','.join('?' for _ in chunk) + ')'
            )
            for row in conn.execute(sql, chunk):
                cwd = _normalize_cwd(row['cwd'])
                if cwd is not None:
                    result[str(row['id'])] = cwd
        return result
    except (sqlite3.Error, OSError, ValueError):
        return {}
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def collect_recap(conn, where, params, apps, home=None):
    """Attribute filtered usage log requests to local projects.

    Returns {projects, unmatched_requests, log_requests, truncated}; every
    matching log request is either counted in one listed project session or in
    unmatched_requests (including requests dropped by the session limit).
    """
    try:
        columns = {
            row[1] for row in conn.execute('PRAGMA table_info("proxy_request_logs")')
        }
    except sqlite3.Error:
        return dict(EMPTY_RESULT)
    if not REQUIRED_COLUMNS.issubset(columns):
        return dict(EMPTY_RESULT)

    clauses = ['(' + str(clause) + ')' for clause in (where or [])]
    query_params = list(params or [])
    if apps:
        values = [apps] if isinstance(apps, str) else list(apps)
        values = list(dict.fromkeys(str(app) for app in values))
        clauses.append('app_type IN (' + ','.join('?' for _ in values) + ')')
        query_params.extend(values)
    base_where = (' WHERE ' + ' AND '.join(clauses)) if clauses else ''
    try:
        total_row = conn.execute(
            'SELECT COUNT(*) FROM proxy_request_logs' + base_where, query_params
        ).fetchone()
        log_requests = max(0, _to_int(total_row[0] if total_row else 0))
        limit = max(0, int(MAX_SESSIONS))
        session_clauses = clauses + [
            "session_id IS NOT NULL AND TRIM(session_id) <> ''"
        ]
        writes = ' + COALESCE(SUM(cache_creation_tokens), 0)' if 'cache_creation_tokens' in columns else ''
        session_sql = (
            'SELECT app_type, session_id, COUNT(*) AS requests, '
            'COALESCE(SUM(CASE WHEN input_token_semantics = 1 THEN '
            'MAX(CAST(COALESCE(input_tokens, 0) AS INTEGER), '
            'CAST(COALESCE(cache_read_tokens, 0) AS INTEGER)) ELSE '
            'CAST(COALESCE(input_tokens, 0) AS INTEGER) + '
            'CAST(COALESCE(cache_read_tokens, 0) AS INTEGER) END), 0) + '
            'COALESCE(SUM(CAST(COALESCE(output_tokens, 0) AS INTEGER)), 0) '
            + writes + ' AS tokens, '
            'COALESCE(SUM(CAST(COALESCE(total_cost_usd, 0) AS REAL)), 0) '
            'AS cost_usd, '
            'MIN(created_at) AS first, MAX(created_at) AS last '
            'FROM proxy_request_logs WHERE ' + ' AND '.join(session_clauses) +
            ' GROUP BY app_type, session_id '
            'ORDER BY requests DESC, last DESC, app_type ASC, session_id ASC '
            'LIMIT ?'
        )
        rows = conn.execute(
            session_sql, query_params + [limit + 1]
        ).fetchall()
    except sqlite3.Error:
        return dict(EMPTY_RESULT)

    truncated = len(rows) > limit
    rows = rows[:limit]

    try:
        home_path = Path(home) if home is not None else Path.home()
    except (TypeError, RuntimeError, OSError):
        home_path = None

    codex_ids = set()
    claude_ids = set()
    for row in rows:
        app = row[0] if row[0] is not None else ''
        sid = row[1]
        if not isinstance(sid, str):
            continue
        if app == 'codex':
            codex_ids.add(sid)
        elif app == 'claude':
            claude_ids.add(sid)
    codex_paths = (
        _load_codex_projects(codex_ids, home_path)
        if home_path is not None and codex_ids else {}
    )
    claude_paths = (
        _load_claude_projects(claude_ids, home_path)
        if home_path is not None and claude_ids else {}
    )

    projects = {}
    attributed = 0
    for row in rows:
        app = row[0] if row[0] is not None else ''
        sid_raw = row[1]
        sid = sid_raw if isinstance(sid_raw, str) else str(sid_raw)
        if app == 'codex':
            path = codex_paths.get(sid)
        elif app == 'claude':
            path = claude_paths.get(sid)
        else:
            path = None
        if path is None:
            continue
        requests = max(0, _to_int(row[2]))
        tokens = max(0, _to_int(row[3]))
        cost = _to_float(row[4])
        project = projects.get(path)
        if project is None:
            project = {
                'path': path,
                'requests': 0,
                'tokens': 0,
                'cost_usd': 0.0,
                'sessions': [],
            }
            projects[path] = project
        project['requests'] += requests
        project['tokens'] += tokens
        project['cost_usd'] += cost
        project['sessions'].append({
            'id': sid,
            'app_type': app,
            'requests': requests,
            'tokens': tokens,
            'cost_usd': round(cost, 6),
            'first': _to_optional_int(row[5]),
            'last': _to_optional_int(row[6]),
        })
        attributed += requests

    project_list = sorted(
        projects.values(),
        key=lambda item: (-item['requests'], -item['tokens'], item['path']),
    )
    for project in project_list:
        project['cost_usd'] = round(project['cost_usd'], 6)
    return {
        'projects': project_list,
        'unmatched_requests': max(0, log_requests - attributed),
        'log_requests': log_requests,
        'truncated': truncated,
    }
