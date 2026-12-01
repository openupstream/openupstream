'use client';

import type { LegalPages } from '@openupstream/sdk';
import { useEffect, useState } from 'react';
import { publicApi } from '../lib/session';

/**
 * Asked once per page while the answer is definite (the links, or 404 for an
 * installation without a website): they don't change while it is open. A
 * failure is asked again by the next page that mounts.
 */
let asked: Promise<LegalPages | undefined> | undefined;
const legalPages = (): Promise<LegalPages | undefined> =>
    (asked ??= publicApi()
        .legalPages()
        .then((result) => {
            if (!result.ok && result.error.status !== 404) {
                asked = undefined;
            }
            return result.ok ? result.value : undefined;
        }));

/**
 * The installation's privacy notice and Impressum on its website (decision
 * 226); undefined while asked, and on an installation that names no website.
 */
export function useLegalPages(): LegalPages | undefined {
    const [pages, setPages] = useState<LegalPages | undefined>(undefined);
    useEffect(() => {
        let current = true;
        void legalPages().then((found) => {
            if (current) {
                setPages(found);
            }
        });
        return () => {
            current = false;
        };
    }, []);
    return pages;
}

/** The footer of every page, signed in or not: the privacy notice and the Impressum. */
export function LegalFooter() {
    const pages = useLegalPages();
    return pages === undefined ? null : (
        <footer className="legal">
            <a href={pages.privacyUrl}>Privacy notice</a>
            <a href={pages.imprintUrl}>Imprint</a>
        </footer>
    );
}
