/**
 * SQLite (D1) -> MySQL (TiDB) SQL translation for the agent service.
 *
 * The agent mappers were written against D1 and deliberately stay the single
 * source of truth for agent SQL. When AGENT_DB_PROVIDER=tidb, every statement
 * passes through this translator before it reaches TiDB, so the
 * Controller -> Service -> Interface -> Mapper layering and every mapper
 * interface remain unchanged. The translator only rewrites the dialect
 * surface the agent actually uses (inventoried in TIDB.md); anything outside
 * that surface throws instead of silently producing wrong SQL.
 *
 * Statement-level semantics that cannot be expressed by rewriting SQL text
 * (RETURNING, matched-row change counts, the two SQLite triggers, FK
 * cascades) are emulated transactionally by tidb-d1-binding.ts using the
 * analysis returned here.
 */

export type StatementKind = "select" | "insert" | "update" | "delete" | "other";

export interface TranslatedStatement {
  /** MySQL SQL ready to execute (RETURNING already stripped). */
  sql: string;
  kind: StatementKind;
  /** Target table for insert/update/delete, else null. */
  table: string | null;
  /** RETURNING column list when the SQLite statement had one. */
  returning: string | null;
  /** True when the statement is INSERT ... ON CONFLICT DO UPDATE. */
  upsert: boolean;
  /** True when the statement starts with a CTE (WITH ...). */
  cte: boolean;
  /**
   * Translated WHERE clause of an update/delete (without the WHERE keyword),
   * taken from the original statement so the adapter can pre-select matched
   * rows even when execution SQL was restructured (same-table subquery join).
   */
  whereClause: string | null;
  /** Number of ? placeholders inside the SET clause of an update. */
  setParamCount: number;
  /** True when the SET clause assigns the status column (trigger tables). */
  setsStatus: boolean;
  /**
   * When restructuring moved or duplicated placeholders (same-table
   * subquery join, json_each expansion repeating its array expression),
   * the mapping from execution-SQL placeholder order to the mapper's
   * original bind order. Indices may repeat. Null when order is unchanged
   * and nothing was duplicated.
   */
  paramOrder: number[] | null;
}

/** Primary keys of every agent table; used for RETURNING/trigger emulation. */
export const AGENT_TABLE_PRIMARY_KEYS: Record<string, string[]> = {
  admin_runtime_settings: ["id"],
  admin_runtime_settings_audit: ["revision"],
  admin_shared_runtime_settings: ["id"],
  agent_approval: ["id"],
  agent_attachment: ["id"],
  agent_context_memory: ["id"],
  agent_conversation: ["id"],
  agent_event: ["id"],
  agent_image_http_trace: ["id"],
  agent_mcp_server: ["id"],
  agent_memory: ["id"],
  agent_message: ["id"],
  agent_model_charge: ["model_call_id"],
  agent_plugin_connection: ["id"],
  agent_plugin_install: ["id"],
  agent_plugin_oauth_state: ["state_hash"],
  agent_project: ["id"],
  agent_project_binding: ["conversation_id"],
  agent_project_revision: ["id"],
  agent_skill: ["id"],
  agent_tool_invocation: ["id"],
  agent_turn: ["conversation_id", "run_version"],
  agent_user_preferences: ["user_id"],
  agent_weather_geocoding_rate_limit: ["id"],
  agent_web_search_keys: ["id"],
  agent_web_settings: ["id"],
};

/** ISO-8601 UTC with milliseconds, byte-identical to SQLite strftime('%Y-%m-%dT%H:%M:%fZ','now'). */
export const ISO_NOW_SQL =
  "INSERT(DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ'),24,3,'')";

function isoNowPlusSql(amount: number, unit: string): string {
  return `INSERT(DATE_FORMAT(DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ${amount} ${unit}),'%Y-%m-%dT%H:%i:%s.%fZ'),24,3,'')`;
}

/**
 * Column defaults SQLite expressed as functions. TiDB only supports a small
 * set of expression defaults, so the translator injects these values into
 * INSERT statements that omit the column. Constant defaults live in the
 * baseline schema instead.
 */
const INSERT_DEFAULTS: Record<string, Record<string, string>> = {
  agent_approval: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL },
  agent_attachment: { created_at: ISO_NOW_SQL },
  agent_context_memory: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL },
  agent_conversation: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL },
  agent_event: { created_at: ISO_NOW_SQL },
  // SQLite CURRENT_TIMESTAMP format, kept for byte compatibility.
  agent_image_http_trace: { created_at: "DATE_FORMAT(UTC_TIMESTAMP(),'%Y-%m-%d %H:%i:%s')" },
  agent_mcp_server: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL, tools_json: "'[]'" },
  agent_memory: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL },
  agent_message: { created_at: ISO_NOW_SQL },
  agent_model_charge: { created_at: ISO_NOW_SQL, retry_after: isoNowPlusSql(1, "MINUTE") },
  agent_plugin_connection: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL },
  agent_plugin_install: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL, capabilities_json: "'[]'" },
  agent_plugin_oauth_state: { created_at: ISO_NOW_SQL },
  agent_project_revision: { created_at: "DATE_FORMAT(UTC_TIMESTAMP(),'%Y-%m-%d %H:%i:%s')" },
  agent_skill: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL },
  agent_tool_invocation: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL },
  agent_turn: { created_at: ISO_NOW_SQL },
  agent_user_preferences: { updated_at: ISO_NOW_SQL },
  agent_web_search_keys: { created_at: ISO_NOW_SQL, updated_at: ISO_NOW_SQL },
  agent_web_settings: { updated_at: ISO_NOW_SQL },
};

// ---------------------------------------------------------------------------
// Small string-aware SQL scanning helpers. They understand single-quoted
// literals (with '' escaping) and parenthesis nesting, which is all the
// agent's SQL needs; they are not a general SQL parser.
// ---------------------------------------------------------------------------

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

/** Index of the closing paren matching sql[open] === '(', or -1. */
export function matchingParen(sql: string, open: number): number {
  let depth = 0;
  let inString = false;
  for (let i = open; i < sql.length; i++) {
    const ch = sql[i];
    if (inString) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i++;
        else inString = false;
      }
      continue;
    }
    if (ch === "'") inString = true;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split on a separator that appears at parenthesis depth 0 outside strings. */
export function splitTopLevel(sql: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inString) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i++;
        else inString = false;
      }
      continue;
    }
    if (ch === "'") inString = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && sql.startsWith(separator, i)) {
      // Word separators (AND/OR) must not match inside identifiers.
      const before = i === 0 ? " " : sql[i - 1];
      const after = sql[i + separator.length] ?? " ";
      if (/^[A-Za-z]+$/.test(separator) && (isWordChar(before) || isWordChar(after))) continue;
      parts.push(sql.slice(start, i));
      start = i + separator.length;
      i = start - 1;
    }
  }
  parts.push(sql.slice(start));
  return parts;
}

/**
 * Find a keyword (possibly multi-word, e.g. "ON CONFLICT") at parenthesis
 * depth 0 outside string literals. Returns -1 when absent.
 */
export function findTopLevelKeyword(sql: string, keyword: string, from = 0): number {
  const upper = sql.toUpperCase();
  const needle = keyword.toUpperCase();
  let depth = 0;
  let inString = false;
  for (let i = from; i < sql.length; i++) {
    const ch = sql[i];
    if (inString) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i++;
        else inString = false;
      }
      continue;
    }
    if (ch === "'") { inString = true; continue; }
    if (ch === "(") { depth++; continue; }
    if (ch === ")") { depth--; continue; }
    if (depth !== 0) continue;
    if (upper.startsWith(needle, i)) {
      const before = i === 0 ? " " : sql[i - 1];
      const after = sql[i + needle.length] ?? " ";
      if (!isWordChar(before) && !isWordChar(after)) return i;
    }
  }
  return -1;
}

export function countPlaceholders(sql: string): number {
  let count = 0;
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inString) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i++;
        else inString = false;
      }
      continue;
    }
    if (ch === "'") inString = true;
    else if (ch === "?") count++;
  }
  return count;
}

/**
 * Placeholder tokenization. Some rewrites repeat an expression that may
 * contain a ? placeholder (json_each expansion repeats its array
 * expression for JSON_LENGTH and for every element reference). To keep
 * binding exact, translateSqliteToMysql first replaces every placeholder
 * outside string literals with a unique token, lets rewrites duplicate
 * tokens freely, then turns tokens back into ? and reports the resulting
 * paramOrder (indices may repeat).
 */
const PARAM_TOKEN = /__TIDB_PARAM_(\d+)__/g;

function tokenizePlaceholders(sql: string): string {
  if (sql.includes("__TIDB_PARAM_")) {
    throw new Error("SQL already contains the TiDB translator placeholder token");
  }
  let index = 0;
  let inString = false;
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inString) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") { out += sql[i + 1]; i++; }
        else inString = false;
      }
      continue;
    }
    if (ch === "'") { inString = true; out += ch; continue; }
    if (ch === "?") { out += `__TIDB_PARAM_${index++}__`; continue; }
    out += ch;
  }
  return out;
}

function detokenizePlaceholders(sql: string): { sql: string; paramOrder: number[] | null } {
  const order: number[] = [];
  const out = sql.replace(PARAM_TOKEN, (_match, index: string) => {
    order.push(Number(index));
    return "?";
  });
  const identity = order.every((value, position) => value === position);
  return { sql: out, paramOrder: identity ? null : order };
}

interface FunctionCall {
  name: string;
  start: number;
  open: number;
  close: number;
  args: string[];
}

/**
 * Find the first call to any of `names` at any depth. Matching is
 * case-sensitive on purpose: mapper SQL writes SQLite functions lowercase
 * (json_extract, strftime, instr) and CAST/MAX uppercase, while replacements
 * emit the opposite case, so a rewrite never re-matches its own output.
 */
function findFunctionCall(sql: string, names: string[], from = 0): FunctionCall | null {
  const pattern = new RegExp(`\\b(${names.join("|")})\\s*\\(`);
  let searchFrom = from;
  for (;;) {
    const match = pattern.exec(sql.slice(searchFrom));
    if (!match) return null;
    const start = searchFrom + match.index;
    const open = start + match[0].length - 1;
    // Skip matches inside string literals by checking quote parity before.
    let quotes = 0;
    for (let i = 0; i < start; i++) {
      if (sql[i] === "'") {
        if (sql[i + 1] === "'") i++;
        else quotes++;
      }
    }
    if (quotes % 2 === 1) {
      searchFrom = open + 1;
      continue;
    }
    const close = matchingParen(sql, open);
    if (close < 0) throw new Error(`Unbalanced parentheses in SQL near ${match[1]}`);
    const inner = sql.slice(open + 1, close);
    return {
      name: match[1].toLowerCase(),
      start,
      open,
      close,
      args: inner.trim() === "" ? [] : splitTopLevel(inner, ",").map((a) => a.trim()),
    };
  }
}

function replaceCall(sql: string, call: FunctionCall, replacement: string): string {
  return sql.slice(0, call.start) + replacement + sql.slice(call.close + 1);
}

// ---------------------------------------------------------------------------
// Dialect rewrites. Each pass handles one SQLite-ism; passes run until the
// construct is gone. Order matters where constructs nest (json_each contains
// json_extract, json_quote wraps json_extract, ...).
// ---------------------------------------------------------------------------

function rewriteStrftime(sql: string): string {
  for (;;) {
    const call = findFunctionCall(sql, ["strftime"]);
    if (!call) return sql;
    const [format, base, modifier] = call.args;
    if (format !== "'%Y-%m-%dT%H:%M:%fZ'" || base !== "'now'") {
      throw new Error(`Unsupported strftime for TiDB translation: ${sql.slice(call.start, call.close + 1)}`);
    }
    let replacement = ISO_NOW_SQL;
    if (modifier !== undefined) {
      const parsed = /^'([+-]\d+)\s+(minute|minutes|second|seconds|hour|hours|day|days)'$/.exec(modifier);
      if (!parsed) throw new Error(`Unsupported strftime modifier for TiDB translation: ${modifier}`);
      const unit = parsed[2].replace(/s$/, "").toUpperCase();
      replacement = isoNowPlusSql(Number(parsed[1]), unit);
    }
    sql = replaceCall(sql, call, replacement);
  }
}

function jsonExtractSql(expr: string, path: string): string {
  if (expr.includes("?") || path.includes("?")) {
    // The emulation repeats the expression; a placeholder would desync params.
    throw new Error("json_extract with a ? placeholder is not supported by the TiDB translator");
  }
  const extract = `JSON_EXTRACT(${expr},${path})`;
  // SQLite json_extract returns typed scalars (text/integer/real/1/0 for
  // booleans, JSON text for objects/arrays, NULL when missing). Reproduce
  // that typing so comparisons, MAX() and ORDER BY keep their meaning.
  // Invalid JSON yields NULL here where SQLite would throw; every mapper
  // query already guards with json_valid, and NULL is the safer failure.
  return `(CASE WHEN JSON_VALID(${expr}) THEN CASE JSON_TYPE(${extract}) ` +
    `WHEN 'INTEGER' THEN CAST(JSON_UNQUOTE(${extract}) AS SIGNED) ` +
    `WHEN 'UNSIGNED INTEGER' THEN CAST(JSON_UNQUOTE(${extract}) AS UNSIGNED) ` +
    `WHEN 'DOUBLE' THEN CAST(JSON_UNQUOTE(${extract}) AS DOUBLE) ` +
    `WHEN 'DECIMAL' THEN CAST(JSON_UNQUOTE(${extract}) AS DOUBLE) ` +
    `WHEN 'BOOLEAN' THEN IF(${extract}=CAST('true' AS JSON),1,0) ` +
    `WHEN 'NULL' THEN NULL ELSE JSON_UNQUOTE(${extract}) END END)`;
}

/**
 * json_each expansion without JSON_TABLE (unsupported in TiDB) and without
 * LATERAL derived tables (parse-only in TiDB, execution errors).
 *
 * `JOIN json_each(arr) j` becomes a join against a generated numbers table
 * (0..JSON_EACH_MAX-1, built from digit cross joins so no recursion limit
 * applies) filtered by `j.__n < JSON_LENGTH(arr)`, and every `j.value`
 * reference becomes `JSON_EXTRACT(arr, CONCAT('$[', j.__n, ']'))`.
 * `FROM json_each(arr) [alias]` gets the same numbers table plus the length
 * filter injected into that SELECT's WHERE clause. A path argument
 * (json_each(content,'$.items')) extracts the sub-array first and measures
 * JSON_LENGTH(arr, path).
 *
 * The array expression is repeated (length filter + each element
 * reference); placeholder duplication is made exact by the tokenization in
 * translateSqliteToMysql. Arrays longer than JSON_EACH_MAX are truncated
 * to the first JSON_EACH_MAX elements: business arrays here are attachment
 * lists (<=5 per message), gallery items, and bound id lists (hundreds),
 * so the cap is an order of magnitude above real data. Documented in
 * TIDB.md; raising it costs a wider digit table, not correctness elsewhere.
 *
 * Scope limit: references are rewritten within the UNION segment that
 * contains the json_each call, which covers every current mapper query
 * (including the two-branch project media queries that reuse alias j).
 */
const JSON_EACH_MAX = 2000;

function numbersTableSql(suffix: string): string {
  const digit = (max: number) =>
    `(${Array.from({ length: max + 1 }, (_v, i) => `SELECT ${i} AS __n`).join(" UNION ALL ")})`;
  return (
    `(SELECT __d0${suffix}.__n+__d1${suffix}.__n*10+__d2${suffix}.__n*100+__d3${suffix}.__n*1000 AS __n ` +
    `FROM ${digit(9)} __d0${suffix} CROSS JOIN ${digit(9)} __d1${suffix} ` +
    `CROSS JOIN ${digit(9)} __d2${suffix} CROSS JOIN ${digit(1)} __d3${suffix})`
  );
}

interface JsonEachOccurrence {
  call: FunctionCall;
  alias: string;
  aliasEnd: number;
  context: "join" | "from";
  element: string;
  length: string;
}

function rewriteJsonEachSegment(sql: string, counter: { value: number }): string {
  const occurrences: JsonEachOccurrence[] = [];
  let cursor = 0;
  for (;;) {
    const call = findFunctionCall(sql, ["json_each"], cursor);
    if (!call) break;
    cursor = call.close + 1;
    const [expr, path] = call.args;
    if (!expr) throw new Error("json_each without an argument is not supported by the TiDB translator");
    if (expr.includes("?")) {
      throw new Error("json_each with a ? placeholder must go through translateSqliteToMysql");
    }
    if (path !== undefined && !/^'\$[^']*'$/.test(path)) {
      throw new Error(`Unsupported json_each path for TiDB translation: ${path}`);
    }
    const before = sql.slice(0, call.start).trimEnd();
    const context = /\bJOIN$/i.test(before) ? "join" : /\bFROM$/i.test(before) || before.endsWith(",") ? "from" : null;
    if (!context) {
      throw new Error(`Unsupported json_each position for TiDB translation: ...${before.slice(-40)}`);
    }
    const rest = sql.slice(call.close + 1);
    const aliasMatch = /^\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(rest);
    const reserved = new Set(["where", "join", "on", "group", "order", "limit", "union", "left", "right", "inner", "cross", "and", "or", "when", "then", "else", "end", "having", "window"]);
    const hasAlias = aliasMatch !== null && !reserved.has(aliasMatch[1].toLowerCase());
    const alias = hasAlias ? aliasMatch[1] : `__tidb_each_${counter.value}`;
    const aliasEnd = call.close + 1 + (hasAlias ? aliasMatch[0].length : 0);
    if (/^\s+ON\b/i.test(sql.slice(aliasEnd))) {
      throw new Error("json_each with an ON clause is not supported by the TiDB translator");
    }
    if (occurrences.some((occurrence) => occurrence.alias === alias)) {
      throw new Error(`Duplicate json_each alias ${alias} in one SELECT is not supported by the TiDB translator`);
    }
    const base = path ? `JSON_EXTRACT(${expr},${path})` : expr;
    occurrences.push({
      call,
      alias,
      aliasEnd,
      context,
      element: `JSON_EXTRACT(${base},CONCAT('$[',${alias}.__n,']'))`,
      length: path ? `JSON_LENGTH(${expr},${path})` : `JSON_LENGTH(${expr})`,
    });
    counter.value++;
  }
  if (occurrences.length === 0) return sql;

  // Replace table factors last-to-first so earlier positions stay valid.
  let out = sql;
  for (let i = occurrences.length - 1; i >= 0; i--) {
    const occurrence = occurrences[i];
    const suffix = `_${counter.value - occurrences.length + i}`;
    const factor = `${numbersTableSql(suffix)} ${occurrence.alias}`;
    if (occurrence.context === "join") {
      out =
        out.slice(0, occurrence.call.start) +
        `${factor} ON ${occurrence.alias}.__n < ${occurrence.length}` +
        out.slice(occurrence.aliasEnd);
    } else {
      const replaced = out.slice(0, occurrence.call.start) + factor + out.slice(occurrence.aliasEnd);
      const scanFrom = occurrence.call.start + factor.length;
      out = injectLengthFilter(replaced, scanFrom, `${occurrence.alias}.__n < ${occurrence.length}`);
    }
  }

  // Rewrite element references within this segment.
  for (const occurrence of occurrences) {
    const { alias, element } = occurrence;
    if (alias.startsWith("__tidb_each_")) {
      // No mapper alias: SQLite exposes the element as bare `value`.
      out = out.replace(/(?<![\w.])value\b/g, element);
      continue;
    }
    const typePattern = new RegExp(
      `\\b${alias}\\.type\\s*=\\s*'(object|array|string|integer|real|true|false|null)'`,
      "gi",
    );
    out = out.replace(typePattern, (_match, type: string) => {
      const mysqlType = { object: "OBJECT", array: "ARRAY", string: "STRING", integer: "INTEGER", real: "DOUBLE", true: "BOOLEAN", false: "BOOLEAN", null: "NULL" }[type.toLowerCase()];
      return `JSON_TYPE(${element})='${mysqlType}'`;
    });
    out = out.replace(new RegExp(`\\b${alias}\\.value\\b`, "g"), element);
    out = out.replace(new RegExp(`\\b${alias}\\.key\\b`, "g"), `${alias}.__n`);
    if (new RegExp(`\\b${alias}\\.(type|atom|id|parent|fullkey|path)\\b`).test(out)) {
      throw new Error(`Unsupported json_each column ${alias}.<column> for TiDB translation`);
    }
  }
  return out;
}

/** Insert `condition` into the WHERE clause of the SELECT starting before `from`. */
function injectLengthFilter(sql: string, from: number, condition: string): string {
  let depth = 0;
  let inString = false;
  for (let i = from; i < sql.length; i++) {
    const ch = sql[i];
    if (inString) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i++;
        else inString = false;
      }
      continue;
    }
    if (ch === "'") { inString = true; continue; }
    if (ch === "(") { depth++; continue; }
    if (ch === ")") {
      if (depth === 0) return `${sql.slice(0, i)} WHERE ${condition} ${sql.slice(i)}`;
      depth--;
      continue;
    }
    if (depth !== 0) continue;
    const keyword = /^(WHERE|GROUP|ORDER|LIMIT|HAVING|WINDOW)\b/i.exec(sql.slice(i));
    if (keyword && (i === 0 || !isWordChar(sql[i - 1]))) {
      if (keyword[1].toUpperCase() === "WHERE") {
        const after = i + keyword[0].length;
        return `${sql.slice(0, after)} ${condition} AND${sql.slice(after)}`;
      }
      return `${sql.slice(0, i)}WHERE ${condition} ${sql.slice(i)}`;
    }
  }
  return `${sql} WHERE ${condition}`;
}

function rewriteJsonEach(sql: string): string {
  // Split on UNION boundaries (outside strings) so reused aliases in
  // separate branches resolve against their own array expression.
  const segments: string[] = [];
  const separators: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inString) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i++;
        else inString = false;
      }
      continue;
    }
    if (ch === "'") { inString = true; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    void depth;
    const union = /^UNION(?:\s+ALL)?\b/i.exec(sql.slice(i));
    if (union && (i === 0 || !isWordChar(sql[i - 1]))) {
      segments.push(sql.slice(start, i));
      separators.push(union[0]);
      i += union[0].length - 1;
      start = i + 1;
    }
  }
  segments.push(sql.slice(start));
  const counter = { value: 0 };
  return segments
    .map((segment, index) => rewriteJsonEachSegment(segment, counter) + (separators[index] ?? ""))
    .join("");
}

function rewriteJsonFunctions(sql: string): string {
  sql = rewriteJsonEach(sql);
  // json_quote(json_extract(E,P)) must yield the JSON text of the value,
  // not a quoted string, so handle the composition before either part.
  for (;;) {
    const call = findFunctionCall(sql, ["json_quote"]);
    if (!call) break;
    const inner = call.args[0] ?? "";
    const extractCall = findFunctionCall(inner, ["json_extract"]);
    if (extractCall && extractCall.start === 0 && extractCall.close === inner.length - 1) {
      const [expr, path] = extractCall.args;
      sql = replaceCall(sql, call, `CAST(JSON_EXTRACT(${rewriteJsonFunctions(expr)},${path}) AS CHAR)`);
    } else {
      sql = replaceCall(sql, call, `CAST(JSON_QUOTE(${rewriteJsonFunctions(inner)}) AS CHAR)`);
    }
  }
  for (;;) {
    const call = findFunctionCall(sql, ["json_extract"]);
    if (!call) break;
    const [expr, path] = call.args;
    sql = replaceCall(sql, call, jsonExtractSql(rewriteJsonFunctions(expr), path));
  }
  for (;;) {
    const call = findFunctionCall(sql, ["json_type"]);
    if (!call) break;
    const [expr, path] = call.args;
    const extract = `JSON_EXTRACT(${rewriteJsonFunctions(expr)},${path})`;
    sql = replaceCall(sql, call,
      `(CASE WHEN JSON_VALID(${rewriteJsonFunctions(expr)}) THEN CASE JSON_TYPE(${extract}) ` +
      `WHEN 'STRING' THEN 'text' WHEN 'UNSIGNED INTEGER' THEN 'integer' ` +
      `WHEN 'DOUBLE' THEN 'real' WHEN 'DECIMAL' THEN 'real' ` +
      `WHEN 'BOOLEAN' THEN IF(${extract}=CAST('true' AS JSON),'true','false') ` +
      `ELSE LOWER(JSON_TYPE(${extract})) END END)`);
  }
  for (;;) {
    const call = findFunctionCall(sql, ["json_object"]);
    if (!call) break;
    const args = call.args.map((a) => rewriteJsonFunctions(a)).join(",");
    sql = replaceCall(sql, call, `CAST(JSON_OBJECT(${args}) AS CHAR)`);
  }
  for (;;) {
    const call = findFunctionCall(sql, ["json_group_array"]);
    if (!call) break;
    sql = replaceCall(sql, call, `CAST(JSON_ARRAYAGG(${rewriteJsonFunctions(call.args[0] ?? "")}) AS CHAR)`);
  }
  for (;;) {
    const call = findFunctionCall(sql, ["json_set"]);
    if (!call) break;
    const [expr, path, value] = call.args;
    sql = replaceCall(sql, call,
      `CAST(JSON_SET(CAST(${rewriteJsonFunctions(expr)} AS JSON),${path},${rewriteJsonFunctions(value)}) AS CHAR)`);
  }
  // Bare json(x): parse text as JSON (used inside json_object/json_group_array).
  for (;;) {
    const call = findFunctionCall(sql, ["json"]);
    if (!call) break;
    sql = replaceCall(sql, call, `CAST(${rewriteJsonFunctions(call.args[0] ?? "")} AS JSON)`);
  }
  return sql;
}

function rewriteScalarFunctions(sql: string): string {
  for (;;) {
    const call = findFunctionCall(sql, ["instr"]);
    if (!call) break;
    const [haystack, needle] = call.args;
    sql = replaceCall(sql, call, `LOCATE(${needle},${haystack})`);
  }
  // SQLite length() counts characters; MySQL LENGTH counts bytes.
  sql = sql.replace(/\blength\s*\(/gi, "CHAR_LENGTH(");
  // SQLite scalar max(a,b)/min(a,b) -> GREATEST/LEAST; single-argument
  // max(col) is the aggregate and stays. Mapper SQL writes both lowercase.
  let cursor = 0;
  for (;;) {
    const call = findFunctionCall(sql, ["max", "min"], cursor);
    if (!call) break;
    if (call.args.length < 2) {
      cursor = call.close + 1;
      continue;
    }
    const replacement = `${call.name === "max" ? "GREATEST" : "LEAST"}(${call.args.join(",")})`;
    sql = replaceCall(sql, call, replacement);
    cursor = call.start + 1;
  }
  return sql;
}

function rewriteCast(sql: string): string {
  for (;;) {
    const call = findFunctionCall(sql, ["CAST"]);
    if (!call) return sql;
    const inner = sql.slice(call.open + 1, call.close);
    const asIndex = findTopLevelKeyword(inner, "AS");
    if (asIndex < 0) throw new Error(`Unsupported CAST for TiDB translation: ${inner}`);
    const expr = inner.slice(0, asIndex).trim();
    const type = inner.slice(asIndex + 2).trim().toUpperCase();
    const mysqlType = { TEXT: "CHAR", INTEGER: "SIGNED", REAL: "DOUBLE" }[type] ?? type;
    sql = replaceCall(sql, call, `cast(${expr} AS ${mysqlType})`);
  }
}

/**
 * Top-level || is string concatenation in every agent query. Only simple
 * operand chains occur (string literal, column, coalesce(...) call), so the
 * rewrite matches exactly those shapes and leaves anything else untouched
 * for the corpus test to flag.
 */
function rewriteConcat(sql: string): string {
  const operand = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*\([^()]*\)|'(?:[^']|'')*'|[A-Za-z_][A-Za-z0-9_.]*)`;
  const chain = new RegExp(`${operand}(?:\\s*\\|\\|\\s*${operand})+`, "g");
  return sql.replace(chain, (match) =>
    `CONCAT(${splitTopLevel(match, "||").map((part) => part.trim()).join(",")})`,
  );
}

function rewriteMisc(sql: string): string {
  sql = sql.replace(/\bjson_valid\s*\(/g, "JSON_VALID(");
  // Table-existence probe used by recovery paths.
  sql = sql.replace(
    /FROM\s+sqlite_master\s+WHERE\s+type\s*=\s*'table'\s+AND\s+name\s+IN/gi,
    "FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN",
  );
  sql = sql.replace(/\bINDEXED\s+BY\s+([A-Za-z_][A-Za-z0-9_]*)/gi, "USE INDEX ($1)");
  sql = sql.replace(/\bNOT\s+INDEXED\b/gi, "");
  sql = sql.replace(/\bAS\s+MATERIALIZED\s*\(/gi, "AS (");
  // GLOB 'tool_*' -> LIKE with escaped literal parts.
  sql = sql.replace(/([A-Za-z_][A-Za-z0-9_.]*)\s+GLOB\s+'([^']*)'/gi, (_m, column: string, pattern: string) => {
    const like = pattern.replace(/[%_\\]/g, "\\$&").replace(/\*/g, "%").replace(/\?/g, "_");
    return `${column} LIKE '${like}' ESCAPE '\\\\'`;
  });
  // Null-safe equality: SQLite `col IS ?` accepts a bound value or NULL.
  // Placeholders arrive tokenized from translateSqliteToMysql.
  sql = sql.replace(/\bIS\s+(\?|__TIDB_PARAM_\d+__)/gi, "<=> $1");
  // SQLite LIKE is ASCII case-insensitive; the TiDB schema uses a binary
  // collation to preserve = semantics, so fold case explicitly for the
  // user-facing searches (title search, keyword LIKE with lowercase text).
  sql = sql.replace(/\btitle\s+LIKE\s+(\?|__TIDB_PARAM_\d+__)/gi, "LOWER(title) LIKE LOWER($1)");
  sql = sql.replace(/([A-Za-z_][A-Za-z0-9_.]*)\s+LIKE\s+'(%[a-z]+%)'/g, "LOWER($1) LIKE '$2'");
  // LIMIT -1 (SQLite "no limit") is invalid in MySQL.
  sql = sql.replace(/\bLIMIT\s+-1\b/gi, "LIMIT 18446744073709551615");
  return sql;
}

/** Apply every expression-level dialect rewrite. */
export function translateExpression(sql: string): string {
  let out = rewriteMisc(sql);
  out = rewriteStrftime(out);
  out = rewriteJsonFunctions(out);
  out = rewriteCast(out);
  out = rewriteScalarFunctions(out);
  out = rewriteConcat(out);
  return out;
}

// ---------------------------------------------------------------------------
// Structural rewrites: ON CONFLICT, same-table IN-subqueries, INSERT defaults.
// ---------------------------------------------------------------------------

function rewriteOnConflict(sql: string, table: string, insertColumns: string[] | null, returning: boolean): { sql: string; upsert: boolean } {
  const index = findTopLevelKeyword(sql, "ON CONFLICT");
  if (index < 0) return { sql, upsert: false };
  const head = sql.slice(0, index).trimEnd();
  let tail = sql.slice(index + "ON CONFLICT".length).trimStart();
  // Optional conflict target (col, col): MySQL cannot name the target key;
  // ON DUPLICATE KEY UPDATE fires for any unique key. In the agent schema
  // the named target is the only key that can conflict on these inserts,
  // except agent_turn where claim_id is also unique (a fresh UUID per claim,
  // so it cannot collide in practice). Documented in TIDB.md.
  if (tail.startsWith("(")) {
    const close = matchingParen(tail, 0);
    tail = tail.slice(close + 1).trimStart();
  }
  if (/^DO\s+NOTHING\b/i.test(tail)) {
    const column = insertColumns?.[0];
    if (!column) throw new Error("ON CONFLICT DO NOTHING without an insert column list is not supported");
    // No-op assignment: duplicate -> rowsAffected 0, insert -> 1, and other
    // constraint violations still error (unlike INSERT IGNORE).
    return { sql: `${head} ON DUPLICATE KEY UPDATE ${column}=${column}`, upsert: false };
  }
  const doUpdate = /^DO\s+UPDATE\s+SET\b/i.exec(tail);
  if (!doUpdate) throw new Error(`Unsupported ON CONFLICT form for TiDB translation: ${tail.slice(0, 80)}`);
  tail = tail.slice(doUpdate[0].length).trimStart();
  const whereIndex = findTopLevelKeyword(tail, "WHERE");
  const assignmentsSql = (whereIndex < 0 ? tail : tail.slice(0, whereIndex)).trim();
  const condition = whereIndex < 0 ? null : tail.slice(whereIndex + "WHERE".length).trim();
  const unqualify = (expr: string) =>
    expr
      .replace(/\bexcluded\.([A-Za-z_][A-Za-z0-9_]*)/gi, "VALUES($1)")
      .replace(new RegExp(`\\b${table}\\.([A-Za-z_][A-Za-z0-9_]*)`, "gi"), "$1");
  const assignments = splitTopLevel(assignmentsSql, ",").map((assignment) => {
    const eq = assignment.indexOf("=");
    const column = assignment.slice(0, eq).trim();
    const expr = unqualify(assignment.slice(eq + 1).trim());
    // Conditional upsert (SQLite ... DO UPDATE SET ... WHERE cond): when the
    // condition is false every column keeps its old value, which MySQL
    // reports as rowsAffected 0, matching SQLite's no-change outcome.
    return condition
      ? `${column}=IF(${unqualify(condition)},${expr},${column})`
      : `${column}=${expr}`;
  });
  if (returning && AGENT_TABLE_PRIMARY_KEYS[table]?.[0] === "id") {
    // Capture the surviving row id so the adapter can SELECT the RETURNING
    // columns for both the insert and the update path.
    assignments.push("id=LAST_INSERT_ID(id)");
  }
  return { sql: `${head} ON DUPLICATE KEY UPDATE ${assignments.join(",")}`, upsert: true };
}

/**
 * MySQL rejects UPDATE/DELETE whose WHERE contains a subquery on the same
 * table. Rewrite `... WHERE A AND pk IN (SELECT pk FROM t ...)` into a join
 * against the derived table, which MySQL/TiDB accept.
 */
function rewriteSameTableSubquery(
  sql: string,
  kind: StatementKind,
  table: string,
): { sql: string; paramOrder: number[] | null } {
  if (kind !== "update" && kind !== "delete") return { sql, paramOrder: null };
  const whereIndex = findTopLevelKeyword(sql, "WHERE");
  if (whereIndex < 0) return { sql, paramOrder: null };
  const head = sql.slice(0, whereIndex).trimEnd();
  const where = sql.slice(whereIndex + "WHERE".length).trim();
  const conditions = splitTopLevel(where, " AND ");
  const pk = AGENT_TABLE_PRIMARY_KEYS[table]?.[0] ?? "id";
  const pattern = new RegExp(`^${pk}\\s+IN\\s*\\(\\s*SELECT\\s+${pk}\\s+FROM\\s+${table}\\b`, "i");
  const at = conditions.findIndex((condition) => pattern.test(condition.trim()));
  if (at < 0) return { sql, paramOrder: null };
  const condition = conditions[at].trim();
  const open = condition.indexOf("(");
  const close = matchingParen(condition, open);
  if (close !== condition.length - 1) return { sql, paramOrder: null };
  const derived = condition.slice(open + 1, close).trim();
  const rest = conditions.filter((_c, i) => i !== at).map((c) => c.trim());
  const join = `JOIN (${derived}) __tidb_s ON __tidb_s.${pk}=${table}.${pk}`;
  const tail = rest.length ? ` WHERE ${rest.join(" AND ")}` : "";
  // Placeholder order changes: the derived table moves before SET/WHERE.
  // Original order is head, then conditions in order; execution order is
  // derived, head (SET), remaining conditions.
  const headParams = countPlaceholders(head);
  const conditionParams = conditions.map((c) => countPlaceholders(c));
  const derivedStart = headParams + conditionParams.slice(0, at).reduce((a, b) => a + b, 0);
  const derivedOrder = Array.from({ length: conditionParams[at] }, (_v, i) => derivedStart + i);
  const headOrder = Array.from({ length: headParams }, (_v, i) => i);
  const restOrder: number[] = [];
  let offset = headParams;
  conditions.forEach((conditionText, i) => {
    if (i !== at) {
      for (let j = 0; j < conditionParams[i]; j++) restOrder.push(offset + j);
    }
    offset += conditionParams[i];
    void conditionText;
  });
  const paramOrder = [...derivedOrder, ...headOrder, ...restOrder];
  if (kind === "delete") {
    // DELETE FROM t -> DELETE t FROM t JOIN ...
    const deleteHead = head.replace(new RegExp(`^DELETE\\s+FROM\\s+${table}\\b`, "i"), `DELETE ${table} FROM ${table}`);
    return { sql: `${deleteHead} ${join}${tail}`, paramOrder };
  }
  // UPDATE t SET ... -> UPDATE t JOIN ... SET ...
  const setIndex = findTopLevelKeyword(head, "SET");
  if (setIndex < 0) return { sql, paramOrder: null };
  return {
    sql: `${head.slice(0, setIndex).trimEnd()} ${join} ${head.slice(setIndex).trim()}${tail}`,
    paramOrder,
  };
}

function injectInsertDefaults(sql: string, table: string, insertColumns: string[] | null): string {
  const defaults = INSERT_DEFAULTS[table];
  if (!defaults || !insertColumns) return sql;
  const missing = Object.entries(defaults).filter(([column]) => !insertColumns.includes(column));
  if (missing.length === 0) return sql;
  const columnsAt = sql.indexOf("(");
  const columnsClose = matchingParen(sql, columnsAt);
  const withColumns =
    sql.slice(0, columnsClose) + "," + missing.map(([column]) => column).join(",") + sql.slice(columnsClose);
  const bodyStart = columnsClose + 1 + missing.map(([c]) => c).join(",").length + 1;
  const body = withColumns.slice(bodyStart);
  const valuesIndex = findTopLevelKeyword(body, "VALUES");
  if (valuesIndex >= 0) {
    // Append the default expressions to every VALUES row tuple.
    let out = withColumns.slice(0, withColumns.length - body.length) + body.slice(0, valuesIndex + "VALUES".length);
    let rest = body.slice(valuesIndex + "VALUES".length);
    for (;;) {
      const open = rest.indexOf("(");
      if (open < 0) { out += rest; break; }
      const close = matchingParen(rest, open);
      out += rest.slice(0, close) + "," + missing.map(([, expr]) => expr).join(",") + ")";
      rest = rest.slice(close + 1);
      if (!/^\s*,/.test(rest)) { out += rest; break; }
    }
    return out;
  }
  const selectIndex = findTopLevelKeyword(body, "SELECT");
  if (selectIndex >= 0) {
    // Append to the select list: it ends at top-level FROM / WHERE / ON.
    const afterSelect = body.slice(selectIndex + "SELECT".length);
    const ends = ["FROM", "WHERE", "ON DUPLICATE KEY UPDATE"]
      .map((keyword) => findTopLevelKeyword(afterSelect, keyword))
      .filter((i) => i >= 0);
    const end = ends.length ? Math.min(...ends) : afterSelect.length;
    const selectList = afterSelect.slice(0, end).trimEnd();
    return (
      withColumns.slice(0, withColumns.length - body.length) +
      body.slice(0, selectIndex + "SELECT".length) +
      selectList + "," + missing.map(([, expr]) => expr).join(",") + " " +
      afterSelect.slice(end)
    );
  }
  return withColumns;
}

// ---------------------------------------------------------------------------
// Statement analysis + top-level translation.
// ---------------------------------------------------------------------------

function analyze(sql: string): { kind: StatementKind; table: string | null; cte: boolean } {
  const trimmed = sql.trimStart();
  const cte = /^WITH\b/i.test(trimmed);
  const insert = /\bINSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(trimmed);
  if (insert && (!cte || findTopLevelKeyword(trimmed, "INSERT") >= 0)) {
    // Only treat as insert when INSERT is the main verb (not inside a CTE).
    const verbAt = cte ? findTopLevelKeyword(trimmed, "INSERT") : 0;
    if (verbAt >= 0 && trimmed.slice(verbAt).toUpperCase().startsWith("INSERT")) {
      return { kind: "insert", table: insert[1], cte };
    }
  }
  const updateAt = cte ? findTopLevelKeyword(trimmed, "UPDATE") : (/^UPDATE\b/i.test(trimmed) ? 0 : -1);
  if (updateAt >= 0) {
    const match = /^UPDATE\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(trimmed.slice(updateAt));
    if (match) return { kind: "update", table: match[1], cte };
  }
  const deleteAt = cte ? findTopLevelKeyword(trimmed, "DELETE") : (/^DELETE\b/i.test(trimmed) ? 0 : -1);
  if (deleteAt >= 0) {
    const match = /^DELETE\s+FROM\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(trimmed.slice(deleteAt));
    if (match) return { kind: "delete", table: match[1], cte };
  }
  if (/^(SELECT|WITH)\b/i.test(trimmed)) return { kind: "select", table: null, cte };
  return { kind: "other", table: null, cte };
}

function insertColumnsOf(sql: string, table: string): string[] | null {
  const match = new RegExp(`INSERT\\s+INTO\\s+${table}\\s*\\(`, "i").exec(sql);
  if (!match) return null;
  const open = match.index + match[0].length - 1;
  const close = matchingParen(sql, open);
  return splitTopLevel(sql.slice(open + 1, close), ",").map((c) => c.trim().toLowerCase());
}

export function translateSqliteToMysql(input: string): TranslatedStatement {
  let sql = input.trim().replace(/;\s*$/, "");
  // RETURNING is always the final top-level clause in agent SQL.
  let returning: string | null = null;
  const returningAt = findTopLevelKeyword(sql, "RETURNING");
  if (returningAt >= 0) {
    returning = sql.slice(returningAt + "RETURNING".length).trim();
    sql = sql.slice(0, returningAt).trimEnd();
  }
  const { kind, table, cte } = analyze(sql);

  if ((kind === "update" || kind === "delete") && findFunctionCall(sql, ["json_each"])) {
    // Adapter pre-selection binds the original WHERE parameters; json_each
    // expansion duplicates placeholders, so update/delete would need a
    // separate where-param mapping. No mapper does this today.
    throw new Error("json_each in UPDATE/DELETE is not supported by the TiDB translator");
  }

  // Original WHERE / SET for adapter pre-selection (before restructuring).
  let whereClause: string | null = null;
  let setParamCount = 0;
  let setsStatus = false;
  if ((kind === "update" || kind === "delete") && !cte) {
    const whereAt = findTopLevelKeyword(sql, "WHERE");
    if (whereAt >= 0) whereClause = translateExpression(sql.slice(whereAt + "WHERE".length).trim());
    if (kind === "update") {
      const setAt = findTopLevelKeyword(sql, "SET");
      const setClause = sql.slice(setAt + "SET".length, whereAt >= 0 ? whereAt : sql.length);
      setParamCount = countPlaceholders(setClause);
      setsStatus = splitTopLevel(setClause, ",").some((a) => /^\s*status\s*=/i.test(a));
    }
  }

  // Tokenize placeholders so rewrites may duplicate expressions containing
  // them (json_each expansion); detokenizing yields the exact paramOrder.
  sql = tokenizePlaceholders(sql);
  let upsert = false;
  if (kind === "insert" && table) {
    const columns = insertColumnsOf(sql, table);
    const conflict = rewriteOnConflict(sql, table, columns, returning !== null);
    sql = conflict.sql;
    upsert = conflict.upsert;
    sql = injectInsertDefaults(sql, table, columns);
  }
  if ((kind === "update" || kind === "delete") && table && !cte && returning === null) {
    // With RETURNING the adapter rewrites the update to primary keys it
    // locked during pre-selection, which also avoids the same-table rule.
    const rewritten = rewriteSameTableSubquery(sql, kind, table);
    sql = rewritten.sql;
  }
  sql = translateExpression(sql);
  const detokenized = detokenizePlaceholders(sql);
  return {
    sql: detokenized.sql,
    kind,
    table,
    returning,
    upsert,
    cte,
    whereClause,
    setParamCount,
    setsStatus,
    paramOrder: detokenized.paramOrder,
  };
}
