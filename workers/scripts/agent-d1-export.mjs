import { DatabaseSync, constants as sqlite } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {renderAgentImport} from './agent-d1-import.mjs';
import { emptyReplica, rehearse } from './agent-cutover.mjs';

// For known Wrangler exports in a trusted maintenance process only. No file paths, network
// access or restore commands. This is not a sandbox for executing arbitrary user SQL.
function allowExport(action, table, arg, database, origin) {
  if (origin) return sqlite.SQLITE_DENY;
  if (action===sqlite.SQLITE_PRAGMA && table==='defer_foreign_keys' && arg==='TRUE') return sqlite.SQLITE_OK;
  // D1 exports embedded newlines as replace(...,'\n',char(10)), not raw LF.
  // 0032 uses these two deterministic JSON functions in partial/expression indexes.
  if (action===sqlite.SQLITE_FUNCTION && ['replace','char','json_valid','json_extract'].includes(arg)) return sqlite.SQLITE_OK;
  if (database!=='main') return sqlite.SQLITE_DENY;
  if ([sqlite.SQLITE_CREATE_TABLE,sqlite.SQLITE_CREATE_INDEX,sqlite.SQLITE_CREATE_TRIGGER,
       sqlite.SQLITE_INSERT,sqlite.SQLITE_READ,sqlite.SQLITE_REINDEX].includes(action)) return sqlite.SQLITE_OK;
  if (action===sqlite.SQLITE_DELETE && table==='sqlite_sequence') return sqlite.SQLITE_OK;
  if (action===sqlite.SQLITE_UPDATE && table==='sqlite_master') return sqlite.SQLITE_OK;
  return sqlite.SQLITE_DENY;
}

// Independent frozen D1 inventory. Do not run as a health check: COUNT can charge reads.
// Use a single projection, not a UNION over every table (D1 limits compound queries).
const counters=`(SELECT json_group_array(json_array(name,CAST(seq AS TEXT))) FROM
  (SELECT name,seq FROM sqlite_sequence ORDER BY name)) AS counters`;
export function agentInventorySql() {
  const db=emptyReplica();
  try {
    const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
    return 'SELECT '+[...names.map(({name})=>`(SELECT count(*) FROM "${name}") AS "${name}"`),counters].join(', ');
  } finally { db.close(); }
}

export function requireInventory(proof,inventory) {
  if (!inventory || !proof?.counts || !proof.counts.agent_conversation || typeof proof.counters!=='string' ||
      !Object.hasOwn(inventory,'counters') || proof.counters!==inventory.counters ||
      Object.keys(proof.counts).length+1!==Object.keys(inventory).length ||
      !Object.entries(proof.counts).every(([name,n])=>Object.hasOwn(inventory,name) && Number.isSafeInteger(n) && n===inventory[name]))
    throw Error('Frozen D1 inventory missing or different');
}

// Require a complete export, not --no-schema, --no-data, or a table selection. Compare
// its byte hash to the archived copy separately: D1 may serialize equivalent SQL differently.
function readVerifiedArchive(bytes,visit) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw Error('Expected D1 export bytes');
  const db=new DatabaseSync(':memory:',{allowExtension:false,enableForeignKeyConstraints:true});
  try {
    try {
      const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      if (!text.startsWith('PRAGMA defer_foreign_keys=TRUE;') || text.includes('\0') || !text.trimEnd().endsWith(';'))
        throw Error('Invalid format');
      db.exec('PRAGMA trusted_schema=OFF; BEGIN');
      db.setAuthorizer(allowExport);
      db.exec(text);
      db.setAuthorizer(null);
      db.exec('COMMIT');
    } catch {
      // SQLite errors can contain private row values or SQL. Do not include them in a report.
      throw Error('D1 export format, constraints or statements rejected');
    }
    const {destination,baseline}=rehearse(db);
    destination.close();
    const proof={...baseline, counters:db.prepare('SELECT '+counters).get().counters, archiveHash:createHash('sha256').update(bytes).digest('hex')};
    return visit(db,proof);
  } finally { db.close(); }
}

export function verifyAgentExport(bytes) {
  return readVerifiedArchive(bytes,(_,proof)=>proof);
}

export function prepareAgentImport(bytes,expectedArchiveHash) {
  if (!(bytes instanceof Uint8Array) || createHash('sha256').update(bytes).digest('hex')!==expectedArchiveHash)
    throw Error('Source archive changed');
  return readVerifiedArchive(bytes,renderAgentImport);
}

export function verifyAgentRestore(sourceBytes,restoredBytes,expectedArchiveHash) {
  if (!(sourceBytes instanceof Uint8Array) || createHash('sha256').update(sourceBytes).digest('hex')!==expectedArchiveHash)
    throw Error('Source archive changed');
  const source=verifyAgentExport(sourceBytes);
  const restored=verifyAgentExport(restoredBytes);
  if (source.digest!==restored.digest) throw Error('Restored D1 content mismatch');
  return source;
}
