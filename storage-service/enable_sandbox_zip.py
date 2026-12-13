"""Opt-in migration for existing managed attachment rules after deploying the upload boundary."""
import argparse
import datetime
import json
import sqlite3


def apply(db):
    with db:
        db.execute('BEGIN IMMEDIATE')
        row = db.execute("SELECT extensions,enabled,max_bytes FROM rules WHERE purpose='agent.attachment'").fetchone()
        if not row or row[1] != 1 or not 0 < row[2] <= 20 * 1024 * 1024:
            raise ValueError('Check attachment rule before migrating')
        extensions = json.loads(row[0])
        if not isinstance(extensions, list) or not all(isinstance(v,str) for v in extensions):
            raise ValueError('Invalid attachment extensions')
        if 'zip' in extensions:
            return False
        if len(extensions) >= 60:
            raise ValueError('Rule capacity exceeded')
        changed = db.execute("UPDATE rules SET extensions=? WHERE purpose='agent.attachment' AND extensions=?",
                             (json.dumps(extensions + ['zip']), row[0]))
        if changed.rowcount != 1:
            raise RuntimeError('Concurrent rule update')
        db.execute('INSERT INTO audit(actor,action,target,created_at) VALUES(?,?,?,?)',
                   ('agent-rollout', 'rule.add-zip', 'agent.attachment', datetime.datetime.now(datetime.timezone.utc).isoformat()))
        return True


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', required=True, action='store_true')
    parser.add_argument('database')
    args = parser.parse_args()
    print('changed:', apply(sqlite3.connect('file:' + args.database + '?mode=rw', uri=True)))
