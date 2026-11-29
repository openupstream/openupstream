'use client';

import type { NamedDatabase } from '@openupstream/sdk';
import { type DatabaseChoice, choiceOf, madeFirst, withChoice } from '../lib/named-databases';

/**
 * The Databases a Service or Job reaches (decision 173): for each of the
 * Project's, not at all, with a Postgres role of its own, or as the
 * Database's owner. The first one named is the one `DATABASE_URL` points
 * at.
 *
 * `available` are the names of the Project's Databases. A name the
 * definition has that the Project has not is still shown, so it can be
 * taken out.
 */
export function DatabasesFields(props: { readonly value: readonly NamedDatabase[]; readonly available: readonly string[]; readonly onChange: (value: NamedDatabase[]) => void }) {
    const { value, available, onChange } = props;
    const names = [...new Set([...available, ...value.map((database) => database.name)])];
    return (
        <fieldset className="environment">
            <legend>Databases</legend>
            {names.length === 0 ? (
                <small>The Project has no Databases. Without one, its containers get no DATABASE_URL.</small>
            ) : (
                <>
                    <span>
                        Its containers reach only the Databases chosen here. With a role of its own it can connect and nothing else, until the Database&apos;s owner grants the
                        role rights in SQL; as the owner it can change the schema, which is for a migration Job.
                    </span>
                    {names.map((name) => {
                        const choice = choiceOf(value, name);
                        return (
                            <div key={name} className="named-database">
                                <label>
                                    <code>{name}</code>
                                    <select aria-label={`How it reaches the Database ${name}`} value={choice} onChange={(event) => onChange(withChoice(value, name, event.target.value as DatabaseChoice))}>
                                        <option value="">Not reached</option>
                                        <option value="own">With a role of its own</option>
                                        <option value="owner">As the owner</option>
                                    </select>
                                </label>
                                {choice !== '' &&
                                    value.length > 1 &&
                                    (value[0]?.name === name ? (
                                        <small>DATABASE_URL points at this one</small>
                                    ) : (
                                        <button type="button" className="link" onClick={() => onChange(madeFirst(value, name))}>
                                            Make it the one DATABASE_URL points at
                                        </button>
                                    ))}
                            </div>
                        );
                    })}
                </>
            )}
        </fieldset>
    );
}
