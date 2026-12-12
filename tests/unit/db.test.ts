// Intention: intention/003-durable-jobs-and-run-signature.md#J9 | ADR-007
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrate, migrations, openDb, userVersion } from '../../app/db.ts';

test('migrations load, openDb applies them, and a second migrate is a no-op', () => {
  const found = migrations();
  assert.ok(found.length >= 1);
  assert.ok(found.every((m) => Number.isInteger(m.version) && m.name.startsWith(String(m.version).padStart(3, '0')) && m.sql.length > 0));
  const db = openDb(':memory:');
  try {
    const latest = found[found.length - 1]!;
    assert.equal(userVersion(db.raw), latest.version);
    assert.deepEqual(migrate(db.raw), []);
    assert.equal(userVersion(db.raw), latest.version);
  } finally {
    db.raw.close();
  }
});
