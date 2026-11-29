/**
 * The Secrets a Service or Job names and its Variables, from the flags of
 * `oup service deploy` and `oup job deploy` (ARCHITECTURE.md, decision 170).
 *
 * `--secret`, `--env` and `--env-file` state a whole list: what they give
 * replaces what the definition has, and `--no-secrets` and `--no-env`
 * empty one. `--add-secret`, `--remove-secret`, `--set-env` and
 * `--unset-env` change single entries and leave the rest. Without any of
 * them a list stays as it is. Pure: the files are read by the caller.
 *
 * The Databases it reaches (decision 173) work the same: `--database
 * main` (as a role of its own) or `--database main:owner` state the list,
 * `--no-databases` empties it, `--add-database` and `--remove-database`
 * change one entry.
 */
import { DEFINITION_DATABASE_ACCESS, type DefinitionDatabaseAccess, type NamedDatabase } from '@openupstream/sdk';
import { type Result, err, ok } from './result.js';

export interface EnvironmentFlags {
    readonly secret?: readonly string[] | undefined;
    readonly 'no-secrets'?: boolean | undefined;
    readonly 'add-secret'?: readonly string[] | undefined;
    readonly 'remove-secret'?: readonly string[] | undefined;
    readonly env?: readonly string[] | undefined;
    readonly 'env-file'?: readonly string[] | undefined;
    readonly 'no-env'?: boolean | undefined;
    readonly 'set-env'?: readonly string[] | undefined;
    readonly 'unset-env'?: readonly string[] | undefined;
    readonly database?: readonly string[] | undefined;
    readonly 'no-databases'?: boolean | undefined;
    readonly 'add-database'?: readonly string[] | undefined;
    readonly 'remove-database'?: readonly string[] | undefined;
}

/** The flags as `parseArgs` options. */
export const ENVIRONMENT_OPTIONS = {
    secret: { type: 'string', multiple: true },
    'no-secrets': { type: 'boolean' },
    'add-secret': { type: 'string', multiple: true },
    'remove-secret': { type: 'string', multiple: true },
    env: { type: 'string', multiple: true },
    'env-file': { type: 'string', multiple: true },
    'no-env': { type: 'boolean' },
    'set-env': { type: 'string', multiple: true },
    'unset-env': { type: 'string', multiple: true },
    database: { type: 'string', multiple: true },
    'no-databases': { type: 'boolean' },
    'add-database': { type: 'string', multiple: true },
    'remove-database': { type: 'string', multiple: true },
} as const;

export const ENVIRONMENT_FLAGS = Object.keys(ENVIRONMENT_OPTIONS) as (keyof EnvironmentFlags)[];

export interface Environment {
    readonly secrets: readonly string[];
    readonly variables: Readonly<Record<string, string>>;
    readonly databases: readonly NamedDatabase[];
}

/** What a deploy asks for; a list left out stays as the definition has it. */
export interface DesiredEnvironment {
    readonly secrets?: string[];
    readonly variables?: Record<string, string>;
    readonly databases?: NamedDatabase[];
}

/** `main` or `main:owner` as a Database to name; `own`, a role of the definition's own, when no access is given. */
export function parseNamedDatabase(text: string, flag: string): Result<NamedDatabase, string> {
    const [name = '', access, ...more] = text.split(':');
    if (name === '' || more.length > 0) {
        return err(`${flag} takes <database> or <database>:owner, not ${text}`);
    }
    if (access !== undefined && !(DEFINITION_DATABASE_ACCESS as readonly string[]).includes(access)) {
        return err(`${flag} ${text}: the access is ${DEFINITION_DATABASE_ACCESS.join(' or ')}`);
    }
    return ok({ name, access: (access as DefinitionDatabaseAccess | undefined) ?? 'own' });
}

/** The Databases the flags ask for, given what the definition names; undefined: as it is. */
export function desiredDatabases(existing: readonly NamedDatabase[] | undefined, flags: EnvironmentFlags): Result<NamedDatabase[] | undefined, string> {
    const whole = given(flags.database) || flags['no-databases'] === true;
    const single = given(flags['add-database']) || given(flags['remove-database']);
    if (given(flags.database) && flags['no-databases'] === true) {
        return err('--database and --no-databases exclude each other');
    }
    if (whole && single) {
        return err('--database and --no-databases state the whole list; --add-database and --remove-database change one entry: use one kind');
    }
    if (!whole && !single) {
        return ok(undefined);
    }
    const parsed: NamedDatabase[] = [];
    for (const text of (whole ? flags.database : flags['add-database']) ?? []) {
        const database = parseNamedDatabase(text, whole ? '--database' : '--add-database');
        if (!database.ok) {
            return database;
        }
        parsed.push(database.value);
    }
    const twice = parsed.find((database, at) => parsed.findIndex((other) => other.name === database.name) !== at);
    if (twice !== undefined) {
        return err(`the Database ${twice.name} is named twice`);
    }
    if (whole) {
        return ok(parsed);
    }
    const had = existing ?? [];
    const removed = flags['remove-database'] ?? [];
    const both = parsed.find((database) => removed.includes(database.name));
    if (both !== undefined) {
        return err(`--add-database and --remove-database both name ${both.name}`);
    }
    const missing = removed.find((name) => !had.some((database) => database.name === name));
    if (missing !== undefined) {
        return err(`--remove-database ${missing}: it does not name that Database`);
    }
    // One that is named already keeps its place and takes the access given now.
    const kept = had.filter((database) => !removed.includes(database.name)).map((database) => parsed.find((added) => added.name === database.name) ?? database);
    return ok([...kept, ...parsed.filter((added) => !had.some((database) => database.name === added.name))]);
}

/** `NAME=value` as a pair; the value is everything after the first `=`. */
const pairOf = (text: string, flag: string): Result<[string, string], string> => {
    const at = text.indexOf('=');
    return at < 1 ? err(`${flag} takes NAME=value, not ${text}`) : ok([text.slice(0, at), text.slice(at + 1)]);
};

const pairsOf = (texts: readonly string[], flag: string): Result<[string, string][], string> => {
    const pairs: [string, string][] = [];
    for (const text of texts) {
        const pair = pairOf(text, flag);
        if (!pair.ok) {
            return pair;
        }
        pairs.push(pair.value);
    }
    return ok(pairs);
};

/**
 * The Variables of an env file: one `NAME=value` per line. Empty lines and
 * lines starting with `#` are skipped, `export ` in front of a name is
 * dropped, and a value in a pair of single or double quotes loses them.
 * Nothing else is interpreted: no `$NAME`, no escapes, no comment after a
 * value.
 */
export function parseEnvFile(text: string, path: string): Result<[string, string][], string> {
    const pairs: [string, string][] = [];
    // Without the byte order mark some editors put in front, which would become part of the first name.
    for (const [index, raw] of text.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
        const line = raw.trim();
        if (line === '' || line.startsWith('#')) {
            continue;
        }
        const pair = pairOf(line.replace(/^export\s+/, ''), `${path}, line ${index + 1}:`);
        if (!pair.ok) {
            return err(`${path}, line ${index + 1}: expected NAME=value`);
        }
        const [name, value] = [pair.value[0].trim(), pair.value[1].trim()];
        const quoted = value.length >= 2 && (value.startsWith('"') || value.startsWith("'")) && value.endsWith(value.charAt(0));
        pairs.push([name, quoted ? value.slice(1, -1) : value]);
    }
    return ok(pairs);
}

const given = (flag: readonly string[] | undefined): flag is readonly string[] => flag !== undefined && flag.length > 0;

/**
 * The lists the flags ask for, given what the definition has (`undefined`:
 * a new one). `files` are the contents of the `--env-file`s, in order.
 */
export function desiredEnvironment(existing: Environment | undefined, flags: EnvironmentFlags, files: readonly { readonly path: string; readonly text: string }[]): Result<DesiredEnvironment, string> {
    const whole = { secrets: given(flags.secret) || flags['no-secrets'] === true, variables: given(flags.env) || files.length > 0 || flags['no-env'] === true };
    const single = { secrets: given(flags['add-secret']) || given(flags['remove-secret']), variables: given(flags['set-env']) || given(flags['unset-env']) };
    if (given(flags.secret) && flags['no-secrets'] === true) {
        return err('--secret and --no-secrets exclude each other');
    }
    if ((given(flags.env) || files.length > 0) && flags['no-env'] === true) {
        return err('--env and --env-file exclude --no-env');
    }
    if (whole.secrets && single.secrets) {
        return err('--secret and --no-secrets state the whole list; --add-secret and --remove-secret change one entry: use one kind');
    }
    if (whole.variables && single.variables) {
        return err('--env, --env-file and --no-env state all Variables; --set-env and --unset-env change one: use one kind');
    }
    const secrets = ((): Result<string[] | undefined, string> => {
        if (whole.secrets) {
            return ok([...new Set(flags.secret ?? [])]);
        }
        if (!single.secrets) {
            return ok(undefined);
        }
        const had = existing?.secrets ?? [];
        const both = (flags['add-secret'] ?? []).find((name) => (flags['remove-secret'] ?? []).includes(name));
        if (both !== undefined) {
            return err(`--add-secret and --remove-secret both name ${both}`);
        }
        const missing = (flags['remove-secret'] ?? []).find((name) => !had.includes(name));
        if (missing !== undefined) {
            return err(`--remove-secret ${missing}: it does not name that Secret`);
        }
        const removed = new Set(flags['remove-secret'] ?? []);
        return ok([...new Set([...had, ...(flags['add-secret'] ?? [])])].filter((name) => !removed.has(name)));
    })();
    if (!secrets.ok) {
        return secrets;
    }
    const variables = ((): Result<Record<string, string> | undefined, string> => {
        if (whole.variables) {
            const fromFiles: [string, string][] = [];
            for (const file of files) {
                const parsed = parseEnvFile(file.text, file.path);
                if (!parsed.ok) {
                    return parsed;
                }
                fromFiles.push(...parsed.value);
            }
            const fromFlags = pairsOf(flags.env ?? [], '--env');
            // A flag wins over a file, a later file over an earlier one.
            return fromFlags.ok ? ok(Object.fromEntries([...fromFiles, ...fromFlags.value])) : fromFlags;
        }
        if (!single.variables) {
            return ok(undefined);
        }
        const had = existing?.variables ?? {};
        const missing = (flags['unset-env'] ?? []).find((name) => !Object.hasOwn(had, name));
        if (missing !== undefined) {
            return err(`--unset-env ${missing}: it has no Variable of that name`);
        }
        const set = pairsOf(flags['set-env'] ?? [], '--set-env');
        if (!set.ok) {
            return set;
        }
        const both = set.value.find(([name]) => (flags['unset-env'] ?? []).includes(name));
        if (both !== undefined) {
            return err(`--set-env and --unset-env both name ${both[0]}`);
        }
        const unset = new Set(flags['unset-env'] ?? []);
        return ok(Object.fromEntries([...Object.entries(had), ...set.value].filter(([name]) => !unset.has(name))));
    })();
    if (!variables.ok) {
        return variables;
    }
    const databases = desiredDatabases(existing?.databases, flags);
    if (!databases.ok) {
        return databases;
    }
    return ok({
        ...(secrets.value === undefined ? {} : { secrets: secrets.value }),
        ...(variables.value === undefined ? {} : { variables: variables.value }),
        ...(databases.value === undefined ? {} : { databases: databases.value }),
    });
}

const sorted = (names: readonly string[]): string[] => [...names].sort();
const sameSecrets = (a: readonly string[], b: readonly string[]): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const sameVariables = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean =>
    JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** The part of a change that the desired lists make: only a list that differs from what the definition has. */
export const environmentChange = (existing: Environment, desired: DesiredEnvironment): DesiredEnvironment => ({
    ...(desired.secrets === undefined || sameSecrets(existing.secrets, desired.secrets) ? {} : { secrets: desired.secrets }),
    ...(desired.variables === undefined || sameVariables(existing.variables, desired.variables) ? {} : { variables: desired.variables }),
    // The order counts: the first one's URL is DATABASE_URL.
    ...(desired.databases === undefined || JSON.stringify(existing.databases) === JSON.stringify(desired.databases) ? {} : { databases: desired.databases }),
});

/**
 * The names a change takes away from a definition, for `oup` to print:
 * stating a whole list is an easy way to drop the entries not repeated.
 */
export const removedNames = (
    existing: Environment | undefined,
    change: {
        readonly secrets?: readonly string[] | undefined;
        readonly variables?: Readonly<Record<string, string>> | undefined;
        readonly databases?: readonly { readonly name: string }[] | undefined;
    },
): { readonly secrets: string[]; readonly variables: string[]; readonly databases: string[] } => ({
    secrets: change.secrets === undefined ? [] : (existing?.secrets ?? []).filter((name) => !change.secrets?.includes(name)),
    variables: change.variables === undefined ? [] : Object.keys(existing?.variables ?? {}).filter((name) => !Object.hasOwn(change.variables ?? {}, name)),
    databases:
        change.databases === undefined
            ? []
            : (existing?.databases ?? []).map((database) => database.name).filter((name) => !change.databases?.some((database) => database.name === name)),
});
