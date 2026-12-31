/**
 * What the mail address agent (./main.ts) decides, apart from the calls:
 * which address this node's mail leaves from, and the rule for it.
 */
import { isIPv4 } from 'node:net';
import { type Result, err, ok } from '../result.js';

/** Labels of a mail node (docs/self-hosting.md). */
export const MAIL_POOL_LABEL = 'openupstream.io/mail-pool';
export const MAIL_ADDRESS_LABEL = 'openupstream.io/mail-address';
export const MAIL_HOSTNAME_LABEL = 'openupstream.io/mail-hostname';

export interface MailAddress {
    readonly address: string;
    /** Its reverse DNS name, the greeting name. */
    readonly hostname: string;
}

const HOSTNAME = /^(?=.{4,63}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

const valid = (address: unknown, hostname: unknown): address is string =>
    typeof address === 'string' && isIPv4(address) && typeof hostname === 'string' && HOSTNAME.test(hostname);

/** The node's mail address from its labels, which must be one the node has. */
export function mailAddressOf(labels: Readonly<Record<string, string>>, nodeAddresses: ReadonlySet<string>): Result<MailAddress, string> {
    const address = labels[MAIL_ADDRESS_LABEL];
    const hostname = labels[MAIL_HOSTNAME_LABEL];
    if (!valid(address, hostname) || hostname === undefined) {
        return err(`the node needs the labels ${MAIL_ADDRESS_LABEL} (IPv4) and ${MAIL_HOSTNAME_LABEL} (a host name)`);
    }
    return nodeAddresses.has(address) ? ok({ address, hostname }) : err(`the node does not have the address ${address}`);
}

/** The addresses in `ip -j -4 addr show`. */
export const nodeAddressesOf = (json: string): ReadonlySet<string> =>
    new Set(
        (JSON.parse(json) as readonly { readonly addr_info?: readonly { readonly local?: string }[] }[]).flatMap((link) =>
            (link.addr_info ?? []).flatMap((info) => (info.local === undefined ? [] : [info.local])),
        ),
    );

/** Where the sender listens for what comes back (../mail-sender/listener.ts): port 25 takes privileges it does not have. */
export const RETURNS_PORT = 2525;

const TABLE = 'ip openupstream-mail';

/**
 * The whole table, replaced in one transaction: the senders' connections
 * to port 25 get the mail address as their source. Before the CNI's own
 * source translation (priority srcnat, 100): the first one to set an
 * address keeps it. And what connects to port 25 of the mail address
 * reaches `listener`, the sender that runs, with its own source address,
 * before the CNI's and kube-proxy's rules (priority dstnat, -100). Without
 * a pod or address the table is empty.
 */
export function rules(podIps: readonly string[], address: string | undefined, listener?: string): string {
    const incoming =
        address === undefined || listener === undefined
            ? ''
            : `    chain prerouting {
        type nat hook prerouting priority -110; policy accept;
        ip daddr ${address} tcp dport 25 dnat to ${listener}:${RETURNS_PORT}
    }
`;
    const chain =
        address === undefined || podIps.length === 0
            ? ''
            : `    chain postrouting {
        type nat hook postrouting priority 90; policy accept;
        ip saddr { ${podIps.join(', ')} } tcp dport 25 snat to ${address}
    }
`;
    return `table ${TABLE} {}\ndelete table ${TABLE}\ntable ${TABLE} {\n${chain}${incoming}}\n`;
}

/** What the agent wrote for a sender; undefined when it is not that. */
export function parseMailAddress(text: string): MailAddress | undefined {
    const [address, hostname] = text.trim().split(' ');
    return valid(address, hostname) && hostname !== undefined ? { address, hostname } : undefined;
}

export const mailAddressFile = ({ address, hostname }: MailAddress): string => `${address} ${hostname}\n`;
