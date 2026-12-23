"""Run with python -B tests/usage_read_benchmark.py [baseline.py]. Synthetic data only."""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta
from pathlib import Path
from statistics import median
from time import perf_counter

from usage_stats_test import DDL, ROOT, SCRIPT


def measure(script, db, window, expected, *extra):
    args = [sys.executable, '-I', '-B', '-X', 'utf8', str(script),
            '--db', str(db), '--window', window, *extra]
    timings = []
    for _ in range(3):
        start = perf_counter()
        output = subprocess.check_output(args, env={**os.environ, "USERPROFILE": str(db.parent), "HOME": str(db.parent)})
        timings.append((perf_counter() - start) * 1000)
        result = json.loads(output)
        if '--fingerprint' in extra:
            assert result.get('unchanged'), result.keys()
        else:
            assert result['totals']['requests'] == expected, result['totals']
            assert len(result['recent_logs']) <= 40
            if '--hourly' in extra:
                assert len(result['hourly']) == 100
                assert sum(point['requests'] for point in result['hourly']) == expected
            if '--recap' in extra:
                assert result['recap']['log_requests'] == expected
                assert result['recap']['unmatched_requests'] == 50_000
                assert len(result['recap']['projects']) == 10
    print(script.name, window, extra[:1], round(median(timings), 1), 'ms', len(output), 'bytes', flush=True)
    return result['fingerprint']


if __name__ == '__main__':
    root = ROOT / '.tmp/verification'
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root) as folder:
        db = Path(folder) / 'synthetic.db'
        conn = sqlite3.connect(db)
        conn.executescript(DDL + """
            PRAGMA user_version=31;
            CREATE INDEX log_time ON proxy_request_logs(created_at);
        """)
        today = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0)
        days = [int((today - timedelta(days=i)).timestamp()) for i in range(100)]
        conn.executemany("""
            INSERT INTO proxy_request_logs
            (request_id,provider_id,app_type,model,input_tokens,output_tokens,cache_read_tokens,
             cache_creation_tokens,total_cost_usd,latency_ms,status_code,created_at)
            VALUES (?, 'shared', ?, 'model', 100, 20, 30, 0, '0.001', 120, 200, ?)
        """, ((str(i), ('claude', 'codex')[i % 2], days[i // 1000] + i % 1000)
              for i in range(100_000)))
        conn.execute("UPDATE proxy_request_logs SET session_id='demo-' || (CAST(request_id AS INTEGER) % 200)")
        conn.commit()
        conn.close()
        (db.parent / '.codex').mkdir()
        index = sqlite3.connect(db.parent / '.codex/state_5.sqlite')
        index.execute('CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT)')
        index.executemany('INSERT INTO threads VALUES (?, ?)', [
            ('demo-' + str(i), '/demo/project-' + str(i // 20)) for i in range(200)
        ])
        index.commit()
        index.close()
        for script in [*map(Path, sys.argv[1:]), SCRIPT]:
            measure(script, db, 'today', 1000)
            measure(script, db, '7d', 3500, '--app', 'codex')
            fp = measure(script, db, 'all', 100_000)
            measure(script, db, 'all', 100_000, '--fingerprint', fp)

        hourly_fp = measure(SCRIPT, db, 'all', 100_000, '--hourly')
        measure(SCRIPT, db, 'all', 100_000, '--hourly', '--fingerprint', hourly_fp)
        recap_fp = measure(SCRIPT, db, 'all', 100_000, '--recap')
        measure(SCRIPT, db, 'all', 100_000, '--fingerprint', recap_fp, '--recap')
