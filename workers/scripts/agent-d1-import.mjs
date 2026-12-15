// Build from typed rows and trusted migrations, never split an exported SQL string on semicolons.
// Input and output contain private data. Do not log either or send them to a running database.
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {emptyReplica,manifest} from './agent-cutover.mjs';

const limit=80*1024,chunk=32*1024;
const ident=s=>'"'+s.replaceAll('"','""')+'"';
const hex=bytes=>`X'${bytes.toString('hex')}'`;
const scratch='"__agent_import_buffer"';
function literal(value) {
  if (value===null) return 'NULL';
  if (typeof value==='bigint') return String(value);
  if (typeof value==='number' && Number.isFinite(value)) return `CAST(${value} AS REAL)`;
  if (value instanceof Uint8Array) return hex(Buffer.from(value));
  if (typeof value!=='string') throw Error('Unsupported cell');
  // No physical line breaks in generated DML. Keep quotes, CRLF and non-BMP text byte-exact.
  return /[\0\r\n]/.test(value)?`CAST(${hex(Buffer.from(value))} AS TEXT)`:`'${value.replaceAll("'","''")}'`;
}

// Internal: only called after archive authorization, schema comparison and a complete replay.
export function renderAgentImport(source,proof) {
  const schema=emptyReplica();
  const test=new DatabaseSync(':memory:',{allowExtension:false,enableForeignKeyConstraints:true});
  try {
    const objects=schema.prepare(`SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY rowid`).all();
    const tables=objects.filter(o=>o.type==='table').map(o=>o.name);
    const parts=[];
    let largestStatement=0,splitRows=0,bufferWrites=0;
    function emit(sql) {
      const part=sql+';\n';
      largestStatement=Math.max(largestStatement,Buffer.byteLength(part));
      if (largestStatement>limit) throw Error('Oversized D1 statement');
      parts.push(part);
    }
    emit('PRAGMA defer_foreign_keys=TRUE');
    for(const o of objects) if(o.type==='table') emit(o.sql.replaceAll('\r\n','\n'));
    for (const name of [...tables,'sqlite_sequence']) {
      const table=ident(name);
      if (name==='sqlite_sequence') emit('DELETE FROM sqlite_sequence');
      const columns=schema.prepare(`PRAGMA table_info(${table})`).all();
      const keys=name==='sqlite_sequence'?['name']:columns.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name);
      const fields=columns.map(c=>ident(c.name)).join(',');
      const query=source.prepare(`SELECT ${fields} FROM ${table} ORDER BY ${keys.map(ident).join(',')}`);
      query.setReadBigInts(true);
      for (const row of query.iterate()) {
        const values=columns.map(c=>row[c.name]);
        const encoded=values.map(literal);
        const insert=()=>`INSERT INTO ${table}(${fields}) VALUES(${encoded.join(',')})`;
        if (Buffer.byteLength(insert())+2<=limit) {emit(insert());continue;}
        // Assemble large cells as binary, including when a UTF-8 sequence straddles two parts.
        // The business table sees one complete INSERT. Its constraints are never disabled.
        if (!splitRows++) emit(`CREATE TABLE ${scratch}(slot INTEGER PRIMARY KEY,payload BLOB NOT NULL)`);
        const large=encoded.map((s,i)=>({i,length:Buffer.byteLength(s)})).sort((a,b)=>b.length-a.length);
        let slots=0;
        for (const {i} of large) {
          if (Buffer.byteLength(insert())+2<=limit) break;
          const value=values[i];
          if (typeof value!=='string' && !(value instanceof Uint8Array)) continue;
          const bytes=Buffer.from(value);
          if (bytes.length<256) continue;
          const slot=++slots;
          emit(`INSERT INTO ${scratch} VALUES(${slot},${hex(bytes.subarray(0,chunk))})`);
          bufferWrites++;
          for (let pos=chunk;pos<bytes.length;pos+=chunk) {
            emit(`UPDATE ${scratch} SET payload=CAST(payload||${hex(bytes.subarray(pos,pos+chunk))} AS BLOB) WHERE slot=${slot}`);
            bufferWrites++;
          }
          const restored=`(SELECT payload FROM ${scratch} WHERE slot=${slot})`;
          encoded[i]=typeof value==='string'?`CAST(${restored} AS TEXT)`:restored;
        }
        emit(insert());
        emit(`DELETE FROM ${scratch}`);
        bufferWrites+=slots;
      }
    }
    if (splitRows) emit(`DROP TABLE ${scratch}`);
    // Secondary indexes and audit/retirement triggers must not run while historical rows load.
    for(const type of ['index','trigger']) for(const o of objects) if(o.type===type) emit(o.sql.replaceAll('\r\n','\n'));
    const sql=parts.join('');
    test.exec('BEGIN;'+sql+'COMMIT;');
    if (manifest(test).digest!==proof.digest) throw Error('Replay mismatch');
    const bytes=Buffer.from(sql);
    const summary=Object.freeze({archiveHash:proof.archiveHash,digest:proof.digest,
      importHash:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,largestStatement,splitRows,bufferWrites});
    // Never include raw SQL in serialized receipts or ordinary object inspection.
    return Object.freeze({summary,bytes:()=>Buffer.from(bytes)});
  } catch { throw Error('Bounded Agent import could not be verified'); }
  finally {test.close();schema.close();}
}
