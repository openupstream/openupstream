'use client';

import type { ApiResult, OpenUpstreamClient, Project } from '@openupstream/sdk';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { projectNameProblem, projectsOf } from '../lib/projects';
import { api, refused } from '../lib/session';
import { useAccounts } from './accounts';

/** The Projects of the Account shown (the header names it); the first visit creates an Account (decision 62). */
export function Projects() {
    const accounts = useAccounts();
    const [loaded, setLoaded] = useState<readonly Project[] | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);

    const refresh = useCallback(async () => {
        const result = await (await api()).listProjects();
        setProblem(result.ok ? undefined : refused(result.error));
        if (result.ok) {
            setLoaded(result.value);
        }
    }, []);
    useEffect(() => void refresh(), [refresh]);

    /** Runs a change, then loads again; a refusal is shown instead. */
    const change = async (run: (client: OpenUpstreamClient) => Promise<ApiResult<unknown>>): Promise<boolean> => {
        const result = await run(await api());
        if (!result.ok) {
            setProblem(refused(result.error));
            return false;
        }
        // The Accounts too: one was created, or a Hold has gone since.
        await Promise.all([refresh(), accounts.refresh()]);
        return true;
    };

    const failed = problem ?? accounts.problem;
    if (loaded === undefined || accounts.accounts === undefined) {
        return failed === undefined ? <p aria-busy="true">Loading…</p> : <p role="alert">{failed}</p>;
    }
    const account = accounts.shown;
    if (account === undefined) {
        return (
            <section>
                {failed !== undefined && <p role="alert">{failed}</p>}
                <h1>Create your Account</h1>
                <p>An Account pays for its Projects and receives one invoice. You become its first Member.</p>
                <NameForm label="Account name" placeholder="Your name or company" submit="Create Account" onSubmit={(name) => change((client) => client.createAccount({ name }))} />
            </section>
        );
    }
    const projects = projectsOf(account, loaded);
    return (
        <section>
            <h1>Projects</h1>
            {failed !== undefined && <p role="alert">{failed}</p>}
            {account.holds.length > 0 && (
                <p className="notice">
                    The Account {account.name} cannot create Resources yet ({account.holds.join(', ')}). Projects are free and can be created now.
                </p>
            )}
            {account.role === null && <p className="notice">You have no role in the Account {account.name}: you see the Projects with Databases you were given access to.</p>}
            {projects.length === 0 ? (
                <p>No Projects yet. A Project holds the Databases, Buckets and Services of one environment, e.g. staging or production.</p>
            ) : (
                <ul className="projects">
                    {projects.map((project) => (
                        <li key={project.id}>
                            <span>
                                <a href={`/project?id=${project.id}`}>
                                    <strong>{project.name}</strong>
                                </a>
                                <small>created {new Date(project.createdAt).toLocaleDateString()}</small>
                            </span>
                            {account.role !== null && (
                                <button
                                    type="button"
                                    className="link danger"
                                    onClick={() => {
                                        if (window.confirm(`Delete the Project ${project.name} and everything in it? This cannot be undone.`)) {
                                            void change((client) => client.deleteProject(project.id));
                                        }
                                    }}
                                >
                                    Delete
                                </button>
                            )}
                        </li>
                    ))}
                </ul>
            )}
            {account.role !== null && (
                <NameForm
                    // A form per Account: a name typed for one is not left for the next one chosen.
                    key={account.id}
                    label="New Project"
                    placeholder="production"
                    submit="Create Project"
                    check={(name) => projectNameProblem(name, projects)}
                    onSubmit={(name) => change((client) => client.createProject({ accountId: account.id, name }))}
                />
            )}
        </section>
    );
}

/** One text field and a button; cleared once `onSubmit` succeeded. */
function NameForm(props: {
    readonly label: string;
    readonly placeholder: string;
    readonly submit: string;
    readonly check?: (name: string) => string | undefined;
    readonly onSubmit: (name: string) => Promise<boolean>;
}) {
    const [name, setName] = useState('');
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [busy, setBusy] = useState(false);
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        const trimmed = name.trim();
        const found = trimmed === '' ? 'Enter a name.' : props.check?.(trimmed);
        setProblem(found);
        if (found !== undefined) {
            return;
        }
        setBusy(true);
        const done = await props.onSubmit(trimmed);
        setBusy(false);
        if (done) {
            setName('');
        }
    };
    return (
        <form onSubmit={(event) => void submit(event)}>
            <label>
                {props.label}
                <input value={name} placeholder={props.placeholder} maxLength={200} onChange={(event) => {
                        setName(event.target.value);
                        setProblem(undefined);
                    }} aria-invalid={problem !== undefined} />
            </label>
            <button type="submit" disabled={busy}>
                {props.submit}
            </button>
            {problem !== undefined && <small role="alert">{problem}</small>}
        </form>
    );
}
