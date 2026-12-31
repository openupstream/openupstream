/**
 * What comes back to the sender's port 25 (ARCHITECTURE.md, "Mail";
 * decisions 250 and 265): bounce notices and complaint reports, which the
 * sender has read and the control plane matches to a delivery. Whoever
 * writes to that port may claim anything, so nothing is recorded without a
 * MAC of ours, which only who got the Message can know.
 */
import type { MailReturn } from '@openupstream/sdk';
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { bounceKind } from './bounce.js';
import { addMailEvent, storedResponse } from './events.js';
import { lockQueue } from './lock.js';
import { deliveryOfAddress, dropContent, messageOfTag } from './queue.js';
import { countOutcome } from './standing.js';

/** Records it; false when it names no delivery of ours, or one that has it already. */
export async function recordReturn(pool: pg.Pool, kek: KeyEncryptionKey, returned: MailReturn): Promise<boolean> {
    // Before anything of the Database is taken: what is forged costs a hash.
    const deliveryId = returned.address === undefined ? undefined : deliveryOfAddress(kek, returned.address);
    const messageId = returned.kind === 'bounce' || returned.message === undefined ? undefined : messageOfTag(kek, returned.message);
    if (deliveryId === undefined && messageId === undefined) {
        return false;
    }
    return inTransaction(
        pool,
        async (client) => {
            await lockQueue(client);
            return returned.kind === 'bounce' ? recordBounce(client, deliveryId, returned) : recordComplaint(client, { deliveryId, messageId }, returned);
        },
        (recorded) => recorded,
    );
}

/** A delivery bounces once, also one that was delivered as far as we knew. */
async function recordBounce(client: pg.PoolClient, deliveryId: string | undefined, notice: Extract<MailReturn, { kind: 'bounce' }>): Promise<boolean> {
    const { rows } = await client.query<{ message_id: string; recipient: string }>(
        `update mail_deliveries set state = 'bounced', ended_at = now(), lease_id = null,
             last_code = null, last_status = $2, last_response = $3, last_host = $4, encrypted = null
         where id = $1 and state <> 'bounced' returning message_id, recipient`,
        [deliveryId ?? null, notice.status ?? null, storedResponse(notice.response), notice.host ?? null],
    );
    const [row] = rows;
    if (row === undefined) {
        return false;
    }
    await addMailEvent(client, {
        messageId: row.message_id,
        recipient: row.recipient,
        type: 'bounced',
        bounce: bounceKind(notice),
        response: notice.response,
        status: notice.status ?? null,
        host: notice.host ?? null,
    });
    await dropContent(client, [row.message_id]);
    return true;
}

/**
 * The delivery by its envelope sender, if the report has it; otherwise the
 * Message by our header and its recipient by the address the report names,
 * or because it had only one. Reports that hide the address, of a Message
 * with several, are one event without a recipient, however many come.
 */
async function recordComplaint(
    client: pg.PoolClient,
    { deliveryId, messageId }: { readonly deliveryId: string | undefined; readonly messageId: string | undefined },
    report: Extract<MailReturn, { kind: 'complaint' }>,
): Promise<boolean> {
    const { rows } = await client.query<{ id: string; message_id: string; recipient: string; complained: boolean }>(
        `select id, message_id, recipient, complained_at is not null as complained from mail_deliveries where ${deliveryId === undefined ? 'message_id' : 'id'} = $1`,
        [deliveryId ?? messageId],
    );
    if (rows.length === 0 && messageId !== undefined) {
        // Its Project was deleted meanwhile; the Account still answers for it.
        return countOutcome(client, messageId, 'complained');
    }
    const named = new Set(report.recipients.map((recipient) => recipient.toLowerCase()));
    const theirs = rows.length === 1 ? rows : rows.filter((row) => named.has(row.recipient.toLowerCase()));
    const fresh = theirs.filter((row) => !row.complained);
    for (const row of fresh) {
        await client.query('update mail_deliveries set complained_at = now() where id = $1', [row.id]);
        await addMailEvent(client, { messageId: row.message_id, recipient: row.recipient, type: 'complained' });
    }
    if (theirs.length > 0 || rows.length === 0 || messageId === undefined) {
        return fresh.length > 0;
    }
    const known = await client.query("select 1 from mail_events where message_id = $1 and type = 'complained' and recipient is null", [messageId]);
    if (known.rowCount !== 0) {
        return false;
    }
    await addMailEvent(client, { messageId, recipient: null, type: 'complained' });
    return true;
}
