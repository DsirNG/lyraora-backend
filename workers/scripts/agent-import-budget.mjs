import { baselineVersion } from './agent-migration-baseline.mjs';
// Read-only sizing for the reviewed 0001–0033 D1 restore. Never reads configuration values,
// opens the network, starts an import or infers remaining quota from a list of active DBs.
import {createHash} from 'node:crypto';
import {emptyReplica} from './agent-cutover.mjs';
import {requireInventory} from './agent-d1-export.mjs';

const valid=n=>Number.isSafeInteger(n) && n>=0;
function check(ok) { if (!ok) throw Error('Agent restore budget unavailable or insufficient'); }
function schemaCosts() {
  const db=emptyReplica();
  try {
    // Count unique and implicit indexes too. Budget all partial indexes as if every row qualified.
    return db.prepare(`SELECT t.name,count(i.name) AS indexes FROM sqlite_schema t
      LEFT JOIN pragma_index_list(t.name) i ON true WHERE t.type='table' GROUP BY t.name`).all();
  } finally { db.close(); }
}
const costs=schemaCosts();

export function restoreEstimate(counts,bufferWrites=0) {
  check(valid(bufferWrites));
  check(counts && Object.keys(counts).length===costs.length && counts.d1_migrations===baselineVersion && counts.agent_conversation>0);
  let rows=0,indexEntries=0;
  for (const {name,indexes} of costs) {
    check(Object.hasOwn(counts,name) && valid(counts[name]));
    rows+=counts[name]; indexEntries+=counts[name]*indexes;
  }
  // Local safety policy, not a billing formula. Leave slack for schema, indexes, sequences,
  // internal housekeeping and normal traffic. No automatic retries in the reserved budget.
  // A measured D1 --file replay costs more than table + index entries (e.g. sequence
  // updates on individual INSERTs). Reserve one additional write per row before padding.
  const writes=Math.ceil((rows*2+indexEntries+bufferWrites)*1.25)+1024;
  const reads=Math.ceil((rows*5+indexEntries*2+bufferWrites*2)*1.25)+4096;
  check([rows,indexEntries,writes,reads].every(valid));
  return {rows,indexEntries,writes,reads};
}

// The input must be the account-wide, UTC-day totals including temporary/deleted resources,
// not the rolling 24h per-database overview. A pass is NOT a cutover authorization.
export function checkRestoreBudget({proof,before,after,usage,prepared,importBytes},now=Date.now()) {
  requireInventory(proof,before);
  requireInventory(proof,after);
  const receipt=prepared?.summary;
  check(receipt && /^[0-9a-f]{64}$/.test(receipt.importHash) && receipt.archiveHash===proof.archiveHash &&
    receipt.digest===proof.digest && valid(receipt.bufferWrites) && valid(receipt.largestStatement) &&
    receipt.largestStatement>0 && receipt.largestStatement<=80*1024 && valid(receipt.size) && receipt.size>=receipt.largestStatement);
  check(importBytes instanceof Uint8Array && importBytes.length===receipt.size &&
    createHash('sha256').update(importBytes).digest('hex')===receipt.importHash);
  const estimate=restoreEstimate(proof.counts,receipt.bufferWrites);
  check(valid(now) && valid(usage?.asOf) && usage.asOf<=now && now-usage.asOf<=5*60000 &&
    usage.start===Math.floor(now/86400000)*86400000 && usage.asOf>=usage.start &&
    usage.scope==='destination-account' && valid(usage.rowsRead) && valid(usage.rowsWritten));
  const writesLeft=100000-usage.rowsWritten-estimate.writes;
  const readsLeft=5000000-usage.rowsRead-estimate.reads;
  check(writesLeft>=25000 && readsLeft>=1000000);
  return {estimate,writesLeft,readsLeft};
}
