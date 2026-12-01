/**
 * Whether a restore can reach the point it asks for (ARCHITECTURE.md,
 * "Backups", decision 108), checked before its row is written, so a restore
 * that CloudNativePG could only fail never becomes a Database stuck in
 * `provisioning`.
 *
 * Pure: the caller reads the source's row and its ObjectStore's recovery
 * window.
 */
import { archiveServerName } from '@openupstream/sdk';
import type { RecoveryWindow } from '../kube.js';
import { type Result, err, ok } from '../result.js';
import type { RestoreSourceRecord } from './store.js';

/**
 * How late WAL can reach the archive: CloudNativePG's `archive_timeout` of
 * 5 minutes switches to a new segment at least that often, and only full
 * segments are archived. A target later than this before now (or before
 * the source's deletion) may lie in WAL the archive does not have yet, and
 * Postgres refuses to finish a recovery that ends before its target.
 */
export const ARCHIVE_DELAY_MS = 5 * 60_000;

/** A source server's majors as far as its archives go (decision 220). */
export interface SourceVersions {
    readonly id: string;
    readonly postgresVersion: number;
    /** The major archived under the Cluster's own name. */
    readonly archiveVersion: number;
    /** The major before its latest upgrade, while that archive is kept. */
    readonly previousPostgresVersion: number | undefined;
    /** When its latest upgrade was asked for: no WAL of the previous major comes after. */
    readonly upgradedAt: Date | undefined;
}

/** The archive a restore reads, and the major the copy runs. */
export interface Archive {
    /** Barman's server name in the source's ObjectStore. */
    readonly serverName: string;
    readonly version: number;
    /** Set for the previous major's archive: the upgrade, after which it has nothing. */
    readonly endsAt?: Date;
}

/**
 * Which archive holds `targetTime`: point-in-time recovery does not cross
 * a major upgrade (decision 220), so a time before the latest upgrade is
 * restored from the previous major's archive, into a server on that major,
 * while that archive is kept; otherwise the current one.
 */
export function archiveAt(source: SourceVersions, targetTime: Date | undefined): Archive {
    const { previousPostgresVersion: previous, upgradedAt } = source;
    return previous !== undefined && upgradedAt !== undefined && targetTime !== undefined && targetTime < upgradedAt
        ? { serverName: archiveServerName(source, previous, source.archiveVersion), version: previous, endsAt: upgradedAt }
        : { serverName: archiveServerName(source, source.postgresVersion, source.archiveVersion), version: source.postgresVersion };
}

export type RestoreCheckError =
    | { readonly kind: 'no-backup'; readonly upgradedTo?: number }
    | { readonly kind: 'before-first-backup'; readonly earliest: Date; readonly upgradedTo?: number }
    | {
          readonly kind: 'too-recent';
          readonly latest: Date;
          /** What ends the archive: now (WAL arrives late), the source's deletion, or its upgrade. */
          readonly endedBy: 'now' | 'deletion' | 'upgrade';
          readonly upgradedTo?: number;
      };

/**
 * `upgraded` describes the source's latest upgrade, if any: with the
 * previous major's archive, the end of its WAL; with the current one, its
 * backups start after the upgrade, which the messages then say.
 */
export function checkRestore(
    source: Pick<RestoreSourceRecord, 'id' | 'deletedAt'>,
    window: RecoveryWindow | undefined,
    targetTime: Date | undefined,
    now: Date,
    upgraded?: { readonly to: number; readonly endsAt?: Date | undefined },
): Result<void, RestoreCheckError> {
    const upgradedTo = upgraded === undefined ? {} : { upgradedTo: upgraded.to };
    const earliest = window?.firstRecoverabilityPoint;
    if (earliest === undefined) {
        return err({ kind: 'no-backup', ...upgradedTo });
    }
    if (targetTime === undefined) {
        return ok(undefined);
    }
    if (targetTime < earliest) {
        return err({ kind: 'before-first-backup', earliest, ...upgradedTo });
    }
    const ends: [Date, 'now' | 'deletion' | 'upgrade'][] = [
        [source.deletedAt ?? now, source.deletedAt === undefined ? 'now' : 'deletion'],
        ...(upgraded?.endsAt === undefined ? [] : [[upgraded.endsAt, 'upgrade'] as [Date, 'upgrade']]),
    ];
    const [end, endedBy] = ends.reduce((first, next) => (next[0] < first[0] ? next : first));
    const latest = new Date(end.getTime() - ARCHIVE_DELAY_MS);
    return targetTime > latest ? err({ kind: 'too-recent', latest, endedBy, ...upgradedTo }) : ok(undefined);
}

/** The API's answer to a failed check. */
export const restoreCheckMessage = (sourceId: string, error: RestoreCheckError): string => {
    const upgrade = error.upgradedTo === undefined ? '' : ` since its upgrade to Postgres ${error.upgradedTo}`;
    switch (error.kind) {
        case 'no-backup':
            return `Database ${sourceId} has no finished base backup${upgrade} yet; try again in a few minutes`;
        case 'before-first-backup':
            return `targetTime is before ${error.earliest.toISOString()}, the earliest point the backups of ${sourceId}${upgrade} reach`;
        case 'too-recent':
            if (error.endedBy === 'upgrade') {
                return `targetTime is after ${error.latest.toISOString()}, the latest point the backups of ${sourceId} reach before its upgrade to Postgres ${error.upgradedTo ?? ''}; point-in-time recovery does not cross a major upgrade`;
            }
            return error.endedBy === 'deletion'
                ? `targetTime is after ${error.latest.toISOString()}, the latest point the backups of ${sourceId} surely reach before it was deleted; leave targetTime out for the latest`
                : `targetTime is after ${error.latest.toISOString()}: WAL reaches the archive up to ${ARCHIVE_DELAY_MS / 60_000} minutes late; leave targetTime out for the latest`;
    }
};
