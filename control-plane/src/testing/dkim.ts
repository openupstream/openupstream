/** A DKIM verifier for tests (RFC 6376, relaxed/relaxed, rsa-sha256), so a signature is not checked with the library that made it. */
import { createHash, createPublicKey, verify } from 'node:crypto';

const relaxHeader = (line: string): string => {
    const colon = line.indexOf(':');
    return `${line.slice(0, colon).trim().toLowerCase()}:${line.slice(colon + 1).replace(/\r\n(?=[ \t])/g, '').replace(/[ \t]+/g, ' ').trim()}`;
};

/** `publicKey` is the base64 of a DKIM record's p=. */
export function dkimVerifies(message: Buffer, publicKey: string): boolean {
    const raw = message.toString('latin1');
    const end = raw.indexOf('\r\n\r\n');
    const headers = raw.slice(0, end).split(/\r\n(?![ \t])/);
    const signature = headers.find((line) => /^dkim-signature:/i.test(line)) ?? '';
    const tags = new Map(relaxHeader(signature).slice('dkim-signature:'.length).split(';').map((tag) => [tag.slice(0, tag.indexOf('=')).trim(), tag.slice(tag.indexOf('=') + 1).trim()]));
    const body = raw
        .slice(end + 4)
        .split('\r\n')
        .map((line) => line.replace(/[ \t]+/g, ' ').replace(/ $/, ''))
        .join('\r\n')
        .replace(/(\r\n)*$/, '\r\n');
    if (createHash('sha256').update(body, 'latin1').digest('base64') !== tags.get('bh')?.replace(/ /g, '')) {
        return false;
    }
    const left = headers.filter((line) => line !== signature);
    const signed = (tags.get('h') ?? '').replace(/ /g, '').split(':').flatMap((name) => {
        const at = left.map((line) => line.slice(0, line.indexOf(':')).toLowerCase()).lastIndexOf(name.toLowerCase());
        return at === -1 ? [] : left.splice(at, 1).map((line) => `${relaxHeader(line)}\r\n`);
    });
    const data = signed.join('') + relaxHeader(signature.replace(/(;\s*b=)[^;]*/, '$1'));
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    return verify('rsa-sha256', Buffer.from(data, 'latin1'), key, Buffer.from(tags.get('b') ?? '', 'base64'));
}
