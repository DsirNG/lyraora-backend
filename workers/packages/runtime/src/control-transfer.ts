import { clusterService, CONTROL_PLANE_SETTINGS_FIELDS, type ControlPlaneOwner, type RuntimeSettingsEnvironment } from '@dinqor/worker-runtime/settings';

const scopes = ['shared', 'gateway'] as const;
interface Audit {
  id: number;
  scope: ControlPlaneOwner;
  revision: number;
  updated_at: string;
  updated_by: number;
  changed_keys: string;
}
export type Transfer = {
  audit: Audit[];
  snapshots: {scope: ControlPlaneOwner; revision: number; values: Record<string,string>}[];
};

/** Used only for the short-lived transfer between service owners, never for browser responses. */
export async function readTransfer(env: RuntimeSettingsEnvironment): Promise<Transfer> {
  if (!env.DB) throw Error('Missing control store');
  const snapshots = await Promise.all(scopes.map(async scope => {
    const {revision, values} = await clusterService(env, scope).snapshot();
    return {scope, revision, values};
  }));
  const {results:audit} = await env.DB.prepare('SELECT id,scope,revision,updated_at,updated_by,changed_keys FROM admin_cluster_settings_audit ORDER BY id').all<Audit>();
  const transfer = {audit, snapshots};
  validate(transfer);
  return transfer;
}

function validate({audit, snapshots}: Transfer) {
  if (!Array.isArray(audit) || audit.length > 90 || !Array.isArray(snapshots) || snapshots.length !== 2) throw Error('Invalid transfer');
  const latest = {shared:0, gateway:0};
  for (const [index,row] of audit.entries()) {
    if (!scopes.includes(row.scope) || row.id !== index+1 || row.revision !== ++latest[row.scope]
      || !Number.isSafeInteger(row.updated_by) || typeof row.updated_at !== 'string'
      || typeof row.changed_keys !== 'string' || !Array.isArray(JSON.parse(row.changed_keys))) throw Error('Invalid audit chain');
  }
  for (const [i, item] of snapshots.entries()) {
    if (item.scope !== scopes[i] || item.revision !== latest[item.scope] || item.revision < 1
      || !item.values || typeof item.values !== 'object' || Array.isArray(item.values)
      || !Object.keys(item.values).length || new TextEncoder().encode(JSON.stringify(item.values)).length > 60000) throw Error('Invalid snapshot');
    for (const [key,value] of Object.entries(item.values)) {
      if (typeof value !== 'string' || !CONTROL_PLANE_SETTINGS_FIELDS[item.scope].some(field => field.key === key)) throw Error('Unknown setting');
    }
  }
}

/** Existing destinations are verification-only. D1 batch rolls back all inserts on any conflict. */
export async function seedTransfer(env: RuntimeSettingsEnvironment, input: Transfer) {
  validate(input);
  const db = env.DB;
  if (!db) throw Error('Missing control store');
  const existing = await db.prepare('SELECT (SELECT COUNT(*) FROM admin_cluster_settings)+(SELECT COUNT(*) FROM admin_cluster_settings_audit) AS n').first<{n:number}>();
  if (existing?.n === 0) {
    const statements = [];
    for (const row of input.audit) {
      const snapshot = input.snapshots.find(s => s.scope === row.scope)!;
      const params = [row.scope,row.revision,row.updated_at,row.updated_by,row.changed_keys] as const;
      // The current revision is audited by the insert trigger in its original position.
      if (snapshot.revision === row.revision) {
        const cipher = await clusterService(env,row.scope).seal(snapshot.values);
        statements.push(db.prepare('INSERT INTO admin_cluster_settings(scope,revision,updated_at,updated_by,changed_keys,encrypted_values) VALUES(?,?,?,?,?,?)').bind(...params,cipher));
      } else {
        statements.push(db.prepare('INSERT INTO admin_cluster_settings_audit(scope,revision,updated_at,updated_by,changed_keys,id) VALUES(?,?,?,?,?,?)').bind(...params,row.id));
      }
    }
    await db.batch(statements);
  }
  const stored = await readTransfer(env);
  if (JSON.stringify(stored) !== JSON.stringify(input)) throw Error('Transfer verification failed');
  return {verified:true, revisions:stored.snapshots.map(s=>s.revision), auditCount:stored.audit.length};
}
