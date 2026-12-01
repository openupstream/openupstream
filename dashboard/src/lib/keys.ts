import type { Key, KeyCall, KeyGrant } from '@openupstream/sdk';

/** A Key's state as the page says it: `active`, or when a deleted one is erased. */
export const keyStateLabel = (key: Pick<Key, 'state' | 'deletesAt'>): string =>
    key.deletesAt === null ? key.state : `pending deletion, erased ${new Date(key.deletesAt).toLocaleString()}`;

/** What a grant allows, in words. */
export const accessLabel = (access: KeyGrant['access']): string => (access === 'both' ? 'encrypt and decrypt' : access);

/** A grant as a phrase: who may do what. */
export const grantLabel = (grant: Pick<KeyGrant, 'holder' | 'name' | 'access'>): string => `${grant.holder === 'service' ? 'Service' : 'Job'} ${grant.name}: ${accessLabel(grant.access)}`;

/** Who made a call: the Service's or Job's name then, its id if the name could not be read. */
export const callerLabel = (call: Pick<KeyCall, 'holder' | 'holderName' | 'holderId'>): string => `${call.holder === 'service' ? 'Service' : 'Job'} ${call.holderName ?? call.holderId}`;

const outcomeText: Record<Exclude<KeyCall['outcome'], 'rate-limited'>, string> = {
    ok: 'ok',
    forbidden: 'refused: no grant',
    'pending-deletion': 'refused: Key pending deletion',
    invalid: 'invalid request',
    'cannot-decrypt': 'could not decrypt',
};

/** How a call ended. A record stands for the equal calls of a minute: their number when there were several, and always for the calls above the rate limit. */
export const outcomeLabel = (call: Pick<KeyCall, 'outcome' | 'calls'>): string =>
    call.outcome === 'rate-limited'
        ? `rate limited (${call.calls} ${call.calls === 1 ? 'call' : 'calls'})`
        : call.calls > 1
          ? `${outcomeText[call.outcome]} (${call.calls} calls)`
          : outcomeText[call.outcome];

/** Whether a call is one to look at: anything but a served one. */
export const callNeedsLook = (call: Pick<KeyCall, 'outcome'>): boolean => call.outcome !== 'ok';

/** A context as text, its entries by name; empty for none. */
export const contextLabel = (context: KeyCall['context']): string =>
    context === null
        ? ''
        : Object.entries(context)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([name, value]) => `${name}=${value}`)
              .join(', ');
