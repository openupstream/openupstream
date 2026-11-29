import type { KeyEncryptionKeyCopy, KeyEncryptionKeyTask } from '@openupstream/sdk';

/** Why the task exists, shown next to it (ARCHITECTURE.md, decision 180). */
export const KEK_TASK_REASON =
    'This key makes the control plane’s Database readable, and it is in no backup. ' +
    'If the cluster is lost and nobody saved the key, a restore reads no Secret and no Key: ' +
    'everything your customers encrypted with their Keys is lost for good.';

/** Where the page with the task is. */
export const KEK_TASK_PAGE = '/platform';

/**
 * What goes into the password manager: the two values of the Secret
 * `secrets-kek`, under their names, so a recovery can put them back
 * (docs/runbooks/recover-control-plane.md).
 */
export const kekCopyText = (copy: KeyEncryptionKeyCopy): string => `SECRETS_KEK_ID=${copy.id}\nSECRETS_KEK=${copy.key}\n`;

/** Who saved the key and when, for a task that is done. */
export const kekSavedLine = (task: KeyEncryptionKeyTask): string | undefined =>
    task.saved === null ? undefined : `The key-encryption key ${task.id} was saved by ${task.saved.by} on ${task.saved.at.slice(0, 10)}.`;

/** Whether what was typed can be a SHA-256 at all, before the API is asked. */
export const looksLikeSha256 = (text: string): boolean => /^[0-9a-f]{64}$/i.test(text.trim());
