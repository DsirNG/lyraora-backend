import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const dir = new URL('../services/agent/migrations/',import.meta.url);
const files = readdirSync(dir).filter(f=>/^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0,4))<=31).sort();
if (files.length!==31 || files.some((name,i)=>Number(name.slice(0,4))!==i+1)) throw Error('Review migration baseline');
const quote = name => `"${name.replaceAll('"','""')}"`;

// Exact counts for frozen copies, never for health probes. Unknown tool results need reconciliation.
const gates = {
  open_runs: "agent_conversation WHERE status NOT IN ('ready','failed')",
  pending_turns: 'agent_turn WHERE dispatch_json IS NOT NULL OR batch_json IS NOT NULL',
  pending_approvals: "agent_approval WHERE status='PENDING'",
  unsettled_tools: "agent_tool_invocation WHERE status NOT IN ('SUCCEEDED','FAILED','CANCELLED')",
  pending_charges: 'agent_model_charge WHERE delivered_at IS NULL',
  open_oauth: "agent_plugin_oauth_state WHERE used=0 AND (julianday(expires_at) IS NULL OR julianday(expires_at)>julianday('now'))",
};
export const drainSql='SELECT '+Object.entries(gates).map(([k,v])=>`(SELECT count(*) FROM ${v}) AS ${k}`).join(', ');
export function requireDrained(counts) {
  for (const k of Object.keys(gates)) if (counts?.[k]!==0) throw Error(`Unresolved or unavailable: ${k}`);
}

// Local rehearsal only. No disk output, live database or user-supplied SQL.
export function emptyReplica() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
  for (const file of files) {
    db.exec(readFileSync(new URL(file,dir),'utf8'));
    db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').run(file);
  }
  return db;
}
function schema(db) {
  const objects=db.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name`).all();
  // Wrangler creates the history table with quoted names and tab stops. Normalize DDL only,
  // never stored data, comments, defaults or arbitrary SQL whitespace in application tables.
  for (const item of objects) {
    item.sql=item.sql.replaceAll('\r\n','\n');
    if (item.name==='d1_migrations') item.sql=item.sql.replace('"d1_migrations"','d1_migrations')
      .replace(/\s+/g,' ').replace('( ','(').replace(' )',')');
  }
  return objects;
}
function rows(db,table) {
  const keys=table==='sqlite_sequence' ? ['name'] : db.prepare(`PRAGMA table_info(${quote(table)})`).all()
    .filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name);
  if (!keys.length) throw Error('Missing stable row order');
  const query=db.prepare(`SELECT * FROM ${quote(table)} ORDER BY ${keys.map(quote).join(',')}`);
  query.setReadBigInts(true);
  return query.iterate();
}
const tables=objects=>[...objects.filter(o=>o.type==='table').map(o=>o.name),'sqlite_sequence'];
function cell(value) {
  if (typeof value==='bigint') return ['integer',String(value)];
  if (value instanceof Uint8Array) return ['blob',Buffer.from(value).toString('base64')];
  if (typeof value==='number') return ['real',Object.is(value,-0)?'-0':String(value)];
  return value;
}
export function manifest(db) {
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check!=='ok' || db.prepare('PRAGMA foreign_key_check').get())
    throw Error('Database integrity check failed');
  const history=db.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
  if (history.length!==files.length || files.some((name,i)=>history[i].name!==name)) throw Error('Migration history mismatch');
  requireDrained(db.prepare(drainSql).get());
  const objects=schema(db);
  const hash=createHash('sha256').update(JSON.stringify(objects));
  const counts={};
  for (const table of tables(objects)) {
    hash.update(JSON.stringify(table)+'\n');
    counts[table]=0;
    for (const row of rows(db,table)) {
      hash.update(JSON.stringify(Object.values(row).map(cell))+'\n');
      counts[table]++;
    }
  }
  if (!counts.agent_conversation) throw Error('Empty source cannot demonstrate production parity');
  return {counts,digest:hash.digest('hex')};
}

// Rebuild triggers from trusted migrations AFTER replaying audit rows. Restore high water marks last.
export function rehearse(source) {
  const destination=emptyReplica();
  try {
    const objects=schema(destination);
    if (JSON.stringify(schema(source))!==JSON.stringify(objects)) throw Error('Schema drift');
    const baseline=manifest(source);
    destination.exec('BEGIN; PRAGMA defer_foreign_keys=ON');
    const triggers=objects.filter(o=>o.type==='trigger');
    for (const trigger of triggers) destination.exec(`DROP TRIGGER ${quote(trigger.name)}`);
    for (const table of tables(objects)) {
      destination.exec(`DELETE FROM ${quote(table)}`);
      let insert;
      for (const record of rows(source,table)) {
        const row=Object.values(record);
        insert ??= destination.prepare(`INSERT INTO ${quote(table)} VALUES (${row.map(()=>'?').join(',')})`);
        insert.run(...row);
      }
    }
    for (const trigger of triggers) destination.exec(trigger.sql);
    destination.exec('COMMIT');
    if (manifest(destination).digest!==baseline.digest || manifest(source).digest!==baseline.digest)
      throw Error('Snapshot parity failed');
    return {destination,baseline};
  } catch (error) {
    destination.close();
    throw error;
  }
}

// Necessary conditions only: matching bytes alone cannot rule out external effects or reverted writes.
export function checkPreWriteRollback(source,target,baseline,evidence) {
  if (source===target || evidence?.bothFrozen!==true || evidence?.queueDrained!==true ||
      evidence?.newWriterEverEnabled!==false || evidence?.sideEffects!==0 || evidence?.tasksVerified!==true ||
      !baseline?.digest || manifest(source).digest!==baseline.digest || manifest(target).digest!==baseline.digest)
    throw Error('Freeze and reconcile before rollback');
}
