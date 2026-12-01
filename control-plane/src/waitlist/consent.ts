/**
 * The waitlist's consent text and how long a confirmation link works, with
 * no imports: the website builds its waitlist form and privacy notice from
 * this file (ARCHITECTURE.md, decision 216), so the text a visitor ticks is
 * the one stored with their address.
 */

/** The consent the form asks for; a changed text gets a new version, which is stored with each address. */
export const CONSENT = {
    version: '2026-10-31',
    text: 'Send me an e-mail when the hosted openupstream service opens for sign-up. I can withdraw this at any time with the link in every e-mail.',
} as const;

/** How long a confirmation link works; an unconfirmed address is deleted after it. */
export const CONFIRM_WITHIN = '48 hours';
