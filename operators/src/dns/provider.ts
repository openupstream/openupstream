/**
 * A DNS provider, whose nameservers answer for the customers' zones
 * (ARCHITECTURE.md, decisions 246 and 256; ADR-0026). bunny.net is the first
 * (bunny.ts); the reconcile knows only this.
 */
import type { DnsRecordRow, DnsRecordType } from '@openupstream/sdk';
import type { Result } from '../result.js';

/** What a record says, in the control plane's form: `@` for the domain, `10 mail.example.com` for an MX. */
export type DnsRecordContent = Pick<DnsRecordRow, 'name' | 'ttl' | 'value'> & { readonly type: ProviderRecordType };

/** Every type but the platform record, which each provider answers in its own way (`platformRecord`). */
export type ProviderRecordType = Exclude<DnsRecordType, 'PLATFORM'>;

export interface ProviderRecord {
    readonly id: string;
    /** Undefined for one that no record of ours can be, such as another type or one that is switched off. */
    readonly content: DnsRecordContent | undefined;
}

export interface ProviderZone {
    readonly id: string;
    readonly domain: string;
    /** The names set for the zone; undefined while it still has the provider's own. */
    readonly nameservers: readonly string[] | undefined;
    readonly records: readonly ProviderRecord[];
    /** Whether its answers are signed (DNSSEC). */
    readonly signed: boolean;
}

/** `refused`: the same request fails again, for the reason given. `unavailable`: it may work the next time. */
export interface ProviderError {
    readonly kind: 'refused' | 'unavailable';
    readonly reason: string;
}

type Answer<T> = Promise<Result<T, ProviderError>>;

export interface DnsProvider {
    /** The record that has `name` answered with the health-checked addresses of the ingress name `ingress`, as `listZones` gives it back. */
    readonly platformRecord: (name: string, ttl: number, ingress: string) => DnsRecordContent;
    /** Every zone of the account with all its records, those that are none of the installation's included. */
    readonly listZones: () => Answer<readonly ProviderZone[]>;
    /** With its records at once, so that the zone never answers without them; records it refuses may be missing. */
    readonly createZone: (domain: string, records: readonly DnsRecordContent[]) => Answer<ProviderZone>;
    readonly setNameservers: (zoneId: string, nameservers: readonly string[]) => Answer<void>;
    /** Signs the zone, and answers its key as `flags protocol algorithm key`; for a signed one, the key it has. */
    readonly signZone: (zoneId: string) => Answer<string>;
    /** The key is gone for good then. */
    readonly unsignZone: (zoneId: string) => Answer<void>;
    readonly deleteZone: (zoneId: string) => Answer<void>;
    readonly createRecord: (zoneId: string, record: DnsRecordContent) => Answer<void>;
    readonly updateRecord: (zoneId: string, recordId: string, record: DnsRecordContent) => Answer<void>;
    readonly deleteRecord: (zoneId: string, recordId: string) => Answer<void>;
}
