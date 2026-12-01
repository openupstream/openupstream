/**
 * The e-mail to an Account's owners before one of its tokens expires
 * (decision 214): plain text, naming the token, the Account and the day,
 * with the command that gives it a new secret and expiry.
 */
import type { Message } from '../mail.js';
import type { ExpiringToken } from './tokens.js';

export const tokenExpiryMessage = (token: Pick<ExpiringToken, 'name' | 'accountName' | 'expiresAt'>, platformDomain: string): Message => ({
    subject: `The Account token ${token.name} of ${token.accountName} expires on ${token.expiresAt.toISOString().slice(0, 10)}`,
    text: [
        `The Account token ${token.name} of the Account ${token.accountName} on ${platformDomain} expires on ${token.expiresAt.toUTCString()}.`,
        'Whatever uses it, such as CI or a BI tool, is refused from then on.',
        '',
        'To keep it working, an owner gives it a new secret and expiry, and puts the new secret where the old one is used:',
        `    oup token roll ${token.name} --expires 90d`,
        'The old secret keeps working for 24 hours after the roll. If the token is not needed any more, nothing needs doing.',
        '',
        'You get this e-mail as an owner of the Account.',
    ].join('\n'),
});
