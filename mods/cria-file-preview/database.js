// Read-only SQLite / DuckDB inspection helpers and pure formatters.
// SQLite uses Python stdlib sqlite3 with a read-only URI (100% offline, instant, safe BLOB summaries).
// DuckDB (.duckdb, or .db files carrying the DUCK magic header) uses DuckDB CLI (-readonly -json).

export const PAGE_SIZE = 200;
export const DATABASE_EXTS = new Set(["sqlite", "sqlite3", "db", "db3", "s3db", "duckdb"]);

export function isDatabaseExt(ext) {
  return DATABASE_EXTS.has(String(ext ?? "").toLowerCase());
}

export function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

export function qualifiedDuckdbName(schema, name) {
  return schema && schema !== "main" ? `${quoteIdent(schema)}.${quoteIdent(name)}` : quoteIdent(name);
}

export function formatCell(value) {
  if (value === null || value === undefined) return { text: "NULL", kind: "null" };
  if (typeof value === "object" && value.__blob__ !== undefined) {
    return { text: `<BLOB ${value.__blob__} B>`, kind: "blob" };
  }
  if (typeof value === "boolean") return { text: value ? "true" : "false", kind: "bool" };
  if (typeof value === "number") return { text: String(value), kind: "number" };
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const single = raw.replaceAll("\r\n", " ↵ ").replaceAll("\n", " ↵ ").replaceAll("\t", " → ");
  return { text: single.length > 240 ? single.slice(0, 240) + "…" : single, kind: "text" };
}

export function columnWidthsFor(columns, rows) {
  return columns.map((col, idx) => {
    const headerLen = String(col.name ?? col).length + (col.pk ? 4 : 0);
    let maxLen = headerLen;
    const sample = Math.min(rows.length, 100);
    for (let i = 0; i < sample; i++) {
      const cell = formatCell(rows[i]?.[idx]);
      if (cell.text.length > maxLen) maxLen = cell.text.length;
    }
    return Math.min(340, Math.max(84, maxLen * 7.4 + 22));
  });
}

export function parseDuckdbJson(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export function duckdbCommand(file, sql) {
  return ["duckdb", ["-readonly", "-json", file, "-c", sql]];
}

export function duckdbTablesSql() {
  return "SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name";
}

export function duckdbDescribeSql(schema, name) {
  return `DESCRIBE ${qualifiedDuckdbName(schema, name)}`;
}

export function duckdbCountSql(schema, name) {
  return `SELECT COUNT(*) AS n FROM ${qualifiedDuckdbName(schema, name)}`;
}

export function duckdbRowsSql(schema, name, limit = PAGE_SIZE, offset = 0) {
  return `SELECT * FROM ${qualifiedDuckdbName(schema, name)} LIMIT ${Math.max(1, Math.trunc(limit))} OFFSET ${Math.max(0, Math.trunc(offset))}`;
}

export function duckdbEngineFor(ext) {
  return String(ext ?? "").toLowerCase() === "duckdb" ? "duckdb" : "sqlite";
}

// Single read-only Python 3 stdlib script for SQLite inspection and magic-byte sniffing.
// If the file begins with DuckDB's magic signature ("DUCK" at offset 8), it prints
// {"engine":"duckdb"} so the viewer can hand off cleanly to DuckDB CLI.
export const PYTHON_SQLITE = `
import json, os, sqlite3, sys, urllib.parse

def open_ro(path):
    uri = "file:" + urllib.parse.quote(path.replace("\\\\", "/"), safe="/:")
    if os.name == "nt" and not uri.startswith("file:///"):
        uri = "file:///" + uri[5:]
    try:
        conn = sqlite3.connect(uri + "?mode=ro", uri=True, timeout=2.0)
        conn.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchall()
        return conn
    except sqlite3.OperationalError:
        return sqlite3.connect(uri + "?mode=ro&immutable=1", uri=True, timeout=2.0)

def safe_val(v):
    if v is None or isinstance(v, (int, bool, str)):
        return v
    if isinstance(v, float):
        if v != v:
            return "NaN"
        if v == float("inf"):
            return "Infinity"
        if v == float("-inf"):
            return "-Infinity"
        return v
    if isinstance(v, (bytes, bytearray, memoryview)):
        return {"__blob__": len(v)}
    return str(v)

def qid(name):
    return '"' + name.replace('"', '""') + '"'

path = sys.argv[1]
mode = sys.argv[2]

if not os.path.isfile(path):
    print("This file is no longer available", file=sys.stderr)
    sys.exit(3)

try:
    with open(path, "rb") as f:
        header = f.read(16)
except OSError as e:
    print(str(e), file=sys.stderr)
    sys.exit(1)

if len(header) >= 12 and header[8:12] == b"DUCK":
    print(json.dumps({"engine": "duckdb"}))
    sys.exit(0)
if header and not header.startswith(b"SQLite format 3\\x00"):
    print("Not a recognized SQLite or DuckDB database file", file=sys.stderr)
    sys.exit(4)

conn = open_ro(path)
try:
    cur = conn.cursor()
    if mode == "tables":
        items = []
        rows = cur.execute(
            "SELECT name, type, sql FROM sqlite_master "
            "WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' "
            "ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name COLLATE NOCASE"
        ).fetchall()
        for name, kind, sql in rows:
            count = None
            if kind == "table":
                try:
                    count = cur.execute("SELECT COUNT(*) FROM " + qid(name)).fetchone()[0]
                except Exception:
                    count = None
            items.append({"schema": "main", "name": name, "type": kind, "rowCount": count, "sql": sql or ""})
        print(json.dumps({"engine": "sqlite", "tables": items}, ensure_ascii=False, separators=(",", ":")))
    elif mode == "table":
        table = sys.argv[3]
        limit = int(sys.argv[4])
        offset = int(sys.argv[5])
        meta = cur.execute(
            "SELECT type, sql FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')",
            (table,)
        ).fetchone()
        if not meta:
            print("Table no longer exists: " + table, file=sys.stderr)
            sys.exit(5)
        kind, sql = meta
        cols = [
            {
                "name": r[1],
                "type": r[2] or "",
                "notnull": bool(r[3]),
                "dflt": r[4],
                "pk": bool(r[5]),
            }
            for r in cur.execute("PRAGMA table_info(" + qid(table) + ")").fetchall()
        ]
        indexes = []
        if kind == "table":
            for r in cur.execute("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name", (table,)).fetchall():
                indexes.append({"name": r[0], "sql": r[1] or "(autoindex)"})
        row_count = None
        try:
            row_count = cur.execute("SELECT COUNT(*) FROM " + qid(table)).fetchone()[0]
        except Exception:
            row_count = None
        data_rows = []
        if cols:
            raw_rows = cur.execute(
                "SELECT * FROM " + qid(table) + " LIMIT ? OFFSET ?",
                (limit, offset),
            ).fetchall()
            data_rows = [[safe_val(v) for v in row] for row in raw_rows]
        print(json.dumps({
            "engine": "sqlite",
            "table": table,
            "type": kind,
            "sql": sql or "",
            "columns": cols,
            "indexes": indexes,
            "rowCount": row_count,
            "offset": offset,
            "limit": limit,
            "rows": data_rows,
        }, ensure_ascii=False, separators=(",", ":")))
    else:
        print("Unknown mode: " + mode, file=sys.stderr)
        sys.exit(2)
except sqlite3.DatabaseError as e:
    print("SQLite error: " + str(e), file=sys.stderr)
    sys.exit(6)
finally:
    conn.close()
`;
