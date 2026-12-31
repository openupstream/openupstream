/**
 * The platform's DKIM keys (ARCHITECTURE.md, "Mail"; decision 253): one
 * 2048-bit RSA key per selector, shared by all Mail domains, the private
 * halves sealed with the key-encryption key in the control plane's
 * Database.
 */
import { generateKeyPair } from 'node:crypto';
import { promisify } from 'node:util';
import type { Db } from '../secrets/store.js';
import { type EnvelopeError, type KeyEncryptionKey, openPlatformValue, sealPlatformValue } from '../secrets/envelope.js';
import { type Result, err, ok } from '../result.js';
import { DKIM_SELECTORS, type DkimSelector } from './records.js';

export interface DkimPublicKey {
    readonly selector: DkimSelector;
    /** Base64 of the SubjectPublicKeyInfo. */
    readonly publicKey: string;
}

const sealedAs = (selector: DkimSelector): string => `mail-dkim/${selector}`;

/** The public keys by selector. */
export async function dkimPublicKeys(db: Db): Promise<DkimPublicKey[]> {
    const { rows } = await db.query<{ selector: DkimSelector; public_key: string }>('select selector, public_key from mail_dkim_keys order by selector');
    return rows.map((row) => ({ selector: row.selector, publicKey: row.public_key }));
}

/**
 * Makes the keys that do not exist yet; oup1 signs first. Run at startup by
 * both replicas: the first to insert a key wins, whichever of the unique
 * indexes the other meets first. Returns the selectors made.
 */
export async function ensureDkimKeys(db: Db, kek: KeyEncryptionKey): Promise<DkimSelector[]> {
    const have = new Set((await dkimPublicKeys(db)).map((key) => key.selector));
    const made: DkimSelector[] = [];
    for (const selector of DKIM_SELECTORS.filter((candidate) => !have.has(candidate))) {
        const pair = await promisify(generateKeyPair)('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'der' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });
        const sealed = sealPlatformValue(kek, sealedAs(selector), pair.privateKey);
        const inserted = await db.query(
            `insert into mail_dkim_keys (selector, kek_id, private_key, public_key, signing) values ($1, $2, $3, $4, $5) on conflict do nothing`,
            [selector, sealed.kekId, sealed.wrapped, pair.publicKey.toString('base64'), selector === 'oup1'],
        );
        if (inserted.rowCount === 1) {
            made.push(selector);
        }
    }
    return made;
}

export interface DkimSigningKey {
    readonly selector: DkimSelector;
    /** PKCS #8, PEM. */
    readonly privateKey: string;
}

/** The key Messages are signed with now. */
export async function dkimSigningKey(db: Db, kek: KeyEncryptionKey): Promise<Result<DkimSigningKey, { readonly kind: 'no-key' } | EnvelopeError>> {
    const { rows } = await db.query<{ selector: DkimSelector; kek_id: string; private_key: Buffer }>('select selector, kek_id, private_key from mail_dkim_keys where signing');
    const row = rows[0];
    if (row === undefined) {
        return err({ kind: 'no-key' });
    }
    const opened = openPlatformValue(kek, sealedAs(row.selector), { kekId: row.kek_id, wrapped: row.private_key });
    return opened.ok ? ok({ selector: row.selector, privateKey: opened.value }) : opened;
}
