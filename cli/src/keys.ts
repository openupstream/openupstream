/**
 * `oup key`: a Project's Keys (ARCHITECTURE.md, decision 167). Pure, so it
 * is tested without an API.
 */
import { KEY_ACCESS, type Key, type KeyAccess } from '@openupstream/sdk';
import { type Result, err, ok } from './result.js';

/** `active`, or until when a Key pending deletion can still be restored. */
const stateOf = (key: Key): string => (key.deletesAt === null ? key.state : `pending deletion, erased ${key.deletesAt.slice(0, 16).replace('T', ' ')} UTC`);

/** One line per Key: name, newest version, when it was last rotated, and its state. */
export const formatKeys = (keys: readonly Key[]): string[] =>
    keys.map((key) => `${key.name.padEnd(32)} v${String(key.version).padEnd(4)} rotated ${key.rotatedAt.slice(0, 10)}  ${stateOf(key)}`);

/** A Key in full, for `oup key show`. */
export const formatKey = (key: Key): string[] => [
    `Name:      ${key.name}`,
    `Id:        ${key.id}`,
    `Version:   ${key.version}`,
    `State:     ${stateOf(key)}`,
    `Created:   ${key.createdAt}`,
    `Rotated:   ${key.rotatedAt}`,
    ...(key.grants.length === 0
        ? ['Grants:    none; nothing can encrypt or decrypt with it yet (oup key grant)']
        : key.grants.map((grant, index) => `${index === 0 ? 'Grants:   ' : '          '} ${grant.holder} ${grant.name}: ${grant.access}`)),
];

/** What `oup key delete` says: nothing is gone yet, and how to undo it. */
export const deletionNotice = (key: Key, projectName: string): string =>
    `${key.name} in ${projectName} is pending deletion and refuses every call from now on. ` +
    `It is erased ${key.deletesAt?.slice(0, 16).replace('T', ' ')} UTC; what it encrypted is unreadable after that. ` +
    `Until then: oup key restore ${key.name}`;

/** `--access`: what a grant allows. */
export const parseKeyAccess = (value: string | undefined): Result<KeyAccess, string> =>
    (KEY_ACCESS as readonly string[]).includes(value ?? '') ? ok(value as KeyAccess) : err(`--access is ${KEY_ACCESS.join(', ')}; encrypt does not include decrypt, nor the reverse`);

/** Whom a grant is for: exactly one of `--service` and `--job`. */
export const grantHolder = (service: string | undefined, job: string | undefined): Result<{ readonly holder: 'service' | 'job'; readonly name: string }, string> =>
    (service === undefined) === (job === undefined)
        ? err('name the Service or the Job the grant is for: --service <name> or --job <name>')
        : ok(service !== undefined ? { holder: 'service', name: service } : { holder: 'job', name: job as string });
