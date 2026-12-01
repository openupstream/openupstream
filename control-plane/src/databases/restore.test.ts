import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ARCHIVE_DELAY_MS, archiveAt, checkRestore } from './restore.js';

const now = new Date('2026-11-10T12:00:00Z');
const window = { firstRecoverabilityPoint: new Date('2026-11-01T03:00:00Z'), lastSuccessfulBackupTime: new Date('2026-11-10T03:00:00Z') };
const live = { id: 'a', deletedAt: undefined };
const deleted = { id: 'a', deletedAt: new Date('2026-11-09T12:00:00Z') };

describe('checkRestore', () => {
    test('needs a finished base backup', () => {
        assert.deepEqual(checkRestore(live, undefined, undefined, now), { ok: false, error: { kind: 'no-backup' } });
        assert.equal(checkRestore(live, { firstRecoverabilityPoint: undefined, lastSuccessfulBackupTime: undefined }, undefined, now).ok, false);
    });

    test('without a target time: the latest point, live or deleted', () => {
        assert.equal(checkRestore(live, window, undefined, now).ok, true);
        assert.equal(checkRestore(deleted, window, undefined, now).ok, true);
    });

    test('not before the first recoverability point', () => {
        assert.equal(checkRestore(live, window, window.firstRecoverabilityPoint, now).ok, true);
        assert.deepEqual(checkRestore(live, window, new Date('2026-11-01T02:59:59Z'), now), {
            ok: false,
            error: { kind: 'before-first-backup', earliest: window.firstRecoverabilityPoint },
        });
    });

    test('not later than the archive surely reaches: now, or the deletion, less the archive delay', () => {
        const latest = new Date(now.getTime() - ARCHIVE_DELAY_MS);
        assert.equal(checkRestore(live, window, latest, now).ok, true);
        assert.deepEqual(checkRestore(live, window, new Date(latest.getTime() + 1000), now), {
            ok: false,
            error: { kind: 'too-recent', latest, endedBy: 'now' },
        });
        const beforeDelete = new Date((deleted.deletedAt as Date).getTime() - ARCHIVE_DELAY_MS);
        assert.equal(checkRestore(deleted, window, beforeDelete, now).ok, true);
        assert.equal(checkRestore(deleted, window, new Date(beforeDelete.getTime() + 1000), now).ok, false);
    });

    test('a target before the upgrade ends at the upgrade, and says so (decision 216)', () => {
        const upgradedAt = new Date('2026-11-05T12:00:00Z');
        const latest = new Date(upgradedAt.getTime() - ARCHIVE_DELAY_MS);
        assert.equal(checkRestore(live, window, latest, now, { to: 18, endsAt: upgradedAt }).ok, true);
        assert.deepEqual(checkRestore(live, window, new Date(latest.getTime() + 1000), now, { to: 18, endsAt: upgradedAt }), {
            ok: false,
            error: { kind: 'too-recent', latest, endedBy: 'upgrade', upgradedTo: 18 },
        });
        // Deleted before the upgrade could not be; deleted after it, the upgrade still ends the old archive first.
        assert.equal((checkRestore(deleted, window, new Date(latest.getTime() + 1000), now, { to: 18, endsAt: upgradedAt }) as { error: { endedBy: string } }).error.endedBy, 'upgrade');
    });
});

describe('archiveAt (decision 216)', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const upgradedAt = new Date('2026-11-05T12:00:00Z');
    const upgraded = { id, postgresVersion: 18, archiveVersion: 17, previousPostgresVersion: 17, upgradedAt };

    test('a server never upgraded reads the archive under its Cluster name', () => {
        assert.deepEqual(archiveAt({ id, postgresVersion: 18, archiveVersion: 18, previousPostgresVersion: undefined, upgradedAt: undefined }, undefined), {
            serverName: `db-${id}`,
            version: 18,
        });
    });

    test('after an upgrade: the new major archive, and before it the previous one, ending at the upgrade', () => {
        assert.deepEqual(archiveAt(upgraded, undefined), { serverName: `db-${id}-pg18`, version: 18 });
        assert.deepEqual(archiveAt(upgraded, new Date('2026-11-06T00:00:00Z')), { serverName: `db-${id}-pg18`, version: 18 });
        assert.deepEqual(archiveAt(upgraded, new Date('2026-11-04T00:00:00Z')), { serverName: `db-${id}`, version: 17, endsAt: upgradedAt });
    });

    test('once the previous archive is gone, only the current one', () => {
        assert.deepEqual(archiveAt({ ...upgraded, previousPostgresVersion: undefined }, new Date('2026-11-04T00:00:00Z')), { serverName: `db-${id}-pg18`, version: 18 });
    });

    test('a second upgrade archives under its own major', () => {
        assert.deepEqual(archiveAt({ id, postgresVersion: 19, archiveVersion: 17, previousPostgresVersion: 18, upgradedAt }, new Date('2026-11-04T00:00:00Z')), {
            serverName: `db-${id}-pg18`,
            version: 18,
            endsAt: upgradedAt,
        });
    });
});
