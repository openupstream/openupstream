'use client';

import type { EnvironmentFields as Fields } from '../lib/environment';

/**
 * The Secrets a Service or Job names, as boxes to tick, and its Variables,
 * as names with values (decision 170). A Variable is not a credential, so
 * its value is typed here; a Secret's never is (decision 129).
 *
 * `available` are the names of the Project's Secrets. A name the definition
 * has that the Project has not is still shown, so it can be unticked.
 */
export function EnvironmentFields(props: { readonly value: Fields; readonly available: readonly string[]; readonly onChange: (value: Fields) => void }) {
    const { value, available, onChange } = props;
    const names = [...new Set([...available, ...value.secrets])].sort();
    const setRow = (at: number, change: Partial<{ name: string; value: string }>) =>
        onChange({ ...value, variables: value.variables.map((row, index) => (index === at ? { ...row, ...change } : row)) });
    return (
        <fieldset className="environment">
            <legend>Environment</legend>
            <div className="environment-secrets">
                <span>Secrets its containers get</span>
                {names.length === 0 ? (
                    <small>
                        The Project has no Secrets. Set one with <a href="/cli">oup secret set NAME</a>.
                    </small>
                ) : (
                    names.map((name) => (
                        <label key={name} className="tick">
                            <input
                                type="checkbox"
                                checked={value.secrets.includes(name)}
                                onChange={(event) => onChange({ ...value, secrets: event.target.checked ? [...value.secrets, name] : value.secrets.filter((secret) => secret !== name) })}
                            />
                            <code>{name}</code>
                        </label>
                    ))
                )}
            </div>
            <div className="environment-variables">
                <span>Variables: plain settings, shown to everyone who may read the Project</span>
                {value.variables.map((row, at) => (
                    <div key={at} className="variable">
                        <input aria-label="Variable name" value={row.name} placeholder="LOG_LEVEL" onChange={(event) => setRow(at, { name: event.target.value })} />
                        <input aria-label={`Value of ${row.name === '' ? 'the Variable' : row.name}`} value={row.value} placeholder="info" onChange={(event) => setRow(at, { value: event.target.value })} />
                        <button type="button" className="link danger" onClick={() => onChange({ ...value, variables: value.variables.filter((_, index) => index !== at) })}>
                            Remove
                        </button>
                    </div>
                ))}
                <button type="button" className="link" onClick={() => onChange({ ...value, variables: [...value.variables, { name: '', value: '' }] })}>
                    Add a Variable
                </button>
            </div>
        </fieldset>
    );
}
