'use client';

import type { Account } from '@openupstream/sdk';
import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { CHOSEN_ACCOUNT_KEY, shownAccount, storageOf } from '../lib/accounts';
import { api, refused } from '../lib/session';

/** The signed-in Member's Accounts and the one the pages show. */
export type Accounts = {
    /** `undefined` until the API has answered, or while nobody is signed in. */
    readonly accounts: readonly Account[] | undefined;
    /** The Account shown; undefined while loading and for a Member without one. */
    readonly shown: Account | undefined;
    readonly problem: string | undefined;
    /** Shows another Account, and remembers it in this browser. */
    readonly choose: (accountId: string) => void;
    /** Asks the API again, e.g. after an Account was created. */
    readonly refresh: () => Promise<void>;
};

const AccountsContext = createContext<Accounts>({
    accounts: undefined,
    shown: undefined,
    problem: undefined,
    choose: () => undefined,
    refresh: async () => undefined,
});

export const useAccounts = (): Accounts => useContext(AccountsContext);

/**
 * Loads the Accounts of the Member `userId` (nobody: nothing is asked) for
 * the header and the pages below it. Which one is shown is kept in the
 * browser's storage, where there is one: a preference of this browser, not
 * of the Member.
 */
export function AccountsProvider({ userId, children }: { readonly userId: string | undefined; readonly children: ReactNode }) {
    const [accounts, setAccounts] = useState<readonly Account[] | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [chosen, setChosen] = useState<string | null>(null);

    const refresh = useCallback(async () => {
        if (userId === undefined) {
            return;
        }
        const result = await (await api()).listAccounts();
        setProblem(result.ok ? undefined : refused(result.error));
        if (result.ok) {
            setAccounts(result.value);
        }
    }, [userId]);
    useEffect(() => {
        if (userId === undefined) {
            return;
        }
        // Without storage the first Account is shown, and a choice lasts until the page is left.
        setChosen(storageOf(() => window.localStorage)?.getItem(CHOSEN_ACCOUNT_KEY) ?? null);
        void refresh();
    }, [userId, refresh]);

    const choose = useCallback((accountId: string) => {
        storageOf(() => window.localStorage)?.setItem(CHOSEN_ACCOUNT_KEY, accountId);
        setChosen(accountId);
    }, []);

    const value = useMemo(
        () => ({ accounts, shown: accounts === undefined ? undefined : shownAccount(accounts, chosen), problem, choose, refresh }),
        [accounts, chosen, problem, choose, refresh],
    );
    return <AccountsContext.Provider value={value}>{children}</AccountsContext.Provider>;
}
