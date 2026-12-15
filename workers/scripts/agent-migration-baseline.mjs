import { readdirSync } from 'node:fs';

// Explicit review boundary: a future migration must not silently change a restore.
export const baselineVersion = 33;
export const migrationDir = new URL('../services/agent/migrations/', import.meta.url);
export const baselineFiles = Object.freeze(readdirSync(migrationDir)
  .filter(name => /^\d{4}_.*\.sql$/.test(name) && Number(name.slice(0, 4)) <= baselineVersion).sort());
if (baselineFiles.length !== baselineVersion || baselineFiles.some((name, i) => Number(name.slice(0, 4)) !== i + 1)
    || baselineFiles.at(-1) !== '0033_agent_compaction_lookup.sql') throw Error('Review migration baseline');
