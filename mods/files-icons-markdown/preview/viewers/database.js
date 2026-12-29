import { hostPlatform } from "../host.js";
// Read-only SQLite / DuckDB database viewer: tables/views list on the left,
// paginated data grid and schema/CREATE SQL on the right.
import { div } from "gpui-kit";
import { v_flex, h_flex, v_virtual_list, Scrollbar } from "gpui-base";
import { exec, theme, settings } from "herdr";
import { extension } from "../kinds.js";
import { native } from "../paths.js";
import { systemOf } from "../system.js";
import {
  PAGE_SIZE,
  PYTHON_SQLITE,
  columnWidthsFor,
  duckdbCommand,
  duckdbCountSql,
  duckdbDescribeSql,
  duckdbEngineFor,
  duckdbRowsSql,
  duckdbTablesSql,
  formatCell,
  parseDuckdbJson,
} from "../database.js";
import { codeState, codeView } from "./text.js";
import { segmented } from "./controls.js";

const ROW = 26, NUMBER = 52;
let views = 0;

function pythonProgram(system, on) {
  return !on && system === "windows" ? "python" : "python3";
}

function formatDuckdbError(err) {
  const text = String(err ?? "").trim();
  if (/program not found|cannot start duckdb/i.test(text)) {
    return "DuckDB CLI is not installed or not on PATH. Install duckdb to preview .duckdb files.";
  }
  return text.split("\n")[0] || "Cannot read this DuckDB database.";
}

async function runDuckdb(file, sql, on) {
  let result;
  try {
    result = await exec(...duckdbCommand(file, sql), { on });
  } catch (e) {
    throw new Error(formatDuckdbError(e?.message ?? e));
  }
  if (result.code !== 0) throw new Error(formatDuckdbError(result.stderr || result.stdout));
  return parseDuckdbJson(result.stdout);
}

async function loadTablesDuckdb(file, on) {
  const raw = await runDuckdb(file, duckdbTablesSql(), on);
  const tables = [];
  for (const row of raw) {
    const schema = row.table_schema ?? "main";
    const name = row.table_name;
    const type = /view/i.test(String(row.table_type ?? "")) ? "view" : "table";
    let rowCount = null;
    if (type === "table") {
      try {
        const countRows = await runDuckdb(file, duckdbCountSql(schema, name), on);
        const n = Number(countRows[0]?.n);
        if (Number.isFinite(n)) rowCount = n;
      } catch {}
    }
    tables.push({ schema, name, type, rowCount, sql: "" });
  }
  return { engine: "duckdb", tables };
}

async function loadTableDuckdb(file, table, offset, on) {
  const desc = await runDuckdb(file, duckdbDescribeSql(table.schema, table.name), on);
  const columns = desc.map((c) => ({
    name: c.column_name,
    type: c.column_type ?? "",
    notnull: String(c.null ?? "").toUpperCase() === "NO",
    dflt: c.default ?? null,
    pk: String(c.key ?? "").toUpperCase() === "PRI",
  }));
  let rowCount = null;
  try {
    const countRows = await runDuckdb(file, duckdbCountSql(table.schema, table.name), on);
    const n = Number(countRows[0]?.n);
    if (Number.isFinite(n)) rowCount = n;
  } catch {}
  const objects = columns.length ? await runDuckdb(file, duckdbRowsSql(table.schema, table.name, PAGE_SIZE, offset), on) : [];
  const rows = objects.map((obj) => columns.map((c) => obj[c.name]));
  return {
    engine: "duckdb",
    table: table.name,
    schema: table.schema,
    type: table.type,
    sql: "",
    columns,
    indexes: [],
    rowCount,
    offset,
    limit: PAGE_SIZE,
    rows,
  };
}

async function runPythonSqlite(file, args, system, on) {
  const path = system === "windows" ? native(file, "windows") : file;
  const cmd = pythonProgram(system, on);
  const result = await exec(cmd, ["-I", "-S", "-X", "utf8", "-c", PYTHON_SQLITE, path, ...args], { on });
  if (result.code === 9009) throw new Error("Python 3 is required to preview SQLite files on Windows.");
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Cannot read SQLite file").trim());
  return JSON.parse(result.stdout);
}

async function loadTables(file, system, on) {
  const hint = duckdbEngineFor(extension(file));
  if (hint === "duckdb") return loadTablesDuckdb(system === "windows" ? native(file, "windows") : file, on);
  const data = await runPythonSqlite(file, ["tables"], system, on);
  if (data.engine === "duckdb") {
    return loadTablesDuckdb(system === "windows" ? native(file, "windows") : file, on);
  }
  return data;
}

async function loadTable(engine, file, table, page, system, on) {
  const offset = Math.max(0, (page - 1) * PAGE_SIZE);
  if (engine === "duckdb") {
    return loadTableDuckdb(system === "windows" ? native(file, "windows") : file, table, offset, on);
  }
  return runPythonSqlite(file, ["table", table.name, String(PAGE_SIZE), String(offset)], system, on);
}

function tableKey(t) {
  return `${t.schema ?? "main"}.${t.name}`;
}

export default {
  id: "database",
  async load(file, env, previous) {
    const system = systemOf(hostPlatform(), env.on, settings()?.wsl);
    const { engine, tables } = await loadTables(file, system, env.on);
    const prevKey = previous?.selected ? tableKey(previous.selected) : null;
    const selected = tables.find((t) => tableKey(t) === prevKey) ?? tables[0] ?? null;
    const tab = previous?.tab ?? "data";
    let page = previous?.page ?? 1;
    let data = null, sqlEditor = null, error = null;
    if (selected) {
      const totalPages = selected.rowCount !== null ? Math.max(1, Math.ceil(selected.rowCount / PAGE_SIZE)) : 1;
      page = Math.max(1, Math.min(page, totalPages));
      try {
        data = await loadTable(engine, file, selected, page, system, env.on);
        if (data.sql) sqlEditor = codeState(data.sql, "sql");
      } catch (e) {
        error = String(e?.message ?? e);
      }
    }
    return {
      engine,
      system,
      tables,
      selected,
      tab,
      page,
      data,
      widths: data ? columnWidthsFor(data.columns, data.rows) : [],
      sqlEditor,
      error,
      busy: false,
      request: 0,
      id: `cria-file-preview-db-${++views}`,
    };
  },

  reloadTable(state, env, cx, nextTable, nextPage) {
    if (!nextTable) return;
    const req = ++state.request;
    state.selected = nextTable;
    state.page = nextPage;
    state.busy = true;
    state.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const data = await loadTable(state.engine, env.file, nextTable, nextPage, state.system, env.on);
        if (state.request !== req) return;
        state.sqlEditor?.release();
        state.data = data;
        state.widths = columnWidthsFor(data.columns, data.rows);
        state.sqlEditor = data.sql ? codeState(data.sql, "sql") : null;
      } catch (e) {
        if (state.request === req) state.error = String(e?.message ?? e);
      } finally {
        if (state.request === req) { state.busy = false; cx.notify(); }
      }
    });
  },

  toolbar(state, env) {
    const t = theme();
    const total = state.data?.rowCount;
    const pages = total !== null && total !== undefined ? Math.max(1, Math.ceil(total / PAGE_SIZE)) : null;
    const hasMore = pages !== null ? state.page < pages : (state.data?.rows?.length ?? 0) === PAGE_SIZE;
    const engineLabel = state.engine === "duckdb" ? "DuckDB" : "SQLite";
    const pagerBtn = (id, label, enabled, delta) =>
      div().id(`cria-file-preview-db-${id}`).size(26).flex().items_center().justify_center().rounded(6)
        .text_size(13).text_color(enabled ? t.muted : t.dim)
        .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.reloadTable(state, env, cx, state.selected, state.page + delta)))
        .child(label);
    return h_flex().flex_wrap().gap(8).items_center().text_size(12).text_color(t.dim)
      .child(div().px(6).py(2).rounded(5).bg(t.chrome).text_size(11).text_color(t.muted).tooltip("Read-only database preview").child(`${engineLabel} · RO`))
      .when(Boolean(state.selected && state.tab === "data" && total !== null && total !== undefined), (el) =>
        el.child(div().child(`${total.toLocaleString()} rows · ${state.data?.columns?.length ?? 0} cols`)))
      .when(Boolean(state.selected && state.tab === "data"), (el) =>
        el.child(h_flex().gap(2).items_center()
          .child(pagerBtn("prev", "‹", !state.busy && state.page > 1, -1))
          .child(div().px(4).text_size(12).text_color(t.muted).child(pages ? `${state.page} / ${pages}` : `Page ${state.page}`))
          .child(pagerBtn("next", "›", !state.busy && hasMore, 1))))
      .when(Boolean(state.selected), (el) =>
        el.child(segmented([
          ["db-data", "Data", state.tab === "data", () => { state.tab = "data"; }],
          ["db-schema", "Schema", state.tab === "schema", () => { state.tab = "schema"; }],
        ])));
  },

  render(state, env) {
    const t = theme();
    if (!state.tables.length) {
      return div().p(16).text_color(t.dim).child("This database has no user tables or views.");
    }
    const selKey = state.selected ? tableKey(state.selected) : null;
    const sidebar = v_flex().id(`${state.id}-tables`).w(210).h_full().flex_none().min_h(0).overflow_y_scrollbar()
      .p(8).gap(2).border_r(1).border_color(t.border).bg(t.surface)
      .child(div().px(8).pb(4).text_size(11).font_semibold().text_color(t.dim).child(`Tables & views (${state.tables.length})`))
      .children(state.tables.map((tbl) => {
        const key = tableKey(tbl);
        const on = key === selKey;
        return h_flex().id(`${state.id}-tbl-${key}`).h(28).px(8).gap(6).items_center().rounded(6).cursor_pointer()
          .when(on, (el) => el.bg(t.selected).text_color(t.foreground)).when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
          .on_click((_e, cx) => { if (!on) this.reloadTable(state, env, cx, tbl, 1); })
          .child(div().w(16).flex_none().text_size(10).font_semibold().text_color(tbl.type === "view" ? t.ansi6 : t.ansi4).child(tbl.type === "view" ? "V" : "T"))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(tbl.schema && tbl.schema !== "main" ? key : tbl.name))
          .when(tbl.rowCount !== null && tbl.rowCount !== undefined, (el) =>
            el.child(div().flex_none().text_size(11).text_color(t.dim).child(tbl.rowCount.toLocaleString())));
      }));

    let content;
    if (state.error) {
      content = div().p(16).text_color(t.ansi1).child(state.error);
    } else if (!state.data) {
      content = div().p(16).text_color(t.dim).child(state.busy ? "Loading table…" : "Select a table");
    } else if (state.tab === "schema") {
      const colRow = (c, i) => env.compact
        ? v_flex().px(10).py(6).gap(3).when(i % 2 === 1, el => el.bg(t.surface))
          .child(div().font_medium().child(c.name))
          .child(div().text_color(t.dim).child([c.type || "ANY", c.pk ? "PK" : "", c.notnull ? "NOT NULL" : "nullable",
            c.dflt != null ? "Default " + c.dflt : ""].filter(Boolean).join(" · ")))
        : h_flex().h(26).px(12).gap(12).items_center().when(i % 2 === 1, (el) => el.bg(t.surface))
        .child(div().w(180).flex_none().truncate().font_medium().child(c.name))
        .child(div().w(130).flex_none().truncate().text_color(t.ansi4).child(c.type || "ANY"))
        .child(div().w(68).flex_none().text_color(c.pk ? t.ansi3 : t.dim).child(c.pk ? "PK" : ""))
        .child(div().w(80).flex_none().text_color(c.notnull ? t.ansi2 : t.dim).child(c.notnull ? "NOT NULL" : "nullable"))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(c.dflt !== null && c.dflt !== undefined ? String(c.dflt) : "—"));
      content = v_flex().id(`${state.id}-schema`).flex_1().min_h(0).overflow_y_scrollbar().p(14).gap(14)
        .font_family(settings().font_family ?? "JetBrains Mono").text_size(12.5)
        .child(v_flex().rounded(8).overflow_hidden().border_1().border_color(t.border)
          .when(!env.compact, el => el.child(h_flex().h(28).px(12).gap(12).items_center().bg(t.chrome).border_b(1).border_color(t.border).font_semibold().text_size(11.5).text_color(t.muted)
            .child(div().w(180).flex_none().child("Column"))
            .child(div().w(130).flex_none().child("Type"))
            .child(div().w(68).flex_none().child("Key"))
            .child(div().w(80).flex_none().child("Null"))
            .child(div().flex_1().min_w(0).child("Default"))))
          .children(state.data.columns.map(colRow)))
        .when(state.data.indexes.length > 0, (el) => el.child(v_flex().gap(6)
          .child(div().text_size(11.5).font_semibold().text_color(t.muted).child(`Indexes (${state.data.indexes.length})`))
          .children(state.data.indexes.map((ix) => v_flex().p(10).gap(3).rounded(7).bg(t.surface).border_1().border_color(t.border)
            .child(div().font_semibold().text_size(12).child(ix.name))
            .child(div().text_size(11.5).text_color(t.dim).child(ix.sql))))))
        .when(Boolean(state.sqlEditor), (el) => el.child(v_flex().gap(6)
          .child(div().text_size(11.5).font_semibold().text_color(t.muted).child("CREATE statement"))
          .child(div().h(Math.min(280, Math.max(90, state.data.sql.split("\n").length * 20 + 24))).rounded(7).overflow_hidden().border_1().border_color(t.border)
            .child(codeView(state.sqlEditor)))));
    } else {
      const { columns, rows, offset } = state.data;
      const widths = state.widths;
      const totalWidth = NUMBER + widths.reduce((a, b) => a + b, 0);
      const cellColor = (kind) => kind === "null" ? t.dim : kind === "blob" ? t.ansi5 : kind === "number" ? t.ansi1 : kind === "bool" ? t.ansi6 : t.foreground;
      const drawRow = (vals, i) => h_flex().h(ROW).w(totalWidth).items_center().when(i % 2 === 1, (el) => el.bg(t.surface))
        .child(div().w(NUMBER).flex_none().pr(10).text_right().text_color(t.dim).child(String(offset + i + 1)))
        .children(widths.map((w, c) => {
          const cell = formatCell(vals[c]);
          return div().w(w).flex_none().px(8).truncate().text_color(cellColor(cell.kind)).child(cell.text);
        }));
      const listId = `${state.id}-rows-${state.page}-${selKey}`;
      content = v_flex().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(12.5)
        .child(div().id(`${state.id}-x`).size_full().overflow_x_scrollbar()
          .child(v_flex().min_w(totalWidth).h_full()
            .child(h_flex().h(ROW + 6).w(totalWidth).flex_none().items_center().border_b(1).border_color(t.border).bg(t.chrome).font_semibold()
              .child(div().w(NUMBER).flex_none())
              .children(widths.map((w, c) => h_flex().w(w).flex_none().px(8).gap(4).items_center().min_w(0)
                .child(div().flex_1().min_w(0).truncate().child(columns[c]?.name ?? ""))
                .when(Boolean(columns[c]?.pk), (el) => el.child(div().flex_none().text_size(10).text_color(t.ansi3).child("PK"))))))
            .when(rows.length === 0, (el) => el.child(div().p(14).text_color(t.dim).child(state.busy ? "Loading…" : "Table is empty.")))
            .when(rows.length > 0, (el) => el.child(v_virtual_list(listId, rows.length, ROW, (i) => String(offset + i),
              (range) => rows.slice(range.start, range.end).map((vals, k) => drawRow(vals, range.start + k))).flex_1().min_h(0)))))
        .when(rows.length > 0, (el) => el.child(Scrollbar.vertical(listId).viewport_from_layout().absolute().inset_0()));
    }

    if (env.compact) return v_flex().flex_1().min_h(0).child(sidebar.w_full().h(104)).child(content);
    return h_flex().flex_1().min_h(0).child(sidebar).child(v_flex().flex_1().min_w(0).min_h(0).child(content));
  },

  release: (state) => state.sqlEditor?.release(),
};
