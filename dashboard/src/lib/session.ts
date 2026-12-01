'use client';

import type { MadauthUser } from '@madauth/web';
import { type ApiError, OpenUpstreamClient } from '@openupstream/sdk';
import { useEffect, useState } from 'react';

/** madAuth's client. It defines web components, so it only loads in the browser. */
const madauth = () => import('@madauth/web');

/** `undefined` until madAuth has answered, `null` when nobody is signed in. */
export type User = MadauthUser | null | undefined;

/**
 * Sets up madAuth, once per page however often components mount. A page
 * opened from `oup login` (`?madauth_device=<code>`) shows the approval
 * dialog, which asks for a sign-in first when needed (ARCHITECTURE.md,
 * decision 87). Resolves to what is wrong, or undefined.
 */
let initialized: Promise<string | undefined> | undefined;
const initialize = (): Promise<string | undefined> =>
    (initialized ??= madauth()
        .then(async ({ Madauth, Password, Passkey, EmailLink, Authenticator }) => {
            // Every method the console may offer (decision 222); the dialog shows
            // those madAuth has on, and Google's and GitHub's buttons by itself.
            const result = await Madauth.initialize({ providers: [new Password(), new Passkey(), new EmailLink(), new Authenticator()] });
            if (!result.isSuccess) {
                return `Sign-in is not available now: ${result.error.message}`;
            }
            const url = new URL(window.location.href);
            const code = url.searchParams.get('madauth_device');
            if (code !== null) {
                // The code works once: out of the address, so a reload does not ask again.
                url.searchParams.delete('madauth_device');
                window.history.replaceState(null, '', url);
                void Madauth.showDeviceApprovalDialog({ code });
            }
            return undefined;
        })
        // The import itself failed, e.g. the network went away.
        .catch(() => 'Sign-in could not be loaded. Reload the page.')
        .then((problem) => {
            // A failure is not kept: the next page that mounts tries again.
            initialized = problem === undefined ? initialized : undefined;
            return problem;
        }));

/** Who is signed in, followed across sign-ins and sign-outs. */
export function useUser(): { readonly user: User; readonly problem: string | undefined } {
    const [user, setUser] = useState<User>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    useEffect(() => {
        // A listener of this effect's own: madAuth keeps listeners by identity, so
        // an earlier effect that unsubscribes `setUser` itself would take this one's too.
        const subscription = madauth().then(
            ({ Madauth }) => Madauth.onAuthStateChanged((next) => setUser(next)),
            () => () => undefined,
        );
        void initialize().then(setProblem);
        return () => void subscription.then((unsubscribe) => unsubscribe());
    }, []);
    return { user, problem };
}

/**
 * Asks madAuth whether the session still exists, after the API answered
 * 401: when it does not, the page goes back to the sign-in.
 */
export const sessionEnded = () => madauth().then(({ Madauth }) => Madauth.getSession());

/** madAuth's sign-in dialog; `email` fills its address, e.g. the invited one (decision 142). */
export const signIn = (email?: string) => madauth().then(({ Madauth }) => Madauth.showSignInDialog(email === undefined ? undefined : { email }));
export const signOut = () => madauth().then(({ Madauth }) => Madauth.signOut());
export const manageApiKeys = () => madauth().then(({ Madauth }) => Madauth.showManageApiKeysDialog());
/** The user's sign-in methods and second factors: passkeys, the app, a password, Google, GitHub (decision 222). */
export const manageSignInMethods = () => madauth().then(({ Madauth }) => Madauth.showManageSignInMethodsDialog());
/** For madAuth's admins: add Google, GitHub or another provider and switch it on (decision 222). */
export const manageSignInProviders = () => madauth().then(({ Madauth }) => Madauth.showAdminDialog());

/**
 * Deletes the person's login at madAuth (decision 226), with a code from
 * their authenticator app or a recovery code when they have the app.
 * madAuth then tells the control plane (`user.deleted`), which removes them
 * from every Account. Resolves to madAuth's error, or undefined when done.
 */
export const deleteLogin = async (code: string): Promise<{ readonly code: string; readonly message: string } | undefined> => {
    const { Madauth } = await madauth();
    const trimmed = code.trim().replace(/\s+/g, '');
    const options = trimmed === '' ? undefined : /^\d{6}$/.test(trimmed) ? { code: trimmed } : { recoveryCode: code.trim() };
    const result = await Madauth.deleteAccount(options);
    return result.isSuccess ? undefined : { code: result.error.code, message: result.error.message };
};

/** The API is under `/api` of the dashboard's own host (ARCHITECTURE.md, decision 120). */
const API_PATH = '/api';

/**
 * The API as the signed-in Member: the browser sends madAuth's session
 * cookie to its own origin. Waits for a session that expired to be renewed
 * first, so the API finds a valid one.
 */
export async function api(): Promise<OpenUpstreamClient> {
    const { Madauth } = await madauth();
    await Madauth.sessionReady();
    return new OpenUpstreamClient({ baseUrl: API_PATH, session: 'cookie' });
}

/** The API without waiting for a session: for what anyone may ask, signed in or not (an invitation's link). */
export const publicApi = (): OpenUpstreamClient => new OpenUpstreamClient({ baseUrl: API_PATH, session: 'cookie' });

/**
 * What to show for a refusal of the API. A 401 also has madAuth look at the
 * session, which signs the page out when it is gone.
 */
export const refused = (error: ApiError): string => {
    if (error.status === 401) {
        void sessionEnded();
        return 'Your session has ended. Sign in again.';
    }
    return error.status === 0 ? `The API could not be reached: ${error.message}` : error.message;
};
