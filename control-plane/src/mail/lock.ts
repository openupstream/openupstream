import type pg from 'pg';

/** Leasing, reporting and what changes an Account's standing, one at a time: they are short, and two senders may ask for the same pool. */
export const lockQueue = (client: pg.PoolClient) => client.query("select pg_advisory_xact_lock(hashtextextended('mail-queue', 0))");
