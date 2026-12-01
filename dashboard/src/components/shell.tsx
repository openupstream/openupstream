'use client';

import type { MadauthUser } from '@madauth/web';
import { usePathname } from 'next/navigation';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { MEMBER_PAGES, isCurrentPage } from '../lib/accounts';
import { KEK_TASK_PAGE } from '../lib/kek-task';
import { isAdmin } from '../lib/nodes';
import { type User, manageApiKeys, manageSignInMethods, manageSignInProviders, signIn, signOut, useUser } from '../lib/session';
import { AccountsProvider, useAccounts } from './accounts';
import { KekTaskNotice } from './kek-task';
import { LegalFooter } from './legal';

/** A menu item, marked while its page, or one below it, is shown. */
function PageLink({ href, children }: { readonly href: string; readonly children: ReactNode }) {
    const pathname = usePathname();
    return (
        <a href={href} aria-current={isCurrentPage(pathname, href) ? 'page' : undefined}>
            {children}
        </a>
    );
}

/**
 * Which Account the pages show: its name, and a choice only for a Member of
 * several. A Project belongs to one Account, so choosing another on a
 * Project's page goes to that Account's Projects.
 */
function AccountChoice() {
    const { accounts, shown, choose } = useAccounts();
    const pathname = usePathname();
    if (accounts === undefined || shown === undefined) {
        return null;
    }
    return accounts.length === 1 ? (
        <span className="account">{shown.name}</span>
    ) : (
        <select
            className="account"
            aria-label="Account"
            value={shown.id}
            onChange={(event) => {
                choose(event.target.value);
                if (isCurrentPage(pathname, '/') && pathname !== '/') {
                    window.location.assign('/');
                }
            }}
        >
            {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                    {account.name}
                </option>
            ))}
        </select>
    );
}

/** Who is signed in, and behind it what is theirs alone: their sign-in methods, API keys, deleting their login and the sign-out. */
function UserMenu({ user }: { readonly user: MadauthUser }) {
    const [open, setOpen] = useState(false);
    const menu = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const closeOutside = (event: MouseEvent) => {
            if (event.target instanceof Node && menu.current?.contains(event.target) !== true) {
                setOpen(false);
            }
        };
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setOpen(false);
            }
        };
        document.addEventListener('click', closeOutside);
        document.addEventListener('keydown', closeOnEscape);
        return () => {
            document.removeEventListener('click', closeOutside);
            document.removeEventListener('keydown', closeOnEscape);
        };
    }, [open]);
    const pick = (run: () => Promise<unknown>) => () => {
        setOpen(false);
        void run();
    };
    return (
        <div className="user-menu" ref={menu}>
            <button type="button" className="link" aria-expanded={open} aria-controls={open ? 'user-menu-items' : undefined} onClick={() => setOpen(!open)}>
                {user.email ?? user.name ?? user.id} <span aria-hidden="true">▾</span>
            </button>
            {open && (
                <div id="user-menu-items">
                    <button type="button" className="link" onClick={pick(manageSignInMethods)}>
                        Sign-in methods
                    </button>
                    <button type="button" className="link" onClick={pick(manageApiKeys)}>
                        API keys
                    </button>
                    <a className="link" href="/delete-login" onClick={() => setOpen(false)}>
                        Delete my login
                    </a>
                    <button type="button" className="link" onClick={pick(signOut)}>
                        Sign out
                    </button>
                </div>
            )}
        </div>
    );
}

/**
 * The brand and the Account shown, the Member's pages, the operator's pages
 * under a label of their own (madAuth's admins only), and the user's menu.
 */
function Header({ user }: { readonly user: User }) {
    return (
        <header>
            <div className="header-part">
                <a className="brand" href="/">
                    openupstream
                </a>
                {user != null && <AccountChoice />}
                <nav aria-label="Main">
                    {user != null &&
                        MEMBER_PAGES.map((page) => (
                            <PageLink key={page.href} href={page.href}>
                                {page.label}
                            </PageLink>
                        ))}
                    <PageLink href="/cli">CLI</PageLink>
                </nav>
            </div>
            {user != null && (
                <div className="header-part">
                    {isAdmin(user.claims) && (
                        <nav aria-label="Admin" className="admin">
                            <span>Admin</span>
                            <PageLink href="/nodes">Sites &amp; nodes</PageLink>
                            <PageLink href="/platform">Platform</PageLink>
                            <button type="button" className="link" onClick={() => void manageSignInProviders()}>
                                Sign-in providers
                            </button>
                        </nav>
                    )}
                    <UserMenu user={user} />
                </div>
            )}
        </header>
    );
}

/** The header and the sign-in: `children` is what a signed-in Member sees. */
export function Shell({ children }: { readonly children: (user: MadauthUser) => ReactNode }) {
    const { user, problem } = useUser();
    const pathname = usePathname();
    return (
        // A key per user: another sign-in starts without the Accounts of the one before.
        <AccountsProvider key={user?.id ?? ''} userId={user?.id}>
            <Header user={user} />
            <main>
                {problem !== undefined ? (
                    <p role="alert">{problem}</p>
                ) : user === undefined ? (
                    <p aria-busy="true">Loading…</p>
                ) : user === null ? (
                    <section className="welcome">
                        <h1>Open source cloud infrastructure</h1>
                        <p>Sign in, or create your account, to set up Projects with Postgres, object storage, static sites and containers.</p>
                        <button type="button" onClick={() => void signIn()}>
                            Sign in or sign up
                        </button>
                    </section>
                ) : (
                    <>
                        {isAdmin(user.claims) && pathname !== KEK_TASK_PAGE && <KekTaskNotice key={pathname} />}
                        {children(user)}
                    </>
                )}
            </main>
            <LegalFooter />
        </AccountsProvider>
    );
}

/** The header around a page anyone may read, signed in or not. */
export function OpenShell({ children }: { readonly children: ReactNode }) {
    const { user } = useUser();
    return (
        <AccountsProvider key={user?.id ?? ''} userId={user?.id}>
            <Header user={user} />
            <main>{children}</main>
            <LegalFooter />
        </AccountsProvider>
    );
}
