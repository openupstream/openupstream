/** `oup secret`: what its lines say (ARCHITECTURE.md, decision 170). */
import type { Secret } from '@openupstream/sdk';

const users = (secret: Pick<Secret, 'usedBy'>): string => secret.usedBy.map((user) => `${user.kind} ${user.name}`).join(', ');

/** One line per Secret: its name, when it last changed, and the Services and Jobs that name it. */
export const formatSecrets = (secrets: readonly Secret[]): string[] =>
    secrets.map((secret) => `${secret.name.padEnd(32)} ${secret.updatedAt}  ${secret.usedBy.length === 0 ? 'unused' : users(secret)}`);

/** What setting a Secret did: only the Services that name it restart, and none gets one that nothing names. */
export function secretSetMessage(secret: Secret, project: string): string {
    const services = secret.usedBy.filter((user) => user.kind === 'service').map((user) => user.name);
    if (secret.usedBy.length === 0) {
        return `Set ${secret.name} in ${project}. No Service or Job names it yet: deploy one with --secret ${secret.name} (or --add-secret) to hand it the value.`;
    }
    const restarting = services.length === 0 ? "the Jobs that name it read it at their next run" : `${services.join(', ')} ${services.length === 1 ? 'restarts' : 'restart'} with it`;
    return `Set ${secret.name} in ${project}; ${restarting}.`;
}
