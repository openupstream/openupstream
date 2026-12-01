import { type Account, type Member, type Project } from '@openupstream/sdk';

/** An Account the person owns, with its Members as the API lists them. */
export type OwnedAccount = { readonly account: Pick<Account, 'id' | 'name'>; readonly members: readonly Pick<Member, 'authSubject' | 'role'>[] };

/**
 * The Accounts that deleting the person's login (decision 226) would leave
 * without an owner while they still hold something: another Member, or a
 * Project. Their owner first makes another Member owner, or deletes the
 * Projects and removes the others. An Account they own alone and empty is
 * no reason to wait: it is left with nobody in it.
 */
export const deletionBlockers = (
    subject: string,
    owned: readonly OwnedAccount[],
    projects: readonly Pick<Project, 'accountId'>[],
): Pick<Account, 'id' | 'name'>[] =>
    owned
        .filter(({ account, members }) => {
            const others = members.filter((member) => member.authSubject !== subject);
            const anotherOwner = others.some((member) => member.role === 'owner');
            const holdsSomething = others.length > 0 || projects.some((project) => project.accountId === account.id);
            return !anotherOwner && holdsSomething;
        })
        .map(({ account }) => account);

/** What madAuth's refusal of the deletion means for the person, by its error code. */
export const deletionRefusal = (code: string, message: string): string => {
    switch (code) {
        case 'code_required':
            return 'Enter a current code from your authenticator app, or one of your recovery codes.';
        case 'code_invalid':
            return 'That code is not right. Enter the current code from your authenticator app, or an unused recovery code.';
        case 'reauth_required':
            return 'For your safety, deleting your login needs a sign-in within the last two minutes. Sign in again, then delete it.';
        case 'own_admin_role':
            return "You are an admin of this installation. Another admin has to take that role from you before you can delete your login.";
        default:
            return message;
    }
};
