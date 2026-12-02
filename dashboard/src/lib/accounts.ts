import { type Account, type AccountToken, type Grant, type Invitation, type InvitationView, type Member, type MemberRole, type TrustRule } from '@openupstream/sdk';

/** Where the browser keeps which Account the Member last looked at. */
export const CHOSEN_ACCOUNT_KEY = 'openupstream.account';

/**
 * The browser's storage, or undefined where the browser blocks it. Reading
 * `window.localStorage` itself throws then, and nothing says so beforehand:
 * the one place a catch stands in for a check.
 */
export const storageOf = (read: () => Storage): Storage | undefined => {
    try {
        return read();
    } catch {
        return undefined;
    }
};

/**
 * The Account the pages show: the one chosen, while the Member still
 * reaches it, else their first. Undefined only without any Account.
 */
export const shownAccount = (accounts: readonly Account[], chosenId: string | null): Account | undefined =>
    accounts.find((account) => account.id === chosenId) ?? accounts[0];

/** The header's pages for a signed-in Member, in order. */
export const MEMBER_PAGES = [
    { href: '/', label: 'Projects' },
    { href: '/account', label: 'Account' },
] as const;

/**
 * Whether the page at `pathname` is, or is below, the menu item `href`: a
 * Project's page (`/project`) is below Projects (`/`).
 */
export const isCurrentPage = (pathname: string, href: string): boolean => {
    const path = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
    return href === '/' ? path === '/' || path === '/project' : path === href;
};

/** A role in words, for a Member or an Account token. */
export const roleLabel = (role: MemberRole | null | undefined): string => (role == null ? 'no role' : role);

/** What a role-less Member or token reaches, in words: its grants count only then (decision 139). */
export const grantsLabel = (grants: readonly Pick<Grant, 'access' | 'databaseName' | 'projectName'>[]): string =>
    grants.length === 0 ? 'nothing yet' : grants.map((grant) => `${grant.access} on ${grant.projectName}/${grant.databaseName}`).join(', ');

/** What a Member or an Account token may do, in one phrase. */
export const reachLabel = (subject: Pick<Member | AccountToken, 'role' | 'grants'>): string =>
    subject.role === null ? grantsLabel(subject.grants) : `every Project, as ${subject.role}`;

/** Whether an Account token's or invitation's expiry has passed at `now`; a token for CI has none (decision 234). */
export const isExpired = (subject: { readonly expiresAt: string | null }, now: Date): boolean =>
    subject.expiresAt !== null && new Date(subject.expiresAt).getTime() <= now.getTime();

/** The CI runs a token trusts, as `github acme/shop (branch main, environment production)` (decision 234). */
export const trustLabel = (rules: readonly Pick<TrustRule, 'issuer' | 'repository' | 'branch' | 'environment'>[]): string =>
    rules
        .map((rule) => {
            const limits = [...(rule.branch === null ? [] : [`branch ${rule.branch}`]), ...(rule.environment === null ? [] : [`environment ${rule.environment}`])];
            return `${rule.issuer} ${rule.repository}${limits.length === 0 ? '' : ` (${limits.join(', ')})`}`;
        })
        .join('; ');

/** Whether the Member is the Account's only owner, whose role cannot change and who cannot be removed (the API answers 409). */
export const isLastOwner = (member: Pick<Member, 'id' | 'role'>, members: readonly Pick<Member, 'id' | 'role'>[]): boolean =>
    member.role === 'owner' && !members.some((other) => other.id !== member.id && other.role === 'owner');

/**
 * What is wrong with an address an owner is about to invite; undefined
 * when nothing is. The API checks it again, and that no Member has it in
 * madAuth's current spelling.
 */
export const invitationProblem = (email: string, members: readonly Pick<Member, 'email'>[]): string | undefined => {
    const address = email.trim();
    return !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)
        ? 'Enter an e-mail address, e.g. dora@example.com.'
        : members.some((member) => member.email.toLowerCase() === address.toLowerCase())
          ? `${address} is a Member already.`
          : undefined;
};

/** What an invitation gives, in one phrase, as reachLabel does for a Member. */
export const invitationReach = (invitation: Pick<Invitation | InvitationView, 'role' | 'grants'>): string =>
    invitation.role === null ? grantsLabel(invitation.grants) : `every Project, as ${invitation.role}`;

/** The token in an invitation link's fragment (`/invitations#<token>`); undefined when the fragment holds none. */
export const invitationTokenOf = (hash: string): string | undefined => /^#?([A-Za-z0-9_-]{43})$/.exec(hash)?.[1];

/** Whether the signed-in address is the invited one, as the API compares them: ignoring case and spaces around. */
export const sameAddress = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Where the invitation page keeps the token while someone signs up (madAuth's verification link replaces the fragment). */
export const INVITATION_TOKEN_KEY = 'openupstream.invitation';

/**
 * The invitation's token: the one in the fragment, else the one kept from
 * an earlier visit, as when the page is opened from madAuth's verification
 * link, whose fragment is madAuth's own. Undefined when there is neither.
 */
export const invitationTokenFrom = (hash: string, kept: string | null): string | undefined => invitationTokenOf(hash) ?? (kept === null ? undefined : invitationTokenOf(kept));

/** Where an Account token may be used from (decision 214), in words. */
export const sourceRangesLabel = (ranges: readonly string[]): string => (ranges.length === 0 ? 'anywhere' : ranges.join(', '));
