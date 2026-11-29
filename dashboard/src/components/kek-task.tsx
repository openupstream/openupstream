'use client';

import type { KeyEncryptionKeyCopy, KeyEncryptionKeyTask } from '@openupstream/sdk';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { KEK_TASK_PAGE, KEK_TASK_REASON, kekCopyText, kekSavedLine, looksLikeSha256 } from '../lib/kek-task';
import { api, refused } from '../lib/session';

/** The task as the API has it now, or why it could not be read; `read` asks again. */
function useKekTask() {
    const [task, setTask] = useState<KeyEncryptionKeyTask | undefined>(undefined);
    const [unread, setUnread] = useState<string | undefined>(undefined);
    const read = useCallback(async () => {
        const result = await (await api()).getKeyEncryptionKeyTask();
        setUnread(result.ok ? undefined : refused(result.error));
        if (result.ok) {
            setTask(result.value);
        }
    }, []);
    useEffect(() => {
        // The import of madAuth failing is the page's own problem, shown by the shell.
        read().catch(() => undefined);
    }, [read]);
    return { task, unread, setTask, read };
}

/** One line on every other page of an admin, while the task is open. */
export function KekTaskNotice() {
    const { task } = useKekTask();
    if (task === undefined || task.saved !== null) {
        return null;
    }
    return (
        <p className="notice">
            <strong>To do:</strong> save the key-encryption key. Without it, a lost cluster cannot be restored. <a href={KEK_TASK_PAGE}>Open the task</a>
        </p>
    );
}

/** A value to read and to copy. */
function Copyable({ label, value, copied }: { readonly label: string; readonly value: string; readonly copied?: string }) {
    const [done, setDone] = useState(false);
    const [refusal, setRefusal] = useState(false);
    // The browser may refuse the clipboard: then the text is selected by hand.
    const copy = () =>
        navigator.clipboard.writeText(copied ?? value).then(
            () => setDone(true),
            () => setRefusal(true),
        );
    return (
        <p>
            {label}
            <br />
            <code>{value}</code>{' '}
            <button type="button" className="link" onClick={() => void copy()}>
                {done ? 'Copied' : 'Copy'}
            </button>
            {refusal && <small> The browser did not allow copying: select the text instead.</small>}
        </p>
    );
}

/**
 * The task "save the key-encryption key" on the Platform page (decision
 * 180): why, the key with its SHA-256 once asked for, and the confirmation
 * with that SHA-256. Done, it is one line saying who saved the key.
 */
export function KekTask() {
    const { task, unread, setTask, read } = useKekTask();
    const [copy, setCopy] = useState<KeyEncryptionKeyCopy | undefined>(undefined);
    const [sha256, setSha256] = useState('');
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [busy, setBusy] = useState(false);

    const show = useCallback(async () => {
        setBusy(true);
        const result = await (await api()).copyKeyEncryptionKey();
        setBusy(false);
        setProblem(result.ok ? undefined : refused(result.error));
        if (result.ok) {
            setCopy(result.value);
        } else {
            // Refused because another admin has confirmed meanwhile: the task says so.
            await read();
        }
    }, [read]);
    const confirm = async (event: FormEvent) => {
        event.preventDefault();
        if (!looksLikeSha256(sha256)) {
            setProblem('That is not a SHA-256: it has 64 characters, 0 to 9 and a to f.');
            return;
        }
        setBusy(true);
        const result = await (await api()).confirmKeyEncryptionKeySaved(sha256);
        setBusy(false);
        setProblem(result.ok ? undefined : refused(result.error));
        if (result.ok) {
            // The key leaves the page with the task.
            setCopy(undefined);
            setTask(result.value);
        }
    };

    if (task === undefined) {
        return unread === undefined ? null : <p role="alert">Whether the key-encryption key is saved could not be read: {unread}</p>;
    }
    if (task.saved !== null) {
        return (
            <p>
                <small>{kekSavedLine(task)} It is shown no more.</small>
            </p>
        );
    }
    return (
        <section className="notice" aria-labelledby="kek-task">
            <h2 id="kek-task">To do: save the key-encryption key</h2>
            <p>{KEK_TASK_REASON}</p>
            {copy === undefined ? (
                <>
                    <p>
                        Have your password manager open. The key is shown here until one admin confirms having saved it, and never again after
                        that.
                    </p>
                    <button type="button" disabled={busy} onClick={() => void show()}>
                        Show the key
                    </button>
                </>
            ) : (
                <>
                    <ol>
                        <li>
                            Save this as a new entry in your password manager, named after this installation. Do not save it in a file on
                            this computer or in the backup bucket.
                            <Copyable label={`Key ${copy.id}`} value={copy.key} copied={kekCopyText(copy)} />
                        </li>
                        <li>
                            Save its SHA-256 in the same entry. It lets you check the copy later without showing the key.
                            <Copyable label="SHA-256" value={copy.sha256} />
                        </li>
                        <li>Enter the SHA-256 below to confirm. A second admin should hold a copy too.</li>
                    </ol>
                    <form onSubmit={(event) => void confirm(event)}>
                        <label>
                            SHA-256 of the key you saved
                            <input
                                value={sha256}
                                onChange={(event) => setSha256(event.target.value)}
                                autoComplete="off"
                                spellCheck={false}
                                aria-invalid={problem !== undefined}
                                required
                            />
                        </label>
                        <button type="submit" disabled={busy}>
                            I have saved the key
                        </button>
                    </form>
                </>
            )}
            {problem !== undefined && <p role="alert">{problem}</p>}
        </section>
    );
}
