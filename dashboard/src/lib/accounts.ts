import type { Account, AccountToken, Grant, Member, MemberRole } from '@openupstream/sdk';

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

/** Whether an Account token's expiry has passed at `now`. */
export const isExpired = (token: Pick<AccountToken, 'expiresAt'>, now: Date): boolean => new Date(token.expiresAt).getTime() <= now.getTime();

/** Whether the Member is the Account's only owner, whose role cannot change and who cannot be removed (the API answers 409). */
export const isLastOwner = (member: Pick<Member, 'id' | 'role'>, members: readonly Pick<Member, 'id' | 'role'>[]): boolean =>
    member.role === 'owner' && !members.some((other) => other.id !== member.id && other.role === 'owner');
