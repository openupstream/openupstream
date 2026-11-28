/**
 * What the key API does with a Key's material (ARCHITECTURE.md, decision
 * 167; docs/adr/0012-keys.md): AES-256-GCM over at most 4096 bytes, bound to
 * the Key and to a context the caller gives again to decrypt.
 *
 * A ciphertext is `oupk1.<key id>.<version>.<base64url of nonce | ciphertext | tag>`.
 * The associated data is the Key's id followed by the context's entries,
 * sorted by the bytes of their names, each name and value as UTF-8 with its
 * length in front. That form belongs to `oupk1` and changes only with it.
 *
 * No I/O and no state; the only side effect is reading random bytes for
 * nonces.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { KEY_CALL_LIMITS, UUID } from '@openupstream/sdk';
import { type Result, err, ok } from '../result.js';

const ALGORITHM = 'aes-256-gcm';
const FORMAT = 'oupk1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** Strings given with a value when it is encrypted, which must be given again, equal, to decrypt it. Not secret. */
export type KeyContext = Readonly<Record<string, string>>;

export type CipherError =
    /** Not a ciphertext of this format, or of another Key. */
    | { readonly kind: 'malformed' }
    /** The tag does not match: another context, another Key's material, or a changed ciphertext. */
    | { readonly kind: 'authentication-failed' };

/** The parts of a ciphertext that say which Key and version decrypt it. */
export interface CiphertextHeader {
    readonly keyId: string;
    readonly version: number;
    readonly sealed: Buffer;
}

const lengthPrefixed = (text: string): Buffer => {
    const bytes = Buffer.from(text, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
};

/** What is authenticated with a value: the Key's id and the context in its one byte form, whatever order the caller listed it in. */
export const associatedData = (keyId: string, context: KeyContext): Buffer =>
    Buffer.concat([
        Buffer.from(`${FORMAT}/${keyId}/`, 'utf8'),
        ...Object.entries(context)
            .map(([name, value]) => [Buffer.from(name, 'utf8'), name, value] as const)
            .sort(([a], [b]) => Buffer.compare(a, b))
            .flatMap(([, name, value]) => [lengthPrefixed(name), lengthPrefixed(value)]),
    ]);

/** A problem with a context as a caller sent it, or undefined. */
export const contextProblem = (context: KeyContext): string | undefined => {
    const entries = Object.entries(context);
    if (entries.length > KEY_CALL_LIMITS.maxContextEntries) {
        return `a context has at most ${KEY_CALL_LIMITS.maxContextEntries} entries`;
    }
    const bytes = entries.reduce((sum, [name, value]) => sum + Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8'), 0);
    return bytes > KEY_CALL_LIMITS.maxContextBytes ? `a context's names and values take at most ${KEY_CALL_LIMITS.maxContextBytes} bytes together` : undefined;
};

export function encrypt(material: Buffer, keyId: string, version: number, plaintext: Buffer, context: KeyContext): string {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ALGORITHM, material, nonce, { authTagLength: TAG_BYTES }).setAAD(associatedData(keyId, context));
    const sealed = Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return `${FORMAT}.${keyId}.${version}.${sealed.toString('base64url')}`;
}

/** Reads which Key and version a ciphertext names, without any key material. */
export function parseCiphertext(ciphertext: string): Result<CiphertextHeader, CipherError> {
    const [format, keyId, version, data, ...rest] = ciphertext.split('.');
    if (format !== FORMAT || keyId === undefined || !UUID.test(keyId) || version === undefined || !/^[1-9]\d{0,8}$/.test(version) || rest.length > 0) {
        return err({ kind: 'malformed' });
    }
    if (data === undefined || !/^[A-Za-z0-9_-]+$/.test(data)) {
        return err({ kind: 'malformed' });
    }
    const sealed = Buffer.from(data, 'base64url');
    return sealed.length < NONCE_BYTES + TAG_BYTES ? err({ kind: 'malformed' }) : ok({ keyId, version: Number(version), sealed });
}

export function decrypt(material: Buffer, header: CiphertextHeader, context: KeyContext): Result<Buffer, CipherError> {
    const nonce = header.sealed.subarray(0, NONCE_BYTES);
    const data = header.sealed.subarray(NONCE_BYTES, header.sealed.length - TAG_BYTES);
    const tag = header.sealed.subarray(header.sealed.length - TAG_BYTES);
    const decipher = createDecipheriv(ALGORITHM, material, nonce, { authTagLength: TAG_BYTES })
        .setAAD(associatedData(header.keyId, context))
        .setAuthTag(tag);
    const plaintext = decipher.update(data);
    // As in ../secrets/envelope.ts: node:crypto reports a failed GCM check
    // only by throwing from final(), the one accepted exception to the
    // no-try-catch-for-branching rule in AGENTS.md.
    try {
        return ok(Buffer.concat([plaintext, decipher.final()]));
    } catch {
        return err({ kind: 'authentication-failed' });
    }
}
