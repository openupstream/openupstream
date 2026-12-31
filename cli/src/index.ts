#!/usr/bin/env node
/**
 * oup, the openupstream CLI.
 *
 *   oup login [--api <url>] [--no-browser]   sign in through the browser (device grant)
 *   oup logout
 *   oup project list | create <name> [--account <name|id>] [--link]
 *   oup link <project>                       this directory's Project (.openupstream.json)
 *   oup member list | role <email> owner|developer|none | remove <email> | leave [--account <name|id>]
 *   oup member invite <email> owner|developer | invitations | reinvite <email> | uninvite <email> [--account <name|id>]
 *   oup member grant <email> read|write|owner --database <name> | revoke <email> --database <name> [--project <name|id>]
 *   oup token list | create <name> --expires <days|date> [--developer] [--from <range>]… | role <name> developer|none | roll <name> --expires … | delete <name>
 *   oup token create <name> --github <owner/repo> | --gitlab <group/project> [--branch <b>] [--environment <e>] | trust <name> --github …
 *   oup token from <name> <range>… | anywhere
 *   oup token grant <name> read|write|owner --database <name> | revoke <name> --database <name> [--project <name|id>]
 *   oup pg list | show <name> | delete <name>
 *   oup pg create <name> [--memory <MB>] [--storage <GB>] [--site …]   waits until ready
 *   oup pg create <name> --server <server>   a new Database on an existing Postgres server
 *   oup pg restore <source> <name> [--time <RFC 3339>] …   a new Database as a copy of <source>
 *   oup pg resize <name> [--memory <MB>] [--storage <GB>]   storage only grows
 *   oup pg upgrade <name> <major>   its server to a newer Postgres major (decision 220)
 *   oup pg proxy <name> [--access read|write|owner] [--port <n>]   the Database on this machine
 *   oup pg server list | show <name> | resize <name> … | upgrade <name> <major> | delete <name> | restore <server> --name <new>   the Postgres servers (decision 189)
 *   oup service list | show <name> | delete <name>
 *   oup service deploy <name> --image <ref> [--port … | --no-port] …
 *   oup service logs <name> [--tail <n>] [-f] [--timestamps]
 *   oup job list | show <name> | runs <name> | delete <name>
 *   oup job deploy <name> --image <ref> [--schedule …] … [-- command…]
 *   oup job run <name> [--env NAME=value] [-- args…]   waits for the outcome
 *   oup job stop <name> <run>
 *   oup job logs <name> [<run>] [--tail <n>] [-f] [--timestamps]   the newest run by default
 *   oup function list | show <name> | delete <name>   Front Functions (decision 212)
 *   oup function deploy <name> <file.wasm> [--memory <MB>] [--cpu-ms <n>] [--timeout-ms <n>] [--concurrency <n>] [--origin <name>]… …
 *   oup function logs <name> [--tail <n>] [-f] [--timestamps]
 *   oup secret list | set <NAME> | delete <NAME>   a value is read from stdin
 *   oup key list | create <name> | show <name> | rotate <name> | delete <name> | restore <name>
 *   oup key grant <name> (--service <name> | --job <name>) --access encrypt|decrypt|both
 *   oup key revoke <name> (--service <name> | --job <name>)
 *   oup key log <name> [--limit <n>] [--json]   who encrypted and decrypted, kept 30 days
 *   oup bucket list | create <name> | show <name> | show-access-key <name> | export-env <name> [--file <path>] | delete <name>
 *   oup domain list | add <hostname> | verify <hostname> | point <hostname> | delete <hostname>
 *   oup dns list | add <domain> | show <domain> | verify <domain> | delete <domain>   DNS records kept here (decision 264)
 *   oup dns record list <domain> | add <name> <type> <value> [--ttl <s>] | set <name> <type> <value> | delete <name> <type> [<value>]
 *   oup dns import <domain> <file> | export <domain> | dnssec on|off|show <domain>
 *   oup mail domain list | add <domain> [--bounce <label>] | show <domain> | verify <domain> | delete <domain>
 *   oup mail grant <domain> (--service <name> | --job <name>) | revoke <domain> (--service <name> | --job <name>)
 *   oup mail status
 *   oup mail log [--limit <n>] [--message <id>] [--recipient <address>] [--type accepted|delivered|deferred|bounced|complained]
 *   oup mail suppression list | remove <address>
 *   oup mail webhook show | set <https url> | rotate | delete
 *   oup mail send --from <address> --to <address> --subject <text> (--text <text> | --text-file <path>) [--html-file <path>] [--attach <path>]
 *   oup route list | add <address> --bucket <name> [--spa] | add <address> --service <name> | add <address> --function <name> | delete <address>
 *   oup usage [--instances] [--json]   what the Project's Resources use now
 *   oup alerts [--json]   what only you can fix on the Project's Resources, firing now
 *   oup events [--service <name> | --job <name>] [--limit <n>] [--json]   what happened to the Services and Jobs, 30 days
 *   oup site deploy <dir> --bucket <name> [--keep] [--force]
 *   oup version
 *
 * Database, service, job, function, secret, key, bucket, domain, dns, mail, route, usage, alerts and events commands act on the linked Project; `--project`
 * or `OUP_PROJECT` names another.
 *
 * `OUP_API_KEY` (a madAuth API key or an Account token) replaces `oup login`, e.g. in CI, with
 * `OUP_API_URL` for another API than https://console.openupstream.com/api.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { S3Client } from '@aws-sdk/client-s3';
import {
    SITE_ID,
    CPU_BURSTS,
    type CpuBurst,
    SERVICE_ROLLOUTS,
    POSTGRES_VERSIONS,
    DEFAULT_POSTGRES_VERSION,
    type PostgresVersion,
    type ServiceRollout,
    DEFAULT_API_URL,
    type Account,
    type ApiResult,
    type DatabaseAccess,
    type Bucket,
    type FunctionResource,
    type BucketDetails,
    type Key,
    DNS_RECORD_TYPES,
    type DnsRecord,
    type DnsZone,
    type Domain,
    type JobDetails,
    type LogEntry,
    OpenUpstreamClient,
    type Project,
    type RegistryAuth,
    type Route,
    SDK_VERSION,
    type ServiceDetails,
    type Site,
    cliLogin,
    MAIL_LIMITS,
    dnsZoneState,
} from '@openupstream/sdk';
import { type Result, err, ok } from './result.js';
import { bucketEnv, bucketIn, mergeEnv, s3Endpoint } from './buckets.js';
import { credentialsPath, readCredentials, removeCredentials, writeCredentials } from './credentials.js';
import { deploy } from './deploy.js';
import { discover, emailOf, startDeviceSignIn, waitForApproval } from './oidc.js';
import { accountFor, findLink, formatProjects, projectFor, resolveProject, writeLink } from './project.js';
import { LAST_OWNER_HINT, formatInvitations, formatMembers, invitationByEmail, memberByEmail, parseGrantAccess, parseInvitationRole, parseRole } from './members.js';
import { formatTokens, formatTrustRule, parseExpiry, parseSourceRanges, parseTokenRole, parseTrustRule, tokenByName } from './tokens.js';
import {
    type DesiredJob,
    JOB_FLAGS,
    formatJobs,
    formatRuns,
    isFinished,
    outcomeOf,
    parseEnv,
    planJobDeploy,
    splitAtDashes,
    strayFlag,
} from './jobs.js';
import { formatLogEntry, parseTail } from './logs.js';
import { DATABASE_DEFAULTS, formatDatabases, formatServers, growthOf, growthSettings, planRestore, postgresVersionFrom, tierFrom } from './databases.js';
import { type DesiredService, formatServices, planServiceDeploy, waitUntilRunning } from './services.js';
import { componentProblem, describeChange, formatBytes, formatFunctions, parseLimit, planFunctionDeploy, shortDigest } from './functions.js';
import { LISTEN_HOST, connectionUrl, listen, parseAccess, parsePort, portFree, prepareRole, serveTunnel } from './proxy.js';
import { certificateAdvice, dnsRecords, domainNamed, formatDomains, formatRoutes, hostedAdvice, hostnameOf, hostnameProblem, ingressOf, parseAddress, routeInput, routeRefusal } from './routes.js';
import { apiAccess } from './session.js';
import { formatMailDomains, formatMailEvents, formatMailGrants, formatMailRecords, formatMailSending, formatMailSuppressions, formatMailWebhook, mailDomainNamed, mailDomainState, mailLogQuery, mailMessage } from './mail.js';
import { deleteWarning, dnssecReport, fullName, formatRecords, formatZones, importReport, parseTtl, recordMeant, recordPlace, recordText, recordType, recordValue, zoneAdvice, zoneNamed } from './dns.js';
import { deletionNotice, formatKey, formatKeyCalls, formatKeys, grantHolder, parseCallLimit, parseKeyAccess } from './keys.js';
import { readSecretValue } from './stdin.js';
import { type DesiredEnvironment, ENVIRONMENT_FLAGS, ENVIRONMENT_OPTIONS, type Environment, type EnvironmentFlags, desiredEnvironment, removedNames } from './environment.js';
import { formatSecrets, secretSetMessage } from './secrets.js';
import { waitUntil } from './wait.js';
import { formatUsage } from './usage.js';
import { formatAlerts } from './alerts.js';
import { formatEvents } from './events.js';
import { formatSites } from './sites.js';
import { CLI_VERSION } from './version.js';

const USAGE = `usage:
  oup login [--api <url>] [--no-browser]
  oup logout
  oup project list
  oup project create <name> [--account <name|id>] [--link]
  oup link <project>
  oup member list [--account <name|id>]
  oup member role <email> owner|developer|none [--account <name|id>]
  oup member grant <email> read|write|owner --database <name> [--project <name|id>]
  oup member revoke <email> --database <name> [--project <name|id>]
  oup member remove <email> [--account <name|id>]
  oup member leave [--account <name|id>]
  oup member invite <email> owner|developer [--account <name|id>]
  oup member invitations | reinvite <email> | uninvite <email> [--account <name|id>]
  oup token list [--account <name|id>]
  oup token create <name> --expires <days|date> [--developer] [--from <range>]… [--account <name|id>]   (prints the secret once)
  oup token create <name> --github <owner/repo> | --gitlab <group/project> [--branch <name>] [--environment <name>] [--developer] [--from <range>]…
                   (no secret: that CI's runs exchange their ID token for one; set OUP_ACCOUNT_TOKEN_ID in CI)
  oup token trust <name> --github <owner/repo> | --gitlab <group/project> [--branch <name>] [--environment <name>]   (replaces its rule)
  oup token from <name> <range>…|anywhere [--account <name|id>]   (where it may be used from: CIDR ranges or addresses)
  oup token role <name> developer|none [--account <name|id>]
  oup token grant <name> read|write|owner --database <name> [--project <name|id>]
  oup token revoke <name> --database <name> [--project <name|id>]
  oup token roll <name> --expires <days|date> [--account <name|id>]   (a new secret; the old one works 24 hours more)
  oup token delete <name> [--account <name|id>]
  oup pg list
  oup pg show <name>
  oup pg create <name> [--memory <MB>] [--storage <GB>] [--site <site>] [--tier production|development] [--postgres-version <major>] [--max-storage <GB> | --no-auto-grow] [--no-wait]
  oup pg create <name> --server <server> [--no-wait]
  oup pg create <name> --server-name <new server> … (names the server created with it)
  oup pg restore <source> <name> [--time <RFC 3339>] [--memory <MB>] [--storage <GB>] [--site …] [--tier …] [--max-storage <GB> | --no-auto-grow] [--no-wait]
  oup pg resize <name> [--memory <MB>] [--storage <GB>] [--tier production|development] [--max-storage <GB> | --no-max-storage] [--auto-grow | --no-auto-grow] [--no-wait]
  oup pg upgrade <name> <major> [--no-wait]
  oup pg delete <name>
  oup pg proxy <name> [--access read|write|owner] [--port <n>]
  oup pg server list
  oup pg server show <name>
  oup pg server resize <name> [--memory <MB>] [--storage <GB>] [--tier production|development] [--max-storage <GB> | --no-max-storage] [--auto-grow | --no-auto-grow]
  oup pg server upgrade <name> <major>
  oup pg server delete <name>
  oup pg server restore <server> --name <new> [--time <RFC 3339>] [--memory <MB>] [--storage <GB>] [--site <site>] [--tier production|development]
  oup service list
  oup service show <name>
  oup service deploy <name> --image <ref> [--port <n> | --no-port] [--public | --no-public] [--replicas <n>] [--memory <MB>]
                     [--cpu <millicores>] [--cpu-burst 1|2|4] [--rollout overlap|stopFirst] [--site <site>]
                     [--registry-user <user> --registry-password-stdin] [--no-wait]
                     [--secret <NAME>]… [--env <NAME>=<value>]… [--env-file <path>]… [--no-secrets] [--no-env]
                     [--add-secret <NAME>]… [--remove-secret <NAME>]… [--set-env <NAME>=<value>]… [--unset-env <NAME>]…
                     [--database <name>[:owner]]… [--no-databases] [--add-database <name>[:owner]]… [--remove-database <name>]…
                     [--pre-deploy <job> | --no-pre-deploy] [--no-command | -- <command> <arg>…]
  oup service logs <name> [--tail <n>] [-f | --follow] [--timestamps]
  oup service delete <name>
  oup job list
  oup job show <name>
  oup job deploy <name> --image <ref> [--schedule <cron> | --no-schedule] [--time-zone <IANA name>]
                 [--timeout <seconds>] [--memory <MB>] [--cpu <millicores>] [--cpu-burst 1|2|4] [--site <site>]
                 [--registry-user <user> --registry-password-stdin] [--no-wait] [--no-command | -- <command> <arg>…]
                 [--secret <NAME>]… [--env <NAME>=<value>]… [--env-file <path>]… [--no-secrets] [--no-env]
                 [--add-secret <NAME>]… [--remove-secret <NAME>]… [--set-env <NAME>=<value>]… [--unset-env <NAME>]…
                 [--database <name>[:owner]]… [--no-databases] [--add-database <name>[:owner]]… [--remove-database <name>]…
  oup job run <name> [--env NAME=value]… [--no-wait] [-- <arg>…]
  oup job runs <name>
  oup job stop <name> <run>
  oup job logs <name> [<run>] [--tail <n>] [-f | --follow] [--timestamps]
  oup job delete <name>
  oup function list
  oup function show <name>
  oup function deploy <name> <file.wasm> [--memory <MB>] [--cpu-ms <n>] [--timeout-ms <n>]
                      [--concurrency <n>] [--origin <name>]… [--no-origins]
                      [--secret <NAME>]… [--env <NAME>=<value>]… [--env-file <path>]… [--no-secrets] [--no-env]
                      [--add-secret <NAME>]… [--remove-secret <NAME>]… [--set-env <NAME>=<value>]… [--unset-env <NAME>]…
  oup function logs <name> [--tail <n>] [-f | --follow] [--timestamps]
  oup function delete <name>   (refused while a Route goes to it)
  oup secret list
  oup secret set <NAME>        (the value from stdin)
  oup secret delete <NAME>
  oup key list
  oup key create <name>
  oup key show <name>
  oup key rotate <name>        (a new version; what older ones encrypted still decrypts)
  oup key delete <name>        (pending deletion for 7 days, then erased for good)
  oup key restore <name>       (while it is pending deletion)
  oup key grant <name> (--service <name> | --job <name>) --access encrypt|decrypt|both
  oup key revoke <name> (--service <name> | --job <name>)
  oup key log <name> [--limit <n>] [--json]   (its calls, newest first, kept 30 days)
  oup bucket list
  oup bucket create <name>
  oup bucket show <name>
  oup bucket show-access-key <name>           (prints the Bucket's secret access key)
  oup bucket export-env <name> [--file <path>] (writes it into an env file, default .env)
  oup bucket delete <name>
  oup domain list
  oup domain add <hostname>                    (a custom domain; prints the DNS records to publish)
  oup domain verify <hostname>
  oup domain point <hostname>                  (in the Project's own DNS zone, in place of the records it has there)
  oup domain delete <hostname>                 (and its Routes)
  oup dns list                                 (the domains whose DNS records are kept here)
  oup dns add <domain>                         (one you own; prints how to prove it)
  oup dns show <domain>                        (its state, what is left to do, DNSSEC)
  oup dns verify <domain>
  oup dns delete <domain> [--confirm <domain>] (with its records)
  oup dns record list <domain>
  oup dns record add <name> <type> <value> [--ttl <seconds>]
  oup dns record set <name> <type> <value> [--ttl <seconds>]   (in place of the one there)
  oup dns record delete <name> <type> [<value>]
               <name> is in full, as for dig: www.example.com, or example.com itself; --domain <domain> picks
               the domain where two hold the name
  oup dns import <domain> <file>               (a zone file from another DNS provider)
  oup dns export <domain>
  oup dns dnssec on|off|show <domain>          (on prints the DS record for the registrar)
  oup mail domain list
  oup mail domain add <domain> [--bounce <label>]   (a domain to send e-mail from; prints the DNS records to publish)
  oup mail domain show <domain>                (its records and which of them were found)
  oup mail domain verify <domain>              (looks the records up now)
  oup mail domain delete <domain>
  oup mail grant <domain> (--service <name> | --job <name>)   (its containers may send from the domain)
  oup mail revoke <domain> (--service <name> | --job <name>)
  oup mail status                              (how much the Account may send, and whether it is paused)
  oup mail log [--limit <n>] [--message <id>] [--recipient <address>] [--type accepted|delivered|deferred|bounced|complained]
                                               (what happened to the Messages sent, newest first, 30 days)
  oup mail suppression list | remove <address>   (addresses no longer sent to, after a bounce or a complaint)
  oup mail webhook show | set <https url> | rotate | delete   (where those events are sent, signed; rotate replaces the secret)
  oup mail send --from <address> --to <address> --subject <text> (--text <text> | --text-file <path>) [--html-file <path>]
      [--cc <address>] [--bcc <address>] [--reply-to <address>] [--attach <path>]   (--to, --cc, --bcc, --reply-to and --attach may be repeated)
  oup route list
  oup route add <address> --bucket <name> [--spa]
  oup route add <address> --service <name>
  oup route add <address> --function <name>
  oup route delete <address>
               <address> is <hostname>/<path>, or /<path> alone for the Project's default Domain
  oup usage [--instances] [--json]
  oup alerts [--json]
  oup events [--service <name> | --job <name>] [--limit <n>] [--json]
  oup sites                                   (the compute Sites, for --site)
  oup site deploy <dir> --bucket <name> [--keep] [--force]
  oup version

Database, service, job, function, secret, key, bucket, domain, dns, mail, route, usage, alerts and events commands take --project <name|id>; without
it, the Project linked to this directory (oup link) or OUP_PROJECT.

pg create gives a Database 256 MB and 1 GB unless told otherwise. pg restore
creates a new Database that starts as a copy of <source> at --time, or at
the latest point its backups reach; <source> keeps running. Its size and
Site default to the source's. A deleted Database can be restored by its id
(oup pg delete prints it) within the backup retention window, with --storage.
Storage grows by itself by half once 90% full, without a limit unless
--max-storage sets one; --no-auto-grow leaves it to pg resize.
--tier development (for tests and staging) runs one instance in the Home
site with no standby and no backups, at a lower price: it is down while its
Site is, and its data is lost with its server. The default, production,
has a standby in another Site and point-in-time backups. Changing the tier
with pg resize adds or removes the standby.
pg resize grows the storage online; a new memory size restarts the
instances one after the other (writes pause for seconds).
--postgres-version picks the Postgres major of the new server (${POSTGRES_VERSIONS.join(', ')}; default
${DEFAULT_POSTGRES_VERSION}); minor versions are updated for you. pg upgrade moves the server to a
newer major with pg_upgrade: every Database on it is down for minutes, there
is no way back, and point-in-time restore reaches back to before the upgrade
only from the backups of the old major, into a server on that major.
pg proxy reaches the Database from this machine while it runs: it listens on
127.0.0.1:5432 (--port for another) and prints the URL to connect with. You
log in with a Postgres role of your own: --access read (the default) reads
every table, write also changes rows, owner acts as app, the role the
Project's Services use, so migrations work; owner connections go to the
primary, so migration tools' locks work, at most 5 at once.

dns record takes a record as a zone file has it: oup dns record add
www.example.com A 203.0.113.7, or example.com MX 10 mail.example.com. Put
quotes around a value with characters your shell reads, such as
"v=spf1 include:mail.example.net ~all", and around a name with a *. The types are
${DNS_RECORD_TYPES.join(', ')}; PLATFORM has no
value and points its name at the platform, the domain itself included.

A Service or Job gets the Secrets its deploy names and no others: --secret
NAME (the Secret must exist: oup secret set), and plain settings as
Variables: --env NAME=value or --env-file with one NAME=value per line.
These state the whole list: given for a Service that exists, they replace
what it has, and oup prints the names that go; --no-secrets and --no-env
empty one. To change one entry and keep the rest: --add-secret,
--remove-secret, --set-env, --unset-env. Without any of them a deploy
leaves both lists as they are. A Variable is shown to everyone who may read
the Project: credentials belong in a Secret.

A Service or Job reaches the Databases its deploy names and no others:
--database main gives it DATABASE_URL as a Postgres role of its own
(svc_<name> or job_<name>), which can connect and nothing else until the
Database's owner grants it rights in SQL, e.g. GRANT oup_write_main TO svc_api.
--database main:owner gives it the owner's connection, for the Job that
changes the schema and runs those grants. Without --database it gets no
DATABASE_URL. The flags work like --secret: --database states the whole
list, --no-databases empties it, --add-database and --remove-database
change one entry.

A Function (a Front Function: code in front of your site) runs a
WebAssembly component of the wasi:http/proxy world, built for wasm32-wasip2
from Rust, Go, JavaScript, Python or another language, at most 32 MiB.
function deploy uploads the file and creates the Function, or changes what
differs if one of that name exists, and prints what changed. Each request
runs in a fresh instance with --memory (1 to 512 MB, default 64), a CPU
budget of --cpu-ms (default 50) and a deadline of --timeout-ms (at most
60000, default 30000). At most --concurrency of its requests (1 to 100,
default 10) run at once in each Site; one more gets 429 Too Many Requests
with Retry-After: 1, without running or being billed. --origin names a Bucket or Service of the Project it
reaches at http://<name>/, stating the whole list; --no-origins empties it.
Secrets and Variables work as for a Service. Serve it with oup route add
<address> --function <name>; function logs prints a line per request and
what it wrote.

--pre-deploy <job> names a Job of the Project that is run, and waited for,
before each rollout of the Service: a migration, for example. Deploy the
Job first, so it runs the new image. When its run fails, nothing is rolled
out, the Service runs what it ran before, and oup service deploy exits 1
and says where the run's output is. --no-pre-deploy takes it off.

What follows -- in oup service deploy replaces the image's entrypoint and
its arguments, as for a Job; without it the Service keeps the command it
has, and --no-command goes back to the image's.

member acts on your only Account, or on --account. An owner may do
everything, the Account's Members included; a developer every Project and
everything in it; a Member with role none only what their grants give. A
grant lets a Member use one Database of the linked Project (or --project)
at a level or below: see it and open pg proxy, nothing else of the Project.
Only owners change roles and grants and remove Members; anyone may leave.
An Account always keeps an owner. Postgres roles a Member may no longer use
are dropped. These commands need oup login: an API key cannot change who
is in an Account.

token manages Account tokens: secrets of the Account, not of a person, for
CI, BI tools and scripts. A token has the developer role (--developer) or
only the grants given to it, never owner, and expires after at most a year
(--expires 90d or a date). create and roll print the secret alone on
stdout, once; pipe it into where it is kept, e.g. | gh secret set
OUP_API_KEY. oup and the SDK use it as OUP_API_KEY. Owners manage tokens
with oup login; developers list them. delete revokes a token at once.

logs prints the last lines (100 by default) of every replica, of a run or
of a Function, with -f also new ones as they are written, for up to an
hour. Nothing is kept: what a pod wrote before it was replaced is gone.`;

const fail = (message: string): never => {
    console.error(`oup: ${message}`);
    process.exit(1);
};

/** Opens `url` in the browser on this machine; not over SSH, where there is none to open. */
const openBrowser = (url: string): boolean => {
    if (process.env['SSH_CONNECTION'] !== undefined) {
        return false;
    }
    const [command, ...args] =
        process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '""', url] : ['xdg-open', url];
    const child = spawn(command as string, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
    return true;
};

async function login(args: string[]): Promise<void> {
    const { values } = parseArgs({ args, options: { api: { type: 'string' }, 'no-browser': { type: 'boolean' } } });
    const apiUrl = values.api ?? process.env['OUP_API_URL'] ?? DEFAULT_API_URL;
    const settings = await cliLogin(apiUrl);
    if (!settings.ok) {
        fail(settings.error.status === 404 ? `${apiUrl} has no CLI sign-in set up` : `cannot reach ${apiUrl}: ${settings.error.message}`);
        return;
    }
    const { issuer, clientId } = settings.value;
    const discovery = await discover(issuer);
    if (!discovery.ok) {
        return fail(`cannot reach madAuth: ${discovery.error}`);
    }
    const device = await startDeviceSignIn(discovery.value, clientId);
    if (!device.ok) {
        return fail(device.error);
    }
    const opened = !values['no-browser'] && openBrowser(device.value.verificationUriComplete);
    console.log(
        opened
            ? `Approve the sign-in in your browser; check that it shows the code ${device.value.userCode}.\nIf no browser opened, go to ${device.value.verificationUriComplete}`
            : `Open ${device.value.verificationUri} and enter the code ${device.value.userCode}\n(or go to ${device.value.verificationUriComplete})`,
    );
    const tokens = await waitForApproval(discovery.value, clientId, device.value);
    if (!tokens.ok) {
        return fail(tokens.error);
    }
    const email = emailOf(tokens.value.idToken);
    await writeCredentials(credentialsPath(), {
        apiUrl,
        issuer,
        clientId,
        refreshToken: tokens.value.refreshToken,
        accessToken: tokens.value.accessToken,
        accessTokenExpiresAt: tokens.value.expiresAt,
        ...(tokens.value.idToken === undefined ? {} : { idToken: tokens.value.idToken }),
        ...(email === undefined ? {} : { email }),
    });
    console.log(`Signed in${email === undefined ? '' : ` as ${email}`}.`);
}

/** Forgets the tokens here and ends the CLI's refresh tokens at madAuth. */
async function logout(): Promise<void> {
    const path = credentialsPath();
    const credentials = await readCredentials(path);
    await removeCredentials(path);
    if (credentials?.idToken !== undefined) {
        const discovery = await discover(credentials.issuer);
        if (discovery.ok && discovery.value.endSessionEndpoint !== undefined) {
            const url = new URL(discovery.value.endSessionEndpoint);
            url.searchParams.set('id_token_hint', credentials.idToken);
            await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
        }
    }
    console.log('Signed out.');
}

/** The API client for the signed-in user (or OUP_API_KEY). */
async function apiClient(): Promise<OpenUpstreamClient> {
    const access = await apiAccess(credentialsPath());
    if (!access.ok) {
        return fail(access.error);
    }
    return new OpenUpstreamClient({ baseUrl: access.value.apiUrl, token: access.value.token });
}

async function listProjects(client: OpenUpstreamClient): Promise<Project[]> {
    const projects = await client.listProjects();
    return projects.ok ? projects.value : fail(projects.error.message);
}

/** The client and the Project this command acts on: --project, OUP_PROJECT, or the linked one. */
async function inProject(flag: string | undefined): Promise<{ client: OpenUpstreamClient; project: Project }> {
    const client = await apiClient();
    const project = await projectFor(await listProjects(client), flag ?? process.env['OUP_PROJECT'], process.cwd());
    return project.ok ? { client, project: project.value } : fail(project.error);
}

async function listAccounts(client: OpenUpstreamClient): Promise<Account[]> {
    const accounts = await client.listAccounts();
    return accounts.ok ? accounts.value : fail(accounts.error.message);
}

/** `oup project list` and `oup project create`: the caller's Projects, and a new one in an Account of theirs. */
async function project(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { account: { type: 'string' }, link: { type: 'boolean' } },
    });
    if (verb === 'list' && positionals.length === 0 && values.account === undefined && values.link === undefined) {
        const client = await apiClient();
        const [projects, accounts, found] = await Promise.all([listProjects(client), listAccounts(client), findLink(process.cwd())]);
        const lines = formatProjects(projects, accounts, found.ok ? found.value?.link.projectId : undefined);
        console.log(lines.length === 0 ? 'No Projects yet; oup project create <name> makes one.' : lines.join('\n'));
        return;
    }
    const [name, ...extra] = positionals;
    if (verb !== 'create' || name === undefined || extra.length > 0) {
        return fail(USAGE);
    }
    const client = await apiClient();
    const account = accountFor(await listAccounts(client), values.account);
    if (!account.ok) {
        return fail(account.error);
    }
    const created = await client.createProject({ accountId: account.value.id, name });
    if (!created.ok) {
        return fail(created.error.message);
    }
    console.log(`Created the Project ${created.value.name} (${created.value.id}) in the Account ${account.value.name}.`);
    if (values.link === true) {
        const path = await writeLink(process.cwd(), created.value);
        console.log(`Linked to it in ${path}.`);
        return;
    }
    console.log(`oup link ${created.value.name} makes the commands in a directory act on it.`);
}

async function link(args: string[]): Promise<void> {
    const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
    const [reference] = positionals;
    if (reference === undefined) {
        return fail(USAGE);
    }
    const project = resolveProject(await listProjects(await apiClient()), reference);
    if (!project.ok) {
        return fail(project.error);
    }
    const path = await writeLink(process.cwd(), project.value);
    console.log(`Linked to the Project ${project.value.name} (${project.value.id}) in ${path}.`);
}

/** A positive whole number from a flag; undefined when it was not given. */
const count = (flag: string, value: string | undefined): number | undefined => {
    if (value === undefined) {
        return undefined;
    }
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fail(`--${flag} must be a positive whole number, not ${value}`);
};

/** `--cpu-burst`: 1, 2 or 4 (decision 198), with or without an `x`. */
const cpuBurstFrom = (value: string | undefined): CpuBurst | undefined => {
    if (value === undefined) {
        return undefined;
    }
    const burst = CPU_BURSTS.find((each) => `${each}` === value.replace(/x$/i, ''));
    return burst ?? fail(`--cpu-burst takes ${CPU_BURSTS.join(', ')} (times the configured CPU), not ${value}`);
};

/** `--rollout`: overlap or stopFirst (decision 161). */
const rolloutFrom = (value: string | undefined): ServiceRollout | undefined =>
    value === undefined
        ? undefined
        : (SERVICE_ROLLOUTS.find((each) => each === value) ?? fail(`--rollout takes ${SERVICE_ROLLOUTS.join(' or ')}, not ${value}`));

/** A Site id's form; whether the Site exists, the API says (oup sites lists them). */
const isSite = (value: string): value is Site => SITE_ID.test(value);

/** A Database's flags of one verb that another verb does not take. */
const PG_FLAGS = {
    list: [],
    show: [],
    delete: [],
    create: ['memory', 'storage', 'site', 'tier', 'postgres-version', 'no-wait', 'max-storage', 'no-auto-grow', 'server', 'server-name'],
    restore: ['memory', 'storage', 'site', 'tier', 'no-wait', 'time', 'max-storage', 'no-auto-grow'],
    resize: ['memory', 'storage', 'tier', 'no-wait', 'max-storage', 'no-max-storage', 'auto-grow', 'no-auto-grow'],
    proxy: ['access', 'port'],
    upgrade: ['no-wait'],
} as const satisfies Record<string, readonly string[]>;

/**
 * `oup pg server`: the Project's Postgres servers (decision 189), which
 * hold its Databases and have their sizes. Resizing one resizes every
 * Database on it; deleting one deletes them all.
 */
async function pgServer(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
            project: { type: 'string' },
            memory: { type: 'string' },
            storage: { type: 'string' },
            'max-storage': { type: 'string' },
            'no-max-storage': { type: 'boolean' },
            'auto-grow': { type: 'boolean' },
            'no-auto-grow': { type: 'boolean' },
            name: { type: 'string' },
            time: { type: 'string' },
            site: { type: 'string' },
            tier: { type: 'string' },
        },
    });
    const [name, major] = positionals;
    if (
        verb === undefined ||
        !['list', 'show', 'resize', 'upgrade', 'delete', 'restore'].includes(verb) ||
        (verb !== 'list' && name === undefined) ||
        (verb === 'upgrade' && major === undefined)
    ) {
        return fail(USAGE);
    }
    const sizing = ['memory', 'storage', 'tier', 'max-storage', 'no-max-storage', 'auto-grow', 'no-auto-grow'];
    const allowed = verb === 'resize' ? sizing : verb === 'restore' ? ['memory', 'storage', 'name', 'time', 'site', 'tier', 'max-storage', 'no-auto-grow'] : [];
    const stray = Object.keys(values).find((flag) => flag !== 'project' && !allowed.includes(flag));
    if (stray !== undefined) {
        return fail(`oup pg server ${verb} does not take --${stray}`);
    }
    const tier = tierFrom(values.tier);
    if (!tier.ok) {
        return fail(tier.reason);
    }
    const { client, project } = await inProject(values.project);
    const servers = await client.listPostgresServers(project.id);
    if (!servers.ok) {
        return fail(servers.error.message);
    }
    const found = () => servers.value.find((candidate) => candidate.name === name) ?? fail(`no Postgres server ${name} in ${project.name}`);
    switch (verb) {
        case 'list':
            return console.log(servers.value.length === 0 ? `No Postgres servers in ${project.name}.` : formatServers(servers.value).join('\n'));
        case 'show': {
            const shown = await client.getPostgresServer(project.id, found().id);
            return shown.ok ? console.log(JSON.stringify(shown.value, null, 2)) : fail(shown.error.message);
        }
        case 'restore': {
            if (values.name === undefined) {
                return fail('oup pg server restore needs --name, the new server\'s name');
            }
            if (values.site !== undefined && !isSite(values.site)) {
                return fail('--site takes a Site id, as oup sites lists them');
            }
            const growth = growthSettings(values);
            if (!growth.ok) {
                return fail(growth.reason);
            }
            const memoryMb = count('memory', values.memory);
            const storageGb = count('storage', values.storage);
            const restored = await client.restorePostgresServer(project.id, {
                name: values.name,
                restoreFrom: { serverId: found().id, ...(values.time === undefined ? {} : { targetTime: values.time }) },
                ...(memoryMb === undefined ? {} : { memoryMb }),
                ...(storageGb === undefined ? {} : { storageGb }),
                ...(values.site !== undefined && isSite(values.site) ? { homeSite: values.site } : {}),
                ...(tier.tier === undefined ? {} : { tier: tier.tier }),
                ...growth.settings,
            });
            return restored.ok
                ? console.log(
                      `Restoring ${name} into ${restored.value.name}: ${restored.value.databases.map((database) => database.name).join(', ')} (${restored.value.tier}, ${restored.value.memoryMb} MB, ${restored.value.storageGb} GB). oup pg list shows when they are ready.`,
                  )
                : fail(restored.error.message);
        }
        case 'upgrade': {
            const server = found();
            const version = postgresVersionFrom(major);
            if (!version.ok || version.version === undefined) {
                return fail(`oup pg server upgrade takes a major version such as ${POSTGRES_VERSIONS.join(', ')}, not ${major ?? ''}`);
            }
            const upgraded = await client.updatePostgresServer(project.id, server.id, { postgresVersion: version.version });
            return upgraded.ok
                ? console.log(
                      upgraded.value.postgresVersion === server.postgresVersion
                          ? `${name} runs Postgres ${server.postgresVersion} already.`
                          : `Upgrading ${name} from Postgres ${server.postgresVersion} to ${upgraded.value.postgresVersion}: its Databases (${server.databases.map((database) => database.name).join(', ')}) are down for minutes. oup pg server show ${name} says when it is ready.`,
                  )
                : fail(upgraded.error.message);
        }
        case 'delete': {
            const server = found();
            const deleted = await client.deletePostgresServer(project.id, server.id);
            return deleted.ok
                ? console.log(`Deleted ${name} and its Databases (${server.databases.map((database) => database.name).join(', ')}). Their backups are kept for the retention window.`)
                : fail(deleted.error.message);
        }
        default: {
            const server = found();
            const memoryMb = count('memory', values.memory);
            const storageGb = count('storage', values.storage);
            const growth = growthSettings(values);
            if (!growth.ok) {
                return fail(growth.reason);
            }
            if (memoryMb === undefined && storageGb === undefined && tier.tier === undefined && Object.keys(growth.settings).length === 0) {
                return fail('oup pg server resize needs --memory, --storage, --tier, --max-storage, --no-max-storage, --auto-grow or --no-auto-grow');
            }
            const resized = await client.updatePostgresServer(project.id, server.id, {
                ...(memoryMb === undefined ? {} : { memoryMb }),
                ...(storageGb === undefined ? {} : { storageGb }),
                ...(tier.tier === undefined ? {} : { tier: tier.tier }),
                ...growth.settings,
            });
            return resized.ok
                ? console.log(
                      `${name}: ${server.tier === resized.value.tier ? resized.value.tier : `${server.tier} → ${resized.value.tier}`}, ${server.memoryMb} → ${resized.value.memoryMb} MB, ${server.storageGb} → ${resized.value.storageGb} GB, storage grows ${growthOf(resized.value)}`,
                  )
                : fail(resized.error.message);
        }
    }
}

async function pg(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    if (verb === 'server') {
        return pgServer(rest);
    }
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
            project: { type: 'string' },
            memory: { type: 'string' },
            storage: { type: 'string' },
            site: { type: 'string' },
            time: { type: 'string' },
            'no-wait': { type: 'boolean' },
            'max-storage': { type: 'string' },
            'no-max-storage': { type: 'boolean' },
            'auto-grow': { type: 'boolean' },
            'no-auto-grow': { type: 'boolean' },
            access: { type: 'string' },
            port: { type: 'string' },
            server: { type: 'string' },
            'server-name': { type: 'string' },
            tier: { type: 'string' },
            'postgres-version': { type: 'string' },
        },
    });
    if (verb === undefined || !Object.hasOwn(PG_FLAGS, verb)) {
        return fail(USAGE);
    }
    const allowed: readonly string[] = PG_FLAGS[verb as keyof typeof PG_FLAGS];
    const stray = Object.keys(values).find((flag) => flag !== 'project' && !allowed.includes(flag));
    if (stray !== undefined) {
        return fail(`oup pg ${verb} does not take --${stray}`);
    }
    const [name, second] = positionals;
    if ((verb !== 'list' && name === undefined) || ((verb === 'restore' || verb === 'upgrade') && second === undefined)) {
        return fail(USAGE);
    }
    if (values.site !== undefined && !isSite(values.site)) {
        return fail('--site takes a Site id, as oup sites lists them');
    }
    const memoryMb = count('memory', values.memory);
    const storageGb = count('storage', values.storage);
    const homeSite = values.site !== undefined && isSite(values.site) ? values.site : undefined;
    const growth = growthSettings(values);
    if (!growth.ok) {
        return fail(growth.reason);
    }
    const tier = tierFrom(values.tier);
    if (!tier.ok) {
        return fail(tier.reason);
    }
    const tierInput = tier.tier === undefined ? {} : { tier: tier.tier };
    const version = postgresVersionFrom(verb === 'upgrade' ? second : values['postgres-version']);
    if (!version.ok) {
        return fail(verb === 'upgrade' ? `oup pg upgrade takes a major version such as ${POSTGRES_VERSIONS.join(', ')}, not ${second ?? ''}` : version.reason);
    }
    const { client, project } = await inProject(values.project);
    const databases = await client.listDatabases(project.id);
    if (!databases.ok) {
        return fail(databases.error.message);
    }
    const existing = databases.value.find((candidate) => candidate.name === name);
    const found = () => existing ?? fail(`no Database ${name} in ${project.name}`);
    switch (verb) {
        case 'list':
            console.log(databases.value.length === 0 ? `No Databases in ${project.name}.` : formatDatabases(databases.value).join('\n'));
            return;
        case 'show':
            return console.log(JSON.stringify(found(), null, 2));
        case 'delete': {
            const database = found();
            const deleted = await client.deleteDatabase(project.id, database.id);
            return deleted.ok
                ? console.log(
                      `Deleted ${name}. Its backups are kept for the retention window; until then\n  oup pg restore ${database.id} <name> --storage ${database.storageGb}\nbrings it back as a new Database.`,
                  )
                : fail(deleted.error.message);
        }
        case 'proxy':
            return pgProxy(client, project, found(), values.access, values.port);
        case 'upgrade': {
            const database = found();
            const to = version.version as PostgresVersion;
            const upgraded = await client.updateDatabase(project.id, database.id, { postgresVersion: to });
            if (!upgraded.ok) {
                return fail(upgraded.error.message);
            }
            if (database.postgresVersion === to) {
                return console.log(`${name} runs Postgres ${to} already.`);
            }
            console.log(`Upgrading the Postgres server of ${name} from ${database.postgresVersion} to ${to}: its Databases are down for minutes.`);
            return values['no-wait'] === true ? undefined : waitUpgraded(client, project.id, database.id, name as string, to);
        }
        case 'resize': {
            const database = found();
            if (memoryMb === undefined && storageGb === undefined && tier.tier === undefined && Object.keys(growth.settings).length === 0) {
                return fail('oup pg resize needs --memory, --storage, --tier, --max-storage, --no-max-storage, --auto-grow or --no-auto-grow');
            }
            const resized = await client.updateDatabase(project.id, database.id, {
                ...(memoryMb === undefined ? {} : { memoryMb }),
                ...(storageGb === undefined ? {} : { storageGb }),
                ...tierInput,
                ...growth.settings,
            });
            if (!resized.ok) {
                return fail(resized.error.message);
            }
            const tierChange = database.tier === resized.value.tier ? resized.value.tier : `${database.tier} → ${resized.value.tier}`;
            console.log(
                `${name}: ${tierChange}, ${database.memoryMb} → ${resized.value.memoryMb} MB, ${database.storageGb} → ${resized.value.storageGb} GB, storage grows ${growthOf(resized.value)}`,
            );
            // Only the growth settings changed: nothing to wait for.
            if (values['no-wait'] === true || (memoryMb === undefined && storageGb === undefined && database.tier === resized.value.tier)) {
                return;
            }
            return waitReady(client, project.id, database.id, name as string);
        }
        case 'create':
            if (values.server !== undefined) {
                // On an existing server (decision 189): its sizes and Site are the server's.
                const sizing = ['memory', 'storage', 'site', 'tier', 'max-storage', 'no-auto-grow', 'server-name'].find((flag) => flag in values);
                if (sizing !== undefined) {
                    return fail(`--${sizing} is the server's: oup pg server resize ${values.server} …`);
                }
                const added = await client.createDatabase(project.id, { name: name as string, server: values.server });
                if (!added.ok) {
                    return fail(added.error.message);
                }
                console.log(`Created ${added.value.name} on the Postgres server ${values.server} (${added.value.memoryMb} MB, ${added.value.storageGb} GB, shared)`);
                return values['no-wait'] === true ? undefined : waitReady(client, project.id, added.value.id, added.value.name);
            }
        // falls through
        case 'restore': {
            const planned =
                verb === 'create'
                    ? {
                          ok: true as const,
                          input: {
                              name: name as string,
                              memoryMb: memoryMb ?? DATABASE_DEFAULTS.memoryMb,
                              storageGb: storageGb ?? DATABASE_DEFAULTS.storageGb,
                              ...(homeSite === undefined ? {} : { homeSite }),
                              ...(values['server-name'] === undefined ? {} : { serverName: values['server-name'] }),
                              ...(version.version === undefined ? {} : { postgresVersion: version.version }),
                          },
                      }
                    : planRestore(databases.value, {
                          source: name as string,
                          name: second as string,
                          ...(values.time === undefined ? {} : { time: values.time }),
                          ...(memoryMb === undefined ? {} : { memoryMb }),
                          ...(storageGb === undefined ? {} : { storageGb }),
                          ...(homeSite === undefined ? {} : { homeSite }),
                      });
            if (!planned.ok) {
                return fail(planned.reason);
            }
            const created = await client.createDatabase(project.id, { ...planned.input, ...tierInput, ...growth.settings });
            if (!created.ok) {
                return fail(created.error.message);
            }
            const { name: createdName, memoryMb: mb, storageGb: gb, homeSite: site, id } = created.value;
            const placement = created.value.tier === 'development' ? `development, one instance in ${site}, no backups` : `primary in ${site}`;
            console.log(
                `${verb === 'create' ? 'Created' : 'Restoring into'} ${createdName}: Postgres ${created.value.postgresVersion}, ${mb} MB, ${gb} GB (grows ${growthOf(created.value)}), ${placement}`,
            );
            if (values['no-wait'] === true) {
                return;
            }
            return waitReady(client, project.id, id, createdName);
        }
        default:
            return fail(USAGE);
    }
}

/**
 * `oup pg proxy`: the caller's own role, a first login through the tunnel
 * (which waits for the role and, at owner, makes it act as app), then the
 * local port, until Ctrl-C.
 */
async function pgProxy(
    client: OpenUpstreamClient,
    project: Project,
    database: { readonly id: string; readonly name: string },
    accessFlag: string | undefined,
    portFlag: string | undefined,
): Promise<void> {
    const access = parseAccess(accessFlag);
    const port = parsePort(portFlag);
    if (!access.ok || !port.ok) {
        return fail(!access.ok ? access.error : !port.ok ? port.error : '');
    }
    // A taken port is said before any waiting.
    const free = await portFree(port.value);
    if (!free.ok) {
        return fail(free.error);
    }
    const proxy = await client.openDatabaseProxy(project.id, database.id, { access: access.value });
    if (!proxy.ok) {
        return fail(proxy.error.message);
    }
    const token = async () => {
        const fresh = await apiAccess(credentialsPath());
        return fresh.ok ? { ok: true as const, value: fresh.value.token } : fresh;
    };
    const tunnel = { url: proxy.value.tunnelUrl, token, warn: (message: string) => console.error(`oup: ${message}`) };
    const prepared = await prepareRole({ ...tunnel, proxy: proxy.value, report: (message) => console.log(message) });
    if (!prepared.ok) {
        return fail(prepared.error);
    }
    const server = createServer();
    serveTunnel(server, tunnel);
    const listening = await listen(server, port.value);
    if (!listening.ok) {
        return fail(listening.error);
    }
    // Once listening, an error of the server (too many open files) is said, and the proxy goes on.
    server.on('error', (error) => console.error(`oup: ${error.message}`));
    console.log(`${database.name} (${access.value}) on ${LISTEN_HOST}:${port.value}. Connect with:`);
    console.log(`  ${connectionUrl(proxy.value, port.value)}`);
    console.log('Press Ctrl-C to stop.');
    await once(process, 'SIGINT');
    server.close();
    process.exit(0);
}

/** Until the Database is ready; every state it passes through is reported once. */
/**
 * Waits until the upgraded Database is ready again (decision 220): on the
 * new major, or, when pg_upgrade failed, on the old one, which is then said.
 */
async function waitUpgraded(client: OpenUpstreamClient, projectId: string, databaseId: string, name: string, to: number): Promise<void> {
    // Ready only once it was not: right after the PATCH a Cluster may not say yet that it upgrades.
    const started = Date.now();
    let left = false;
    const ready = await waitUntil(
        () => client.getDatabase(projectId, databaseId),
        (database) => {
            left = left || database.state !== 'ready';
            return database.state === 'ready' && (left || Date.now() - started > 60_000);
        },
        { timeoutMs: 60 * 60_000, intervalMs: 5_000, report: (state) => console.log(`  ${state}`) },
    );
    if (!ready.ok) {
        return fail(`${name} is not ready: ${ready.error}`);
    }
    return ready.value.postgresVersion === to
        ? console.log(`${name} runs Postgres ${to}. Run ANALYZE: pg_upgrade does not carry the planner's statistics over.`)
        : fail(`the upgrade failed: ${name} runs Postgres ${ready.value.postgresVersion} again, its data as before`);
}

async function waitReady(client: OpenUpstreamClient, projectId: string, databaseId: string, name: string): Promise<void> {
    // A restore first fetches the base backup and replays WAL; a new memory size restarts both instances.
    const ready = await waitUntil(() => client.getDatabase(projectId, databaseId), (database) => database.state === 'ready', {
        timeoutMs: 20 * 60_000,
        intervalMs: 5_000,
        report: (state) => console.log(`  ${state}`),
    });
    return ready.ok ? undefined : fail(`${name} is not ready: ${ready.error}`);
}

async function service(args: string[]): Promise<void> {
    const [verb, ...given] = args;
    const { flags, rest: trailing } = splitAtDashes(given);
    const { values, positionals } = parseArgs({
        args: flags,
        allowPositionals: true,
        options: {
            project: { type: 'string' },
            image: { type: 'string' },
            port: { type: 'string' },
            'no-port': { type: 'boolean' },
            public: { type: 'boolean' },
            'no-public': { type: 'boolean' },
            ...ENVIRONMENT_OPTIONS,
            'pre-deploy': { type: 'string' },
            'no-pre-deploy': { type: 'boolean' },
            replicas: { type: 'string' },
            memory: { type: 'string' },
            cpu: { type: 'string' },
            'cpu-burst': { type: 'string' },
            rollout: { type: 'string' },
            'no-command': { type: 'boolean' },
            site: { type: 'string' },
            'registry-user': { type: 'string' },
            'registry-password-stdin': { type: 'boolean' },
            'no-wait': { type: 'boolean' },
            tail: { type: 'string' },
            follow: { type: 'boolean', short: 'f' },
            timestamps: { type: 'boolean' },
        },
    });
    const [name] = positionals;
    if (verb !== 'list' && name === undefined) {
        return fail(USAGE);
    }
    const logFlag = (['tail', 'follow', 'timestamps'] as const).find((flag) => values[flag] !== undefined);
    if (verb !== 'logs' && logFlag !== undefined) {
        return fail(`oup service ${verb} does not take --${logFlag}`);
    }
    const environmentFlag = [...ENVIRONMENT_FLAGS, 'pre-deploy' as const, 'no-pre-deploy' as const, 'public' as const, 'no-public' as const, 'no-command' as const].find((flag) => values[flag] !== undefined);
    if (verb !== 'deploy' && environmentFlag !== undefined) {
        return fail(`oup service ${verb} does not take --${environmentFlag}`);
    }
    if (verb !== 'deploy' && trailing !== undefined) {
        return fail(`oup service ${verb} takes nothing after --`);
    }
    const { client, project } = await inProject(values.project);
    const services = await client.listServices(project.id);
    if (!services.ok) {
        return fail(services.error.message);
    }
    const existing = services.value.find((candidate) => candidate.name === name);
    switch (verb) {
        case 'list':
            console.log(services.value.length === 0 ? `No Services in ${project.name}.` : formatServices(services.value).join('\n'));
            return;
        case 'show':
            return existing === undefined ? fail(`no Service ${name} in ${project.name}`) : console.log(JSON.stringify(existing, null, 2));
        case 'delete': {
            if (existing === undefined) {
                return fail(`no Service ${name} in ${project.name}`);
            }
            const deleted = await client.deleteService(project.id, existing.id);
            return deleted.ok ? console.log(`Deleted ${name}; its pods stop within a minute.`) : fail(deleted.error.message);
        }
        case 'deploy':
            return serviceDeploy(client, project, existing, { ...values, name: name as string, command: trailing });
        case 'logs': {
            if (existing === undefined) {
                return fail(`no Service ${name} in ${project.name}`);
            }
            const tail = parseTail(values.tail);
            if (!tail.ok) {
                return fail(tail.error);
            }
            return printLogs(await client.serviceLogs(project.id, existing.id, logQuery(tail.value, values.follow)), {
                prefix: true,
                timestamps: values.timestamps === true,
            });
        }
        default:
            return fail(USAGE);
    }
}

async function serviceDeploy(
    client: OpenUpstreamClient,
    project: Project,
    existing: Parameters<typeof planServiceDeploy>[0],
    flags: EnvironmentFlags & { name: string; command: string[] | undefined; 'no-command'?: boolean; 'pre-deploy'?: string; 'no-pre-deploy'?: boolean; image?: string; port?: string; 'no-port'?: boolean; public?: boolean; 'no-public'?: boolean; replicas?: string; memory?: string; cpu?: string; 'cpu-burst'?: string; rollout?: string; site?: string; 'registry-user'?: string; 'registry-password-stdin'?: boolean; 'no-wait'?: boolean },
): Promise<void> {
    if (flags.image === undefined) {
        return fail('oup service deploy needs --image');
    }
    if (flags.site !== undefined && !isSite(flags.site)) {
        return fail('--site takes a Site id, as oup sites lists them');
    }
    if (flags.port !== undefined && flags['no-port'] === true) {
        return fail('--port and --no-port exclude each other');
    }
    if (flags.public === true && flags['no-public'] === true) {
        return fail('--public and --no-public exclude each other');
    }
    if (flags.command !== undefined && flags['no-command'] === true) {
        return fail('a command after -- and --no-command exclude each other');
    }
    if (flags.command?.length === 0) {
        return fail('-- needs a command after it; --no-command goes back to the image\'s');
    }
    if (flags['pre-deploy'] !== undefined && flags['no-pre-deploy'] === true) {
        return fail('--pre-deploy and --no-pre-deploy exclude each other');
    }
    // The Job that is run, and waited for, before each rollout (decision 173): named by the flag, else as it is.
    const jobs = flags['pre-deploy'] !== undefined || existing?.preDeployJobId != null ? await client.listJobs(project.id) : undefined;
    if (jobs !== undefined && !jobs.ok) {
        return fail(jobs.error.message);
    }
    const namedJob = flags['pre-deploy'] === undefined ? undefined : jobs?.value.find((job) => job.name === flags['pre-deploy']);
    if (flags['pre-deploy'] !== undefined && namedJob === undefined) {
        return fail(`no Job ${flags['pre-deploy']} in ${project.name}; deploy it first (oup job deploy)`);
    }
    const preDeployJobId = flags['no-pre-deploy'] === true ? null : namedJob?.id;
    const preDeployJob = preDeployJobId === null ? undefined : (namedJob ?? jobs?.value.find((job) => job.id === existing?.preDeployJobId));
    const registryAuth = await registryAuthFrom(flags);
    const environment = await environmentFrom(existing, flags);
    const port = flags['no-port'] === true ? null : count('port', flags.port);
    const replicas = count('replicas', flags.replicas);
    const memoryMb = count('memory', flags.memory);
    const cpuMillicores = count('cpu', flags.cpu);
    const cpuBurst = cpuBurstFrom(flags['cpu-burst']);
    const rollout = rolloutFrom(flags.rollout);
    const desired: DesiredService = {
        name: flags.name,
        image: flags.image,
        ...(port === undefined ? {} : { port }),
        ...(replicas === undefined ? {} : { replicas }),
        ...(memoryMb === undefined ? {} : { memoryMb }),
        ...(cpuMillicores === undefined ? {} : { cpuMillicores }),
        ...(cpuBurst === undefined ? {} : { cpuBurst }),
        ...(rollout === undefined ? {} : { rollout }),
        ...(flags['no-command'] === true ? { command: null } : flags.command === undefined ? {} : { command: flags.command }),
        ...(flags.site === undefined || !isSite(flags.site) ? {} : { homeSite: flags.site }),
        ...(registryAuth === undefined ? {} : { registryAuth }),
        environment,
        ...(preDeployJobId === undefined ? {} : { preDeployJobId }),
        ...(flags.public === true ? { public: true } : flags['no-public'] === true ? { public: false } : {}),
    };
    const plan = planServiceDeploy(existing, desired);
    const deployed =
        plan.kind === 'invalid'
            ? fail(plan.reason)
            : plan.kind === 'create'
              ? await client.createService(project.id, plan.input)
              : plan.kind === 'update'
                ? await client.updateService(project.id, plan.serviceId, plan.patch)
                : await client.deployService(project.id, plan.serviceId);
    if (!deployed.ok) {
        return fail(deployed.error.message);
    }
    if (plan.kind === 'update') {
        reportRemoved(flags.name, existing, plan.patch);
    }
    const verb = plan.kind === 'create' ? 'Created' : plan.kind === 'update' ? 'Changed' : 'Deployed';
    console.log(`${verb} ${flags.name}: ${deployed.value.image} at ${deployed.value.imageDigest}`);
    if (deployed.value.publicHostname !== null) {
        // The Routes operator serves a new hostname within its next pass, up to 30 s.
        console.log(`  public at https://${deployed.value.publicHostname}`);
    } else if (existing?.publicHostname != null) {
        console.log(`  no longer public: https://${existing.publicHostname} goes`);
    }
    if (deployed.value.privateUrl !== null && deployed.value.privateUrl !== existing?.privateUrl) {
        console.log(`  inside the Project at ${deployed.value.privateUrl}`);
    }
    if (flags['no-wait'] === true) {
        return;
    }
    if (preDeployJob !== undefined) {
        console.log(`  runs the Job ${preDeployJob.name} first and rolls out once it has succeeded`);
    }
    const running = await waitUntilRunning(() => client.getService(project.id, deployed.value.id), {
        // The pre-deploy run may take as long as its Job's timeout, before the rollout's own five minutes.
        timeoutMs: 5 * 60_000 + (preDeployJob?.timeoutSeconds ?? 0) * 1000,
        intervalMs: 3_000,
        report: (state) => console.log(`  ${state}`),
    });
    if (running.ok) {
        return;
    }
    const log = 'preDeployRun' in running && running.preDeployRun != null && preDeployJob !== undefined ? `; its output: oup job logs ${preDeployJob.name} ${running.preDeployRun}` : '';
    return fail(`${flags.name} is not running: ${running.error}${log}`);
}

const logQuery = (tail: number | undefined, follow: boolean | undefined) => ({
    ...(tail === undefined ? {} : { tail }),
    ...(follow === true ? { follow: true } : {}),
});

/** Prints a log stream as it arrives. */
async function printLogs(opened: ApiResult<AsyncIterable<LogEntry>>, options: { readonly prefix: boolean; readonly timestamps: boolean }): Promise<void> {
    if (!opened.ok) {
        return fail(opened.error.message);
    }
    for await (const entry of opened.value) {
        console.log(formatLogEntry(entry, options));
    }
}

/**
 * The Secrets and Variables the flags ask for (environment.ts), with the
 * `--env-file`s read here.
 */
async function environmentFrom(existing: Environment | undefined, flags: EnvironmentFlags): Promise<DesiredEnvironment> {
    const files: { path: string; text: string }[] = [];
    for (const path of flags['env-file'] ?? []) {
        const text = await readFile(path, 'utf8').then(
            (content) => ({ ok: true as const, content }),
            (error: unknown) => ({ ok: false as const, error }),
        );
        if (!text.ok) {
            return fail(`cannot read ${path}: ${text.error instanceof Error ? text.error.message : String(text.error)}`);
        }
        files.push({ path, text: text.content });
    }
    const desired = desiredEnvironment(existing, flags, files);
    return desired.ok ? desired.value : fail(desired.error);
}

/** Says which names a change takes away: stating a whole list drops what is not repeated. */
function reportRemoved(name: string, existing: Environment | undefined, change: Parameters<typeof removedNames>[1]): void {
    const removed = removedNames(existing, change);
    if (removed.secrets.length > 0) {
        console.log(`${name} no longer names the ${removed.secrets.length === 1 ? 'Secret' : 'Secrets'} ${removed.secrets.join(', ')}`);
    }
    if (removed.variables.length > 0) {
        console.log(`${name} loses the ${removed.variables.length === 1 ? 'Variable' : 'Variables'} ${removed.variables.join(', ')}`);
    }
    if (removed.databases.length > 0) {
        console.log(`${name} no longer reaches the ${removed.databases.length === 1 ? 'Database' : 'Databases'} ${removed.databases.join(', ')}`);
    }
}

/** Registry credentials from `--registry-user` and the password on stdin; undefined without them. */
async function registryAuthFrom(flags: { 'registry-user'?: string; 'registry-password-stdin'?: boolean }): Promise<RegistryAuth | undefined> {
    const username = flags['registry-user'];
    if ((username === undefined) !== (flags['registry-password-stdin'] !== true)) {
        return fail('--registry-user and --registry-password-stdin go together');
    }
    if (username === undefined) {
        return undefined;
    }
    const password = await readSecretValue('Registry password: ');
    return password === undefined || password === '' ? fail('no registry password on stdin') : { username, password };
}

/** `oup function`: the Project's Functions, which customers know as Front Functions (decisions 212 and 216). */
async function fn(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { database: _database, 'no-databases': _none, 'add-database': _add, 'remove-database': _remove, ...environmentOptions } = ENVIRONMENT_OPTIONS;
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
            project: { type: 'string' },
            memory: { type: 'string' },
            'cpu-ms': { type: 'string' },
            'timeout-ms': { type: 'string' },
            concurrency: { type: 'string' },
            origin: { type: 'string', multiple: true },
            'no-origins': { type: 'boolean' },
            ...environmentOptions,
            tail: { type: 'string' },
            follow: { type: 'boolean', short: 'f' },
            timestamps: { type: 'boolean' },
        },
    });
    const [name, file] = positionals;
    if (verb === undefined || !['list', 'show', 'deploy', 'logs', 'delete'].includes(verb) || (verb !== 'list' && name === undefined) || (verb === 'deploy') !== (file !== undefined)) {
        return fail(USAGE);
    }
    const logFlag = (['tail', 'follow', 'timestamps'] as const).find((flag) => values[flag] !== undefined);
    if (verb !== 'logs' && logFlag !== undefined) {
        return fail(`oup function ${verb} does not take --${logFlag}`);
    }
    const deployFlag = (['memory', 'cpu-ms', 'timeout-ms', 'concurrency', 'origin', 'no-origins', ...ENVIRONMENT_FLAGS] as const).find((flag) => values[flag as keyof typeof values] !== undefined);
    if (verb !== 'deploy' && deployFlag !== undefined) {
        return fail(`oup function ${verb} does not take --${deployFlag}`);
    }
    const { client, project } = await inProject(values.project);
    const functions = await client.listFunctions(project.id);
    if (!functions.ok) {
        return fail(functions.error.message);
    }
    const existing = functions.value.find((candidate) => candidate.name === name);
    const missing = () => fail(`no Function ${name} in ${project.name}; oup function deploy creates one`);
    switch (verb) {
        case 'list':
            console.log(functions.value.length === 0 ? `No Functions in ${project.name}.` : formatFunctions(functions.value).join('\n'));
            return;
        case 'show':
            return existing === undefined ? missing() : console.log(JSON.stringify(existing, null, 2));
        case 'delete': {
            if (existing === undefined) {
                return missing();
            }
            const deleted = await client.deleteFunction(project.id, existing.id);
            return deleted.ok ? console.log(`Deleted ${name}; the runner stops serving it within a minute.`) : fail(deleted.error.message);
        }
        case 'logs': {
            if (existing === undefined) {
                return missing();
            }
            const tail = parseTail(values.tail);
            if (!tail.ok) {
                return fail(tail.error);
            }
            // The runner's replicas serve every Project's Functions, so which one wrote a line says nothing.
            return printLogs(await client.functionLogs(project.id, existing.id, logQuery(tail.value, values.follow)), { prefix: false, timestamps: values.timestamps === true });
        }
        default:
            return functionDeploy(client, project, existing, { ...values, name: name as string, file: file as string });
    }
}

async function functionDeploy(
    client: OpenUpstreamClient,
    project: Project,
    existing: FunctionResource | undefined,
    flags: EnvironmentFlags & { name: string; file: string; memory?: string; 'cpu-ms'?: string; 'timeout-ms'?: string; concurrency?: string; origin?: string[]; 'no-origins'?: boolean },
): Promise<void> {
    if (flags.origin !== undefined && flags['no-origins'] === true) {
        return fail('--origin and --no-origins exclude each other');
    }
    const memoryMb = parseLimit('memory', flags.memory);
    const cpuMs = parseLimit('cpu-ms', flags['cpu-ms']);
    const timeoutMs = parseLimit('timeout-ms', flags['timeout-ms']);
    const concurrency = parseLimit('concurrency', flags.concurrency);
    const limit = [memoryMb, cpuMs, timeoutMs, concurrency].find((parsed) => !parsed.ok);
    if (limit !== undefined && !limit.ok) {
        return fail(limit.error);
    }
    const environment = await environmentFrom(existing === undefined ? undefined : { ...existing, databases: [] }, flags);
    const read = await readFile(flags.file).then(
        (bytes) => ({ ok: true as const, bytes }),
        (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
    );
    if (!read.ok) {
        return fail(`cannot read ${flags.file}: ${read.error}`);
    }
    const problem = componentProblem(flags.file, read.bytes.length);
    if (problem !== undefined) {
        return fail(problem);
    }
    const uploaded = await client.uploadFunctionComponent(project.id, read.bytes);
    if (!uploaded.ok) {
        return fail(uploaded.error.message);
    }
    const origins = flags['no-origins'] === true ? [] : flags.origin;
    const plan = planFunctionDeploy(existing, {
        name: flags.name,
        component: uploaded.value.digest,
        ...(memoryMb.ok && memoryMb.value !== undefined ? { memoryMb: memoryMb.value } : {}),
        ...(cpuMs.ok && cpuMs.value !== undefined ? { cpuMs: cpuMs.value } : {}),
        ...(timeoutMs.ok && timeoutMs.value !== undefined ? { timeoutMs: timeoutMs.value } : {}),
        ...(concurrency.ok && concurrency.value !== undefined ? { concurrency: concurrency.value } : {}),
        ...(origins === undefined ? {} : { origins: [...new Set(origins)] }),
        environment: { ...(environment.secrets === undefined ? {} : { secrets: environment.secrets }), ...(environment.variables === undefined ? {} : { variables: environment.variables }) },
    });
    const component = `${shortDigest(uploaded.value.digest)} (${formatBytes(uploaded.value.sizeBytes)})`;
    switch (plan.kind) {
        case 'unchanged':
            console.log(`${flags.name} is unchanged: it runs ${component} with these settings already.`);
            return;
        case 'create': {
            const created = await client.createFunction(project.id, plan.input);
            if (!created.ok) {
                return fail(created.error.message);
            }
            const made = created.value;
            console.log(`Created ${made.name}: ${component}, ${made.memoryMb} MB, ${made.cpuMs} ms CPU, ${made.timeoutMs} ms timeout, concurrency ${made.concurrency}`);
            console.log(`  serve it: oup route add <address> --function ${made.name}`);
            return;
        }
        case 'update': {
            const updated = await client.updateFunction(project.id, plan.functionId, plan.patch);
            if (!updated.ok) {
                return fail(updated.error.message);
            }
            console.log(`Changed ${flags.name}; the runner has it within a minute:`);
            for (const line of describeChange(existing as FunctionResource, plan.patch, uploaded.value.sizeBytes)) {
                console.log(`  ${line}`);
            }
            return;
        }
    }
}

async function job(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    // After `--`: the command of `deploy`, the args of `run`; never flags.
    const { flags, rest: trailing } = splitAtDashes(rest);
    const { values, positionals } = parseArgs({
        args: flags,
        allowPositionals: true,
        options: {
            project: { type: 'string' },
            image: { type: 'string' },
            schedule: { type: 'string' },
            'no-schedule': { type: 'boolean' },
            'time-zone': { type: 'string' },
            timeout: { type: 'string' },
            memory: { type: 'string' },
            cpu: { type: 'string' },
            'cpu-burst': { type: 'string' },
            site: { type: 'string' },
            'no-command': { type: 'boolean' },
            ...ENVIRONMENT_OPTIONS,
            'registry-user': { type: 'string' },
            'registry-password-stdin': { type: 'boolean' },
            'no-wait': { type: 'boolean' },
            tail: { type: 'string' },
            follow: { type: 'boolean', short: 'f' },
            timestamps: { type: 'boolean' },
        },
    });
    const [name, runId] = positionals;
    if (verb === undefined || !Object.hasOwn(JOB_FLAGS, verb) || (verb !== 'list' && name === undefined)) {
        return fail(USAGE);
    }
    const stray = strayFlag(verb as keyof typeof JOB_FLAGS, values);
    if (stray !== undefined || (trailing !== undefined && verb !== 'deploy' && verb !== 'run')) {
        return fail(`oup job ${verb} does not take ${stray === undefined ? 'arguments after --' : `--${stray}`}`);
    }
    const { client, project } = await inProject(values.project);
    const jobs = await client.listJobs(project.id);
    if (!jobs.ok) {
        return fail(jobs.error.message);
    }
    const existing = jobs.value.find((candidate) => candidate.name === name);
    const found = (): JobDetails => existing ?? fail(`no Job ${name} in ${project.name}`);
    switch (verb) {
        case 'list':
            console.log(jobs.value.length === 0 ? `No Jobs in ${project.name}.` : formatJobs(jobs.value).join('\n'));
            return;
        case 'show':
            return console.log(JSON.stringify(found(), null, 2));
        case 'runs': {
            const runs = await client.listJobRuns(project.id, found().id);
            if (!runs.ok) {
                return fail(runs.error.message);
            }
            console.log(runs.value.length === 0 ? `No runs of ${name} in the last day.` : formatRuns(runs.value).join('\n'));
            return;
        }
        case 'stop': {
            if (runId === undefined) {
                return fail(USAGE);
            }
            const stopped = await client.deleteJobRun(project.id, found().id, runId);
            return stopped.ok ? console.log(`Stopped and removed ${runId}.`) : fail(stopped.error.message);
        }
        case 'logs': {
            const tail = parseTail(values.tail);
            if (!tail.ok) {
                return fail(tail.error);
            }
            const jobId = found().id;
            const run = runId ?? (await newestRun(client, project, jobId, name as string));
            return printLogs(await client.jobRunLogs(project.id, jobId, run, logQuery(tail.value, values.follow)), {
                prefix: false,
                timestamps: values.timestamps === true,
            });
        }
        case 'delete': {
            const deleted = await client.deleteJob(project.id, found().id);
            return deleted.ok ? console.log(`Deleted ${name}; its runs stop within a minute.`) : fail(deleted.error.message);
        }
        case 'deploy':
            return jobDeploy(client, project, existing, { ...values, name: name as string, command: trailing });
        case 'run':
            return jobRun(client, project, found(), { env: values.env ?? [], args: trailing, wait: values['no-wait'] !== true });
        default:
            return fail(USAGE);
    }
}

/** The id of the Job's newest run; the API lists them newest first. */
async function newestRun(client: OpenUpstreamClient, project: Project, jobId: string, name: string): Promise<string> {
    const runs = await client.listJobRuns(project.id, jobId);
    if (!runs.ok) {
        return fail(runs.error.message);
    }
    return runs.value[0]?.id ?? fail(`no runs of ${name} in the last day`);
}

async function jobDeploy(
    client: OpenUpstreamClient,
    project: Project,
    existing: JobDetails | undefined,
    flags: {
        name: string;
        command: string[] | undefined;
        image?: string;
        schedule?: string;
        'no-schedule'?: boolean;
        'time-zone'?: string;
        timeout?: string;
        memory?: string;
        cpu?: string;
        'cpu-burst'?: string;
        site?: string;
        'no-command'?: boolean;
        'registry-user'?: string;
        'registry-password-stdin'?: boolean;
        'no-wait'?: boolean;
    } & EnvironmentFlags,
): Promise<void> {
    if (flags.image === undefined) {
        return fail('oup job deploy needs --image');
    }
    if (flags.command !== undefined && flags['no-command'] === true) {
        return fail('a command after -- and --no-command exclude each other');
    }
    if (flags.schedule !== undefined && flags['no-schedule'] === true) {
        return fail('--schedule and --no-schedule exclude each other');
    }
    if (flags.site !== undefined && !isSite(flags.site)) {
        return fail('--site takes a Site id, as oup sites lists them');
    }
    if (flags.command !== undefined && flags.command.length === 0) {
        return fail('nothing after --; leave it out to keep the command');
    }
    const registryAuth = await registryAuthFrom(flags);
    const environment = await environmentFrom(existing, flags);
    const timeoutSeconds = count('timeout', flags.timeout);
    const memoryMb = count('memory', flags.memory);
    const cpuMillicores = count('cpu', flags.cpu);
    const cpuBurst = cpuBurstFrom(flags['cpu-burst']);
    const schedule = flags['no-schedule'] === true ? null : flags.schedule;
    const desired: DesiredJob = {
        name: flags.name,
        image: flags.image,
        ...(flags['no-command'] === true ? { command: null } : flags.command === undefined ? {} : { command: flags.command }),
        ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
        ...(memoryMb === undefined ? {} : { memoryMb }),
        ...(cpuMillicores === undefined ? {} : { cpuMillicores }),
        ...(cpuBurst === undefined ? {} : { cpuBurst }),
        ...(schedule === undefined ? {} : { schedule }),
        ...(flags['time-zone'] === undefined ? {} : { timeZone: flags['time-zone'] }),
        ...(flags.site === undefined || !isSite(flags.site) ? {} : { homeSite: flags.site }),
        ...(registryAuth === undefined ? {} : { registryAuth }),
        environment,
    };
    const plan = planJobDeploy(existing, desired);
    const deployed =
        plan.kind === 'create'
            ? await client.createJob(project.id, plan.input)
            : plan.kind === 'update'
              ? await client.updateJob(project.id, plan.jobId, plan.patch)
              : await client.deployJob(project.id, plan.jobId);
    if (!deployed.ok) {
        return fail(deployed.error.message);
    }
    if (plan.kind === 'update') {
        reportRemoved(flags.name, existing, plan.patch);
    }
    const verb = plan.kind === 'create' ? 'Created' : plan.kind === 'update' ? 'Changed' : 'Deployed';
    const when = deployed.value.schedule === null ? 'on demand' : `on ${deployed.value.schedule} (${deployed.value.timeZone ?? 'UTC'})`;
    console.log(`${verb} ${flags.name}, ${when}: ${deployed.value.image} at ${deployed.value.imageDigest}`);
    if (flags['no-wait'] === true) {
        return;
    }
    const ready = await waitUntil(() => client.getJob(project.id, deployed.value.id), (current) => current.state === 'ready', {
        timeoutMs: 2 * 60_000,
        intervalMs: 3_000,
        report: (state) => console.log(`  ${state}`),
    });
    return ready.ok ? undefined : fail(`${flags.name} is not ready: ${ready.error}`);
}

/** Starts a One-off job and, unless told not to, waits for its outcome: exit 1 when it failed. */
async function jobRun(
    client: OpenUpstreamClient,
    project: Project,
    target: JobDetails,
    options: { readonly env: readonly string[]; readonly args: readonly string[] | undefined; readonly wait: boolean },
): Promise<void> {
    const env = parseEnv(options.env);
    if (!env.ok) {
        return fail(env.error);
    }
    const started = await client.startJobRun(project.id, target.id, {
        ...(options.args === undefined ? {} : { args: [...options.args] }),
        ...(Object.keys(env.value).length === 0 ? {} : { env: env.value }),
    });
    if (!started.ok) {
        return fail(started.error.message);
    }
    console.log(`Started ${started.value.id}`);
    if (!options.wait) {
        return;
    }
    // Pulling the image and scheduling the pod come before the Job's own timeout starts.
    const finished = await waitUntil(() => client.getJobRun(project.id, target.id, started.value.id), isFinished, {
        timeoutMs: (target.timeoutSeconds + 5 * 60) * 1000,
        intervalMs: 2_000,
        report: (state) => console.log(`  ${state}`),
    });
    if (!finished.ok) {
        return fail(`${started.value.id}: ${finished.error}`);
    }
    const outcome = outcomeOf(finished.value);
    return finished.value.state === 'succeeded' ? console.log(outcome) : fail(`${started.value.id} ${outcome}`);
}

/** The Service or Job a grant on a Key or a Mail domain is for, by its name in the Project. */
async function holderNamed(client: OpenUpstreamClient, project: Pick<Project, 'id' | 'name'>, flags: { readonly service?: string | undefined; readonly job?: string | undefined }): Promise<{ readonly id: string; readonly what: string }> {
    const wanted = grantHolder(flags.service, flags.job);
    if (!wanted.ok) {
        return fail(wanted.error);
    }
    const listed = wanted.value.holder === 'service' ? await client.listServices(project.id) : await client.listJobs(project.id);
    if (!listed.ok) {
        return fail(listed.error.message);
    }
    const what = `the ${wanted.value.holder === 'service' ? 'Service' : 'Job'} ${wanted.value.name}`;
    const found = listed.value.find((candidate) => candidate.name === wanted.value.name);
    return found === undefined ? fail(`no ${what.slice(4)} in ${project.name}`) : { id: found.id, what };
}

/** `oup key`: a Project's Keys (decision 167). No verb shows or takes key material: it never leaves the platform. */
async function key(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { project: { type: 'string' }, service: { type: 'string' }, job: { type: 'string' }, access: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' } },
    });
    const [name] = positionals;
    if (verb === undefined || (verb !== 'list' && name === undefined)) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const list = async (): Promise<Key[]> => {
        const keys = await client.listKeys(project.id);
        return keys.ok ? keys.value : fail(keys.error.message);
    };
    /** The Key `name` of the Project, for the verbs that act on one. */
    const named = async (): Promise<Key> => (await list()).find((candidate) => candidate.name === name) ?? fail(`no Key ${name} in ${project.name}`);
    switch (verb) {
        case 'list': {
            const keys = await list();
            return console.log(keys.length === 0 ? `No Keys in ${project.name}.` : formatKeys(keys).join('\n'));
        }
        case 'create': {
            const created = await client.createKey(project.id, { name: name as string });
            return created.ok ? console.log(`Created the Key ${created.value.name} in ${project.name}.`) : fail(created.error.message);
        }
        case 'show':
            return console.log(formatKey(await named()).join('\n'));
        case 'rotate': {
            const rotated = await client.rotateKey(project.id, (await named()).id);
            return rotated.ok
                ? console.log(`${rotated.value.name} is at version ${rotated.value.version}; what older versions encrypted still decrypts.`)
                : fail(rotated.error.message);
        }
        case 'delete': {
            const deleted = await client.deleteKey(project.id, (await named()).id);
            return deleted.ok ? console.log(deletionNotice(deleted.value, project.name)) : fail(deleted.error.message);
        }
        case 'restore': {
            const restored = await client.restoreKey(project.id, (await named()).id);
            return restored.ok ? console.log(`Restored ${restored.value.name} in ${project.name}; it is active again.`) : fail(restored.error.message);
        }
        case 'grant': {
            const access = parseKeyAccess(values.access);
            if (!access.ok) {
                return fail(access.error);
            }
            const { id, what } = await holderNamed(client, project, values);
            const granted = await client.putKeyGrant(project.id, (await named()).id, id, { access: access.value });
            return granted.ok
                ? console.log(
                      `${what[0]?.toUpperCase()}${what.slice(1)} may ${access.value === 'both' ? 'encrypt and decrypt' : access.value} with ${name}.` +
                          (values.service === undefined ? '' : ' Its first grant on any Key restarts the Service once, to give its pods their token.'),
                  )
                : fail(granted.error.message);
        }
        case 'log': {
            const limit = parseCallLimit(values.limit);
            if (!limit.ok) {
                return fail(limit.error);
            }
            const calls = await client.listKeyCalls(project.id, (await named()).id, { limit: limit.value });
            if (!calls.ok) {
                return fail(calls.error.message);
            }
            if (values.json === true) {
                return console.log(JSON.stringify(calls.value, null, 2));
            }
            return console.log(calls.value.length === 0 ? `No calls of ${name} in the last 30 days.` : formatKeyCalls(calls.value).join('\n'));
        }
        case 'revoke': {
            const { id, what } = await holderNamed(client, project, values);
            const revoked = await client.deleteKeyGrant(project.id, (await named()).id, id);
            return revoked.ok ? console.log(`Took the grant on ${name} from ${what}; its next call is refused.`) : fail(revoked.error.message);
        }
        default:
            return fail(USAGE);
    }
}

async function secret(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' } } });
    const [name] = positionals;
    if (verb !== 'list' && name === undefined) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    switch (verb) {
        case 'list': {
            const secrets = await client.listSecrets(project.id);
            if (!secrets.ok) {
                return fail(secrets.error.message);
            }
            console.log(secrets.value.length === 0 ? `No Secrets in ${project.name}.` : formatSecrets(secrets.value).join('\n'));
            return;
        }
        case 'set': {
            const value = await readSecretValue(`Value of ${name}: `);
            if (value === undefined) {
                return fail('cancelled');
            }
            // Most likely a pipe that was forgotten (CI, </dev/null); an empty value would replace the real one.
            if (value === '') {
                return fail(`no value for ${name} on stdin; pipe it in, e.g. printf %s "$VALUE" | oup secret set ${name}`);
            }
            const stored = await client.putSecret(project.id, { name: name as string, value });
            return stored.ok ? console.log(secretSetMessage(stored.value, project.name)) : fail(stored.error.message);
        }
        case 'delete': {
            const deleted = await client.deleteSecret(project.id, name as string);
            return deleted.ok ? console.log(`Deleted ${name} from ${project.name}.`) : fail(deleted.error.message);
        }
        default:
            return fail(USAGE);
    }
}

/**
 * `oup bucket`: the linked Project's Buckets. Only `show-access-key` prints
 * the Bucket's secret, and `export-env` writes it into a file without
 * showing it (decision 133).
 */
async function bucket(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' }, file: { type: 'string' } } });
    const [name] = positionals;
    if (verb === undefined || (verb !== 'list' && name === undefined) || (values.file !== undefined && verb !== 'export-env')) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const list = async (): Promise<Bucket[]> => {
        const buckets = await client.listBuckets(project.id);
        return buckets.ok ? buckets.value : fail(buckets.error.message);
    };
    /** The Bucket `name` of the Project, for the verbs that act on one. */
    const named = async (): Promise<Bucket> => (await list()).find((candidate) => candidate.name === name) ?? fail(`no Bucket ${name} in ${project.name}`);
    /** The same with its access. */
    const details = async (): Promise<BucketDetails> => {
        const read = await client.getBucket(project.id, (await named()).id);
        return read.ok ? read.value : fail(read.error.message);
    };
    switch (verb) {
        case 'list': {
            const buckets = await list();
            console.log(buckets.length === 0 ? `No Buckets in ${project.name}.` : buckets.map((b) => `${b.name.padEnd(32)} ${b.createdAt}`).join('\n'));
            return;
        }
        case 'create': {
            const created = await client.createBucket(project.id, { name: name as string });
            return created.ok
                ? console.log(`Created ${created.value.name} in ${project.name}: S3 endpoint ${s3Endpoint(created.value.name, created.value.access.endpoint)}`)
                : fail(created.error.message);
        }
        case 'show': {
            const { access, createdAt } = await details();
            console.log(
                [
                    `Name:           ${name}`,
                    `S3 endpoint:    ${s3Endpoint(name as string, access.endpoint)}   (virtual-hosted style: https://${new URL(access.endpoint).host})`,
                    `Region:         ${access.region}`,
                    `Access key id:  ${access.accessKeyId}`,
                    `Created:        ${createdAt}`,
                ].join('\n'),
            );
            return;
        }
        case 'show-access-key': {
            const { access } = await details();
            if (access.secretAccessKey === undefined) {
                return fail("this API key may not read the Bucket's key; it needs openupstream:write");
            }
            console.log(`Access key id:      ${access.accessKeyId}\nSecret access key:  ${access.secretAccessKey}`);
            return;
        }
        case 'export-env': {
            const entries = bucketEnv(await details());
            if (!entries.ok) {
                return fail(entries.error);
            }
            const path = resolve(values.file ?? '.env');
            // Only a file that is not there reads as empty: one that cannot be read is not written over.
            const before = await readFile(path, 'utf8').catch((error: unknown) =>
                error instanceof Error && 'code' in error && error.code === 'ENOENT' ? '' : fail(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`),
            );
            // A file holds one Bucket's variables: their names are the same for every Bucket.
            const other = bucketIn(before);
            const written = await writeFile(path, mergeEnv(before, entries.value), { mode: 0o600 }).then(
                () => undefined,
                (error: unknown) => (error instanceof Error ? error.message : String(error)),
            );
            if (written !== undefined) {
                return fail(`cannot write ${path}: ${written}`);
            }
            console.log(`Wrote ${entries.value.map((entry) => entry.name).join(', ')} to ${path}. It holds the Bucket's secret: keep it out of git.`);
            if (other !== undefined && other !== name) {
                console.log(`They replace those of the Bucket ${other}, which the file held: use --file for a file per Bucket.`);
            }
            return;
        }
        case 'delete': {
            const deleted = await client.deleteBucket(project.id, (await named()).id);
            return deleted.ok ? console.log(`Deleted ${name} and every object in it.`) : fail(deleted.error.message);
        }
        default:
            return fail(USAGE);
    }
}

/** `oup domain`: the linked Project's Domains; a custom one is claimed, proven with a DNS record, and deleted (decision 135). */
async function domain(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' } } });
    const [typed] = positionals;
    if (verb === undefined || !['list', 'add', 'verify', 'point', 'delete'].includes(verb) || (verb !== 'list' && typed === undefined)) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const listed = await client.listDomains(project.id);
    const domains = listed.ok ? listed.value : fail(listed.error.message);
    if (verb === 'list') {
        console.log(formatDomains(domains).join('\n'));
        return;
    }
    const hostname = hostnameOf(typed as string);
    const records = (claimed: Domain): string => dnsRecords(claimed, ingressOf(domains)).join('\n');
    const warnOfCaa = (domain: Domain): void => {
        const advice = certificateAdvice(domain);
        if (advice !== undefined) {
            console.log(advice);
        }
    };
    if (verb === 'add') {
        const problem = hostnameProblem(hostname);
        if (problem !== undefined) {
            return fail(problem);
        }
        const created = await client.createDomain(project.id, { hostname });
        if (!created.ok) {
            return fail(created.error.message);
        }
        const advice = hostedAdvice(created.value);
        if (advice !== undefined || dnsRecords(created.value, undefined).length === 0) {
            console.log(`Added ${hostname} to ${project.name}.${advice === undefined ? ' It is verified.' : `\n${advice}`}`);
            if (dnsRecords(created.value, undefined).length > 0) {
                console.log(`To serve it before that, publish these records at its present DNS provider, then run: oup domain verify ${hostname}\n${records(created.value)}`);
            }
            warnOfCaa(created.value);
            return;
        }
        console.log(`Added ${hostname} to ${project.name}. Publish these DNS records, then run: oup domain verify ${hostname}\n${records(created.value)}`);
        console.log('The TXT record proves the domain is yours; the CNAME brings its traffic here. Publish the CNAME before the first Route: the certificate is requested then.');
        return;
    }
    const found = domainNamed(domains, hostname, project.name);
    if (!found.ok) {
        return fail(found.error);
    }
    if (verb === 'point') {
        const pointed = await client.pointDomain(project.id, found.value.id);
        if (!pointed.ok) {
            return fail(pointed.error.message);
        }
        console.log(hostedAdvice(pointed.value) ?? `${hostname} points here.`);
        return warnOfCaa(pointed.value);
    }
    if (verb === 'verify') {
        if (found.value.kind === 'default' || found.value.verification.state === 'verified') {
            console.log(`${hostname} is ${found.value.kind === 'default' ? "the Project's default Domain and needs no proof" : 'verified already'}.`);
            return warnOfCaa(found.value);
        }
        const verified = await client.verifyDomain(project.id, found.value.id);
        if (verified.ok) {
            console.log(`${hostname} is verified: its Routes are served.`);
            return warnOfCaa(verified.value);
        }
        return fail([verified.error.message, hostedAdvice(found.value), records(found.value)].filter((part) => part !== undefined && part !== '').join('\n'));
    }
    const deleted = await client.deleteDomain(project.id, found.value.id);
    return deleted.ok ? console.log(`Deleted ${hostname} and its Routes from ${project.name}.`) : fail(deleted.error.message);
}

const orFail = <T>(result: Result<T, string>): T => (result.ok ? result.value : fail(result.error));

/** `oup dns`: the domains whose DNS records the linked Project keeps here (decision 264). */
async function dns(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { project: { type: 'string' }, confirm: { type: 'string' }, ttl: { type: 'string' }, domain: { type: 'string' } },
    });
    // What each command takes: how many words at least and at most, and which flags.
    const forms: Record<string, readonly [number, number, readonly string[]]> = {
        list: [0, 0, []],
        add: [1, 1, []],
        show: [1, 1, []],
        verify: [1, 1, []],
        delete: [1, 1, ['confirm']],
        import: [2, 2, []],
        export: [1, 1, []],
        dnssec: [2, 2, []],
        record: [2, Infinity, ['ttl', 'domain']],
    };
    const [least, most, flags] = forms[verb ?? ''] ?? fail(USAGE);
    const given = (['confirm', 'ttl', 'domain'] as const).filter((flag) => values[flag] !== undefined);
    if (positionals.length < least || positionals.length > most || given.some((flag) => !flags.includes(flag))) {
        return fail(USAGE);
    }
    if (verb === 'record') {
        return dnsRecord(positionals, values);
    }
    const [first = '', second = ''] = positionals;
    if (verb === 'dnssec' && !['on', 'off', 'show'].includes(first)) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const show = (zone: DnsZone): void => console.log([formatZones([zone])[0], ...zoneAdvice(zone), ...(zone.verification.state === 'pending' ? [] : dnssecReport(zone, new Date()))].join('\n\n'));
    if (verb === 'add') {
        const domain = hostnameOf(first);
        const problem = hostnameProblem(domain);
        if (problem !== undefined) {
            return fail(problem);
        }
        const created = await client.createDnsZone(project.id, { domain });
        return created.ok ? console.log([`Added ${domain} to ${project.name}. Nothing changes for it until you change its nameservers.`, ...zoneAdvice(created.value)].join('\n\n')) : fail(created.error.message);
    }
    const listed = await client.listDnsZones(project.id);
    const zones = listed.ok ? listed.value : fail(listed.error.message);
    if (verb === 'list') {
        console.log(zones.length === 0 ? `${project.name} has no domain with DNS here; add one with oup dns add <domain>` : formatZones(zones).join('\n'));
        return;
    }
    const zone = orFail(zoneNamed(zones, hostnameOf(verb === 'dnssec' ? second : first), project.name));
    switch (verb) {
        case 'show':
            return show(zone);
        case 'verify': {
            if (zone.verification.state === 'verified') {
                return show(zone);
            }
            const verified = await client.verifyDnsZone(project.id, zone.id);
            if (!verified.ok) {
                return fail(verified.error.message);
            }
            const { merged } = verified.value;
            console.log(`${zone.domain} is verified.${merged.length === 0 ? '' : ` The records of ${merged.join(', ')} moved into it.`}`);
            return console.log(['', ...zoneAdvice(verified.value)].join('\n'));
        }
        case 'delete': {
            if (zone.verification.state === 'verified' && values.confirm !== zone.domain) {
                return fail(deleteWarning(zone));
            }
            const deleted = await client.deleteDnsZone(project.id, zone.id, values.confirm);
            return deleted.ok ? console.log(`Deleted ${zone.domain} and its DNS records from ${project.name}.`) : fail(deleted.error.message);
        }
        case 'import': {
            const read = await readFile(second, 'utf8').then(ok, (error: unknown) => err(`cannot read ${second}: ${error instanceof Error ? error.message : String(error)}`));
            const imported = await client.importDnsZone(project.id, zone.id, { zoneFile: orFail(read) });
            return imported.ok ? console.log(importReport(imported.value, zone.domain)) : fail(imported.error.message);
        }
        case 'export': {
            const exported = await client.exportDnsZone(project.id, zone.id);
            return exported.ok ? void process.stdout.write(exported.value.zoneFile) : fail(exported.error.message);
        }
        default: {
            const changed = first === 'show' ? undefined : first === 'on' ? await client.startDnssec(project.id, zone.id) : await client.stopDnssec(project.id, zone.id);
            const now = changed === undefined ? zone : changed.ok ? changed.value : fail(changed.error.message);
            return console.log(dnssecReport(now, new Date()).join('\n\n'));
        }
    }
}

/** `oup dns record`: a record is named in full, as `dig` takes it; its domain is the closest one of the Project's. */
async function dnsRecord(words: readonly string[], values: { readonly project?: string | undefined; readonly ttl?: string | undefined; readonly domain?: string | undefined }): Promise<void> {
    const [verb = '', typed = '', typedType, ...valueWords] = words;
    const listing = verb === 'list';
    if (!['list', 'add', 'set', 'delete'].includes(verb) || (listing && (words.length !== 2 || values.domain !== undefined)) || ((listing || verb === 'delete') && values.ttl !== undefined)) {
        return fail(USAGE);
    }
    const type = listing ? undefined : orFail(recordType(typedType));
    const value = type === undefined || (verb === 'delete' && valueWords.length === 0) ? undefined : orFail(recordValue(type, valueWords));
    const ttl = orFail(parseTtl(values.ttl));
    const { client, project } = await inProject(values.project);
    const listed = await client.listDnsZones(project.id);
    const zones = listed.ok ? listed.value : fail(listed.error.message);
    const { zone, name } = type === undefined ? { zone: orFail(zoneNamed(zones, hostnameOf(typed), project.name)), name: '@' } : orFail(recordPlace(zones, typed, values.domain, project.name));
    const records = async (): Promise<DnsRecord[]> => {
        const read = await client.listDnsRecords(project.id, zone.id);
        return read.ok ? read.value : fail(read.error.message);
    };
    if (type === undefined) {
        const all = await records();
        console.log(all.length === 0 ? `${zone.domain} has no records yet` : formatRecords(all, zone).join('\n'));
        return;
    }
    if (verb === 'delete') {
        const record = orFail(recordMeant(await records(), { name, type, value }, zone.domain));
        const deleted = await client.deleteDnsRecord(project.id, zone.id, record.id);
        return deleted.ok ? console.log(`Deleted ${recordText(record, zone.domain)}.`) : fail(deleted.error.message);
    }
    const all = verb === 'set' ? await records() : [];
    const [old, ...more] = all.filter((record) => record.name === name && record.type === type);
    if (more.length > 0) {
        return fail(`${fullName(name, zone.domain)} ${type} has ${more.length + 1} records, and set changes a single one: use oup dns record delete and add`);
    }
    const kept = ttl ?? old?.ttl;
    const input = { name, type, ...(value === undefined ? {} : { value }), ...(kept === undefined ? {} : { ttl: kept }) };
    const saved = old === undefined ? await client.createDnsRecord(project.id, zone.id, input) : await client.updateDnsRecord(project.id, zone.id, old.id, input);
    if (!saved.ok) {
        return fail(saved.error.message);
    }
    const state = dnsZoneState(zone);
    console.log(
        `${old === undefined ? 'Added' : 'Changed to'} ${recordText(saved.value, zone.domain)}, TTL ${saved.value.ttl}.${state === 'active' || state === 'partly' ? ' The nameservers have it within a minute.' : ` It is answered once ${zone.domain} uses our nameservers: oup dns show ${zone.domain}`}`,
    );
}

/** `oup mail send`: one Message from a verified Mail domain (decision 242). */
async function mailSend(args: string[]): Promise<void> {
    const many = { type: 'string', multiple: true } as const;
    const one = { type: 'string' } as const;
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { project: one, from: one, to: many, cc: many, bcc: many, 'reply-to': many, subject: one, text: one, 'text-file': one, 'html-file': one, attach: many },
    });
    if (positionals.length > 0 || values.from === undefined || values.to === undefined || values.subject === undefined || (values.text !== undefined && values['text-file'] !== undefined)) {
        return fail(USAGE);
    }
    const read = async (path: string): Promise<Buffer> => {
        const found = await readFile(path).then(
            (bytes) => ({ bytes }),
            (error: unknown) => ({ problem: error instanceof Error ? error.message : String(error) }),
        );
        return 'bytes' in found ? found.bytes : fail(`cannot read ${path}: ${found.problem}`);
    };
    const text = values['text-file'] === undefined ? values.text : (await read(values['text-file'])).toString('utf8');
    const html = values['html-file'] === undefined ? undefined : (await read(values['html-file'])).toString('utf8');
    if (text === undefined && html === undefined) {
        return fail('give the text with --text or --text-file, HTML with --html-file, or both');
    }
    const attachments = await Promise.all((values.attach ?? []).map(async (path) => ({ filename: basename(path), content: (await read(path)).toString('base64') })));
    const { client, project } = await inProject(values.project);
    const sent = await client.sendMail(project.id, mailMessage({ ...values, from: values.from, to: values.to, subject: values.subject, replyTo: values['reply-to'], text, html, attachments }));
    if (!sent.ok) {
        return fail(sent.error.message);
    }
    const suppressed = sent.value.suppressed ?? [];
    console.log(`Queued as ${sent.value.id}; oup mail log --message ${sent.value.id} shows what becomes of it.${suppressed.length === 0 ? '' : ` Not sent to ${suppressed.join(', ')}: on the Suppression list.`}`);
}

/** `oup mail status`: the Account's send limit and pause (decision 266). */
async function mailStatus(args: string[]): Promise<void> {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: 'string' } } });
    if (positionals.length > 0) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const sending = await client.getMailSending(project.id);
    return sending.ok ? console.log(formatMailSending(sending.value, `The Account of ${project.name}`).join('\n')) : fail(sending.error.message);
}

/** `oup mail log`: the Delivery events (decision 265). */
async function mailLog(args: string[]): Promise<void> {
    const one = { type: 'string' } as const;
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: one, limit: one, message: one, recipient: one, type: one } });
    if (positionals.length > 0) {
        return fail(USAGE);
    }
    const query = mailLogQuery(values);
    if (!query.ok) {
        return fail(query.error);
    }
    const { client, project } = await inProject(values.project);
    const events = await client.listMailEvents(project.id, query.value);
    return events.ok ? console.log(formatMailEvents(events.value).join('\n') || 'No events.') : fail(events.error.message);
}

/** `oup mail suppression`: the addresses nothing is sent to any more. */
async function mailSuppression(args: string[]): Promise<void> {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: 'string' } } });
    const [verb, address, ...extra] = positionals;
    if (extra.length > 0 || !((verb === 'list' && address === undefined) || (verb === 'remove' && address !== undefined))) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    if (address !== undefined) {
        const removed = await client.deleteMailSuppression(project.id, address);
        return removed.ok
            ? console.log(`${address} is off the Suppression list; ${project.name} can send to it again.`)
            : fail(removed.error.status === 404 ? `${address} is not on the Suppression list of ${project.name}` : removed.error.message);
    }
    // Page after page: a list that ends in the middle would look complete.
    let before: string | undefined;
    let shown = 0;
    for (;;) {
        const page = await client.listMailSuppressions(project.id, { limit: MAIL_LIMITS.maxListed, ...(before === undefined ? {} : { before }) });
        const entries = page.ok ? page.value : fail(page.error.message);
        shown += entries.length;
        if (entries.length > 0) {
            console.log(formatMailSuppressions(entries).join('\n'));
        }
        before = entries.at(-1)?.id;
        if (entries.length < MAIL_LIMITS.maxListed) {
            return shown === 0 ? console.log('No address is suppressed.') : undefined;
        }
    }
}

/** `oup mail webhook`: where the Delivery events are sent. */
async function mailWebhook(args: string[]): Promise<void> {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: 'string' } } });
    const [verb = '', url, ...extra] = positionals;
    if (extra.length > 0 || !['show', 'set', 'rotate', 'delete'].includes(verb) || (verb === 'set') !== (url !== undefined)) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const none = `${project.name} has no webhook for Mail; oup mail webhook set <https url>`;
    if (verb === 'delete') {
        const deleted = await client.deleteMailWebhook(project.id);
        return deleted.ok ? console.log(`Deleted the webhook of ${project.name}; the events stay in oup mail log.`) : fail(deleted.error.status === 404 ? none : deleted.error.message);
    }
    const answer = await (url !== undefined ? client.putMailWebhook(project.id, { url }) : verb === 'rotate' ? client.rotateMailWebhookSecret(project.id) : client.getMailWebhook(project.id));
    if (!answer.ok) {
        return fail(answer.error.status === 404 && url === undefined ? none : answer.error.message);
    }
    console.log(formatMailWebhook(answer.value).join('\n'));
    if (verb === 'rotate') {
        console.log(`  The old secret signs beside it for ${MAIL_LIMITS.webhookSecretOverlapHours} hours.`);
    }
}

/** `oup mail grant` and `revoke`: which Services and Jobs send from a Mail domain (decision 242). */
async function mailGrant(verb: 'grant' | 'revoke', args: string[]): Promise<void> {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: 'string' }, service: { type: 'string' }, job: { type: 'string' } } });
    const [typed, ...extra] = positionals;
    if (typed === undefined || extra.length > 0) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const { id, what } = await holderNamed(client, project, values);
    const listed = await client.listMailDomains(project.id);
    const found = mailDomainNamed(listed.ok ? listed.value : fail(listed.error.message), hostnameOf(typed), project.name);
    if (!found.ok) {
        return fail(found.error);
    }
    if (verb === 'revoke') {
        const revoked = await client.deleteMailGrant(project.id, found.value.id, id);
        return revoked.ok
            ? console.log(`Took the grant on ${found.value.domain} from ${what}; its next call is refused.`)
            : fail(revoked.error.status === 404 ? `${what} has no grant on ${found.value.domain}` : revoked.error.message);
    }
    const granted = await client.putMailGrant(project.id, found.value.id, id);
    return granted.ok
        ? console.log(
              `${what[0]?.toUpperCase()}${what.slice(1)} may send from ${found.value.domain}.` +
                  (values.service === undefined ? '' : ' Its first grant on any Mail domain restarts the Service once, to give its pods their token.'),
          )
        : fail(granted.error.message);
}

/** `oup mail`: the domains the linked Project sends e-mail from (decision 241), and sending from them. */
async function mail(args: string[]): Promise<void> {
    const [noun, verb, ...rest] = args;
    if (noun === 'send') {
        return mailSend(args.slice(1));
    }
    if (noun === 'status') {
        return mailStatus(args.slice(1));
    }
    if (noun === 'log') {
        return mailLog(args.slice(1));
    }
    if (noun === 'suppression') {
        return mailSuppression(args.slice(1));
    }
    if (noun === 'webhook') {
        return mailWebhook(args.slice(1));
    }
    if (noun === 'grant' || noun === 'revoke') {
        return mailGrant(noun, args.slice(1));
    }
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' }, bounce: { type: 'string' } } });
    const [typed] = positionals;
    if (
        noun !== 'domain' ||
        verb === undefined ||
        !['list', 'add', 'show', 'verify', 'delete'].includes(verb) ||
        (verb !== 'list' && typed === undefined) ||
        (verb !== 'add' && values.bounce !== undefined)
    ) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const name = hostnameOf(typed ?? '');
    if (verb === 'add') {
        const problem = hostnameProblem(name);
        if (problem !== undefined) {
            return fail(problem);
        }
        const created = await client.createMailDomain(project.id, { domain: name, ...(values.bounce === undefined ? {} : { bounceLabel: values.bounce }) });
        if (!created.ok) {
            return fail(created.error.message);
        }
        console.log(`Added the Mail domain ${name} to ${project.name}. Publish these DNS records:\n${formatMailRecords(created.value.records).join('\n')}`);
        console.log(`It is verified by itself once both DKIM records are found; oup mail domain verify ${name} looks now.`);
        return;
    }
    const listed = await client.listMailDomains(project.id);
    const domains = listed.ok ? listed.value : fail(listed.error.message);
    if (verb === 'list') {
        console.log(formatMailDomains(domains).join('\n'));
        return;
    }
    const found = mailDomainNamed(domains, name, project.name);
    if (!found.ok) {
        return fail(found.error);
    }
    if (verb === 'delete') {
        const deleted = await client.deleteMailDomain(project.id, found.value.id);
        return deleted.ok ? console.log(`Deleted the Mail domain ${name} from ${project.name}. Its DNS records can go too.`) : fail(deleted.error.message);
    }
    const looked = verb === 'show' ? undefined : await client.verifyMailDomain(project.id, found.value.id);
    const current = looked === undefined ? found.value : looked.ok ? looked.value : fail(looked.error.message);
    const report = `${name}: ${mailDomainState(current)}\n${[...formatMailRecords(current.records), ...formatMailGrants(current)].join('\n')}`;
    // `verify` in a script: its exit code says whether the domain is verified.
    return verb === 'verify' && current.verification.state === 'pending' ? fail(report) : console.log(report);
}

/** `oup route`: what is served where. A Route is named by its address, `<hostname>/<path>`, or `/<path>` on the default Domain. */
async function route(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { project: { type: 'string' }, bucket: { type: 'string' }, service: { type: 'string' }, function: { type: 'string' }, spa: { type: 'boolean' } },
    });
    const [address] = positionals;
    const target = values.bucket !== undefined || values.service !== undefined || values.function !== undefined || values.spa !== undefined;
    if (verb === undefined || !['list', 'add', 'delete'].includes(verb) || (verb !== 'list' && address === undefined) || (verb !== 'add' && target)) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const listed = await client.listDomains(project.id);
    const domains = listed.ok ? listed.value : fail(listed.error.message);
    const routesOf = async (domainId: string): Promise<Route[]> => {
        const routes = await client.listRoutes(project.id, domainId);
        return routes.ok ? routes.value : fail(routes.error.message);
    };
    const buckets = async (): Promise<Bucket[]> => {
        const all = await client.listBuckets(project.id);
        return all.ok ? all.value : fail(all.error.message);
    };
    const services = async (): Promise<ServiceDetails[]> => {
        const all = await client.listServices(project.id);
        return all.ok ? all.value : fail(all.error.message);
    };
    const functions = async (): Promise<FunctionResource[]> => {
        const all = await client.listFunctions(project.id);
        return all.ok ? all.value : fail(all.error.message);
    };
    if (verb === 'list') {
        const [routes, allBuckets, allServices, allFunctions] = await Promise.all([Promise.all(domains.map((each) => routesOf(each.id))), buckets(), services(), functions()]);
        const lines = formatRoutes(domains, Object.fromEntries(domains.map((each, index) => [each.id, routes[index] ?? []])), allBuckets, allServices, allFunctions);
        console.log(lines.length === 0 ? `No Routes in ${project.name}: every path answers 404.` : lines.join('\n'));
        return;
    }
    const named = parseAddress(address as string, domains, project.name);
    if (!named.ok) {
        return fail(named.error);
    }
    const { domain: at, pathPrefix } = named.value;
    const where = `${at.hostname}${pathPrefix}`;
    if (verb === 'add') {
        // Only the list the Route's target is in.
        const input = routeInput(
            pathPrefix,
            values,
            values.bucket === undefined ? [] : await buckets(),
            values.service === undefined ? [] : await services(),
            project.name,
            values.function === undefined ? [] : await functions(),
        );
        if (!input.ok) {
            return fail(input.error);
        }
        const created = await client.createRoute(project.id, at.id, input.value);
        if (!created.ok) {
            return fail(routeRefusal(created.error.message, values));
        }
        const pending = at.kind === 'custom' && at.verification.state === 'pending';
        console.log(pending ? `Added the Route ${where}. It is served once the Domain is verified${hostedAdvice(at) === undefined ? `: oup domain verify ${at.hostname}` : `.\n${hostedAdvice(at)}`}` : `Added the Route: https://${where} is served within a minute.`);
        return;
    }
    const existing = (await routesOf(at.id)).find((candidate) => candidate.pathPrefix === pathPrefix);
    if (existing === undefined) {
        return fail(`no Route ${where} in ${project.name}; oup route list shows them`);
    }
    const deleted = await client.deleteRoute(project.id, at.id, existing.id);
    return deleted.ok ? console.log(`Deleted the Route ${where}; what it went to stays.`) : fail(deleted.error.message);
}

/** `oup usage`: what the linked Project's Resources use now of what they were given (decision 124); not what is billed. */
/** `oup member`: the Account's Members, their roles and grants, removing one, leaving. */
async function member(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { account: { type: 'string' }, database: { type: 'string' }, project: { type: 'string' } },
    });
    const [email, word, ...extra] = positionals;
    const arity = { list: 0, leave: 0, remove: 1, role: 2, grant: 2, revoke: 1, invite: 2, invitations: 0, reinvite: 1, uninvite: 1 }[verb ?? ''];
    if (arity === undefined || positionals.length !== arity || extra.length > 0) {
        return fail(USAGE);
    }
    const onDatabase = verb === 'grant' || verb === 'revoke';
    if (onDatabase && values.database === undefined) {
        return fail(`oup member ${verb} needs --database <name>`);
    }
    if (onDatabase ? values.account !== undefined : values.database !== undefined || values.project !== undefined) {
        return fail(onDatabase ? `oup member ${verb} acts in the Database's Account; it takes no --account` : `oup member ${verb} takes no --database or --project`);
    }
    if (onDatabase) {
        return memberGrant(verb, email ?? '', word, values.database ?? '', values.project);
    }
    const client = await apiClient();
    const account = accountFor(await listAccounts(client), values.account);
    if (!account.ok) {
        return fail(account.error);
    }
    const refusal = (error: { status: number; message: string }) =>
        fail(error.status === 409 ? `${error.message}\n  ${LAST_OWNER_HINT}` : error.message);
    if (verb === 'invite' || verb === 'invitations' || verb === 'reinvite' || verb === 'uninvite') {
        return memberInvitations(client, account.value, verb, email ?? '', word);
    }
    if (verb === 'leave') {
        const left = await client.removeMember(account.value.id, 'me');
        return left.ok ? console.log(`You left the Account ${account.value.name}.`) : refusal(left.error);
    }
    const members = await client.listMembers(account.value.id);
    if (!members.ok) {
        return fail(members.error.message);
    }
    if (verb === 'list') {
        return console.log(formatMembers(members.value).join('\n'));
    }
    const target = memberByEmail(members.value, email ?? '');
    if (!target.ok) {
        return fail(target.error);
    }
    if (verb === 'remove') {
        const removed = await client.removeMember(account.value.id, target.value.id);
        return removed.ok
            ? console.log(`Removed ${target.value.email} from ${account.value.name}; their Postgres roles in its Databases are dropped.`)
            : refusal(removed.error);
    }
    const parsed = parseRole(word);
    if (!parsed.ok) {
        return fail(parsed.error);
    }
    const changed = await client.updateMember(account.value.id, target.value.id, { role: parsed.value });
    if (!changed.ok) {
        return refusal(changed.error);
    }
    return console.log(
        changed.value.role === null
            ? `${changed.value.email} now has no role in ${account.value.name}, only their grants; their Postgres roles beyond those are dropped.`
            : `${changed.value.email} is now ${changed.value.role} of ${account.value.name}.`,
    );
}

/** `oup member invite|invitations|reinvite|uninvite`: invitations into the Account (decision 142), owners only. */
async function memberInvitations(
    client: OpenUpstreamClient,
    account: Account,
    verb: 'invite' | 'invitations' | 'reinvite' | 'uninvite',
    email: string,
    word: string | undefined,
): Promise<void> {
    if (verb === 'invite') {
        const role = parseInvitationRole(word);
        if (!role.ok) {
            return fail(role.error);
        }
        const invited = await client.createInvitation(account.id, { email, role: role.value });
        return invited.ok
            ? console.log(`Invited ${invited.value.email} to ${account.name} as ${role.value}; the link in the e-mail works until ${invited.value.expiresAt}.`)
            : fail(invited.error.message);
    }
    const invitations = await client.listInvitations(account.id);
    if (!invitations.ok) {
        return fail(invitations.error.message);
    }
    if (verb === 'invitations') {
        return console.log(invitations.value.length === 0 ? `No pending invitations in ${account.name}.` : formatInvitations(invitations.value, new Date()).join('\n'));
    }
    const target = invitationByEmail(invitations.value, email);
    if (!target.ok) {
        return fail(target.error);
    }
    if (verb === 'reinvite') {
        const resent = await client.resendInvitation(account.id, target.value.id);
        return resent.ok ? console.log(`Sent the invitation to ${resent.value.email} again; the old link no longer works, the new one until ${resent.value.expiresAt}.`) : fail(resent.error.message);
    }
    const revoked = await client.revokeInvitation(account.id, target.value.id);
    return revoked.ok ? console.log(`Revoked the invitation of ${target.value.email}; its link no longer works.`) : fail(revoked.error.message);
}

/** `oup token`: the Account's tokens (decision 144); create and roll print the secret alone on stdout. */
async function token(args: string[]): Promise<void> {
    const [verb, ...rest] = args;
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
            account: { type: 'string' },
            database: { type: 'string' },
            project: { type: 'string' },
            expires: { type: 'string' },
            developer: { type: 'boolean' },
            from: { type: 'string', multiple: true },
            github: { type: 'string' },
            gitlab: { type: 'string' },
            branch: { type: 'string' },
            environment: { type: 'string' },
        },
    });
    const [name, word, ...extra] = positionals;
    const arity = { list: 0, create: 1, role: 2, grant: 2, revoke: 1, roll: 1, delete: 1, trust: 1 }[verb ?? ''];
    // `from` takes its name and one or more ranges.
    if (verb !== 'from' && (arity === undefined || positionals.length !== arity || extra.length > 0)) {
        return fail(USAGE);
    }
    if (values.from !== undefined && verb !== 'create') {
        return fail(`oup token ${verb} takes no --from; oup token from <name> <range>… changes a token's source ranges`);
    }
    const ranges = verb === 'from' ? parseSourceRanges(positionals.slice(1)) : undefined;
    if (ranges !== undefined && !ranges.ok) {
        return fail(ranges.error);
    }
    const onDatabase = verb === 'grant' || verb === 'revoke';
    if (onDatabase && values.database === undefined) {
        return fail(`oup token ${verb} needs --database <name>${verb === 'revoke' ? `; oup token delete ${name ?? '<name>'} revokes the token itself` : ''}`);
    }
    if (onDatabase ? values.account !== undefined : values.database !== undefined || values.project !== undefined) {
        return fail(onDatabase ? `oup token ${verb} acts in the Database's Account; it takes no --account` : `oup token ${verb} takes no --database or --project`);
    }
    if (values.expires !== undefined && verb !== 'create' && verb !== 'roll') {
        return fail(`oup token ${verb} takes no --expires`);
    }
    if (values.developer !== undefined && verb !== 'create') {
        return fail(`oup token ${verb} takes no --developer; oup token role <name> developer gives it the role`);
    }
    const rule = parseTrustRule(values);
    if (!rule.ok) {
        return fail(rule.error);
    }
    if (rule.value !== undefined && verb !== 'create' && verb !== 'trust') {
        return fail(`oup token ${verb} takes no --github, --gitlab, --branch or --environment`);
    }
    if (verb === 'trust' && rule.value === undefined) {
        return fail('oup token trust <name> needs --github <owner/repo> or --gitlab <group/project>');
    }
    if (verb === 'create' && rule.value !== undefined && values.expires !== undefined) {
        return fail('a token for CI (--github, --gitlab) has no secret and no expiry: leave out --expires');
    }
    const now = new Date();
    const expiry = (verb === 'create' && rule.value === undefined) || verb === 'roll' ? parseExpiry(values.expires, now) : undefined;
    if (expiry !== undefined && !expiry.ok) {
        return fail(expiry.error);
    }
    const role = verb === 'role' ? parseTokenRole(word) : undefined;
    if (role !== undefined && !role.ok) {
        return fail(role.error);
    }
    const access = verb === 'grant' ? parseGrantAccess(word) : undefined;
    if (access !== undefined && !access.ok) {
        return fail(access.error);
    }
    if (onDatabase) {
        return tokenGrant(name ?? '', access?.value, values.database ?? '', values.project);
    }
    const client = await apiClient();
    const account = accountFor(await listAccounts(client), values.account);
    if (!account.ok) {
        return fail(account.error);
    }
    if (verb === 'create') {
        const input = {
            name: name ?? '',
            role: values.developer === true ? ('developer' as const) : null,
            ...(rule.value === undefined ? { expiresAt: expiry?.ok === true ? expiry.value.toISOString() : '' } : { trustRules: [rule.value] }),
            ...(values.from === undefined ? {} : { sourceRanges: values.from }),
        };
        const created = await client.createAccountToken(account.value.id, input);
        if (!created.ok) {
            return fail(created.error.message);
        }
        const rights = created.value.role === null ? `no rights yet: oup token grant ${created.value.name} read --database <name> gives some` : 'the developer role';
        const where = created.value.sourceRanges.length === 0 ? '' : `, usable from ${created.value.sourceRanges.join(', ')} only`;
        const secret = created.value.secret;
        if (secret === undefined) {
            console.error(`Created the Account token ${created.value.name} in ${account.value.name}, with ${rights}${where}, for the CI runs of ${created.value.trustRules.map(formatTrustRule).join('; ')}.`);
            console.error('It has no secret: a run exchanges its ID token for one. Give the run this id (not a secret) as OUP_ACCOUNT_TOKEN_ID:');
            return console.log(created.value.id);
        }
        console.error(`Created the Account token ${created.value.name} in ${account.value.name}, with ${rights}, until ${created.value.expiresAt?.slice(0, 10) ?? ''}${where}.`);
        console.error('Its secret follows, shown only now; use it as OUP_API_KEY:');
        return console.log(secret);
    }
    const tokens = await client.listAccountTokens(account.value.id);
    if (!tokens.ok) {
        return fail(tokens.error.message);
    }
    if (verb === 'list') {
        const lines = formatTokens(tokens.value, now);
        return console.log(lines.length === 0 ? 'No Account tokens; oup token create <name> --expires 90d makes one.' : lines.join('\n'));
    }
    const target = tokenByName(tokens.value, name ?? '');
    if (!target.ok) {
        return fail(target.error);
    }
    if (verb === 'from') {
        const changed = await client.updateAccountToken(account.value.id, target.value.id, { sourceRanges: ranges?.ok === true ? ranges.value : [] });
        if (!changed.ok) {
            return fail(changed.error.message);
        }
        return console.log(
            changed.value.sourceRanges.length === 0
                ? `The Account token ${changed.value.name} may now be used from anywhere.`
                : `The Account token ${changed.value.name} may now be used from ${changed.value.sourceRanges.join(', ')} only.`,
        );
    }
    if (verb === 'trust') {
        const changed = await client.updateAccountToken(account.value.id, target.value.id, { trustRules: rule.value === undefined ? [] : [rule.value] });
        return changed.ok
            ? console.log(`The Account token ${changed.value.name} now trusts the CI runs of ${changed.value.trustRules.map(formatTrustRule).join('; ')}.`)
            : fail(changed.error.message);
    }
    if (verb === 'delete') {
        const deleted = await client.deleteAccountToken(account.value.id, target.value.id);
        return deleted.ok
            ? console.log(`Revoked the Account token ${target.value.name}; it stops working now, and its Postgres roles are dropped.`)
            : fail(deleted.error.message);
    }
    if (verb === 'roll') {
        const rolled = await client.rollAccountToken(account.value.id, target.value.id, { expiresAt: expiry?.ok === true ? expiry.value.toISOString() : '' });
        if (!rolled.ok) {
            return fail(rolled.error.message);
        }
        const previous = rolled.value.previousSecretValidUntil;
        console.error(`Rolled the Account token ${rolled.value.name}, now valid until ${rolled.value.expiresAt?.slice(0, 10) ?? ''}.`);
        console.error(previous === undefined ? 'The previous secret had expired.' : `The previous secret works until ${previous}.`);
        console.error('The new secret follows, shown only now:');
        return console.log(rolled.value.secret);
    }
    const changed = await client.updateAccountToken(account.value.id, target.value.id, { role: role?.ok === true ? role.value : null });
    if (!changed.ok) {
        return fail(changed.error.message);
    }
    return console.log(
        changed.value.role === null
            ? `The Account token ${changed.value.name} now has no role, only its grants; its Postgres roles beyond those are dropped.`
            : `The Account token ${changed.value.name} now has the role ${changed.value.role}.`,
    );
}

/** `oup token grant` and `revoke`: a token's access to one Database of the linked Project (decision 139). */
async function tokenGrant(name: string, access: DatabaseAccess | undefined, databaseName: string, projectFlag: string | undefined): Promise<void> {
    const { client, project } = await inProject(projectFlag);
    const databases = await client.listDatabases(project.id);
    if (!databases.ok) {
        return fail(databases.error.message);
    }
    const database = databases.value.find((candidate) => candidate.name === databaseName) ?? fail(`no Database ${databaseName} in ${project.name}`);
    const tokens = await client.listAccountTokens(project.accountId);
    if (!tokens.ok) {
        return fail(tokens.error.message);
    }
    const target = tokenByName(tokens.value, name);
    if (!target.ok) {
        return fail(target.error);
    }
    const where = `${project.name}/${database.name}`;
    if (access === undefined) {
        const removed = await client.removeAccountTokenGrant(project.accountId, target.value.id, database.id);
        return removed.ok
            ? console.log(`The Account token ${name} has no grant on ${where} any more.${target.value.role === null ? ' Its Postgres roles there are dropped.' : ''}`)
            : fail(removed.error.status === 404 ? `the Account token ${name} has no grant on ${where}` : removed.error.message);
    }
    const granted = await client.setAccountTokenGrant(project.accountId, target.value.id, database.id, { access });
    const note = target.value.role === null ? '' : ` It counts only once the token has no role (it is ${target.value.role}).`;
    return granted.ok
        ? console.log(`The Account token ${name} may use ${where} at ${granted.value.access}: oup pg proxy ${database.name} --access ${granted.value.access} or lower.${note}`)
        : fail(granted.error.message);
}

/** `oup member grant` and `revoke`: a Member's access to one Database of the linked Project (decision 139). */
async function memberGrant(verb: 'grant' | 'revoke', email: string, level: string | undefined, name: string, projectFlag: string | undefined): Promise<void> {
    const access = verb === 'grant' ? parseGrantAccess(level) : undefined;
    if (access !== undefined && !access.ok) {
        return fail(access.error);
    }
    const { client, project } = await inProject(projectFlag);
    const databases = await client.listDatabases(project.id);
    if (!databases.ok) {
        return fail(databases.error.message);
    }
    const database = databases.value.find((candidate) => candidate.name === name) ?? fail(`no Database ${name} in ${project.name}`);
    const members = await client.listMembers(project.accountId);
    if (!members.ok) {
        return fail(members.error.message);
    }
    const target = memberByEmail(members.value, email);
    if (!target.ok) {
        return fail(target.error);
    }
    const where = `${project.name}/${database.name}`;
    const note = target.value.role === null ? '' : ` It counts only once they have no role (they are ${target.value.role}).`;
    if (access === undefined) {
        const removed = await client.removeGrant(project.accountId, target.value.id, database.id);
        return removed.ok
            ? console.log(`${target.value.email} has no grant on ${where} any more.${target.value.role === null ? ' Their Postgres roles there are dropped.' : ''}`)
            : fail(removed.error.status === 404 ? `${target.value.email} has no grant on ${where}` : removed.error.message);
    }
    const granted = await client.setGrant(project.accountId, target.value.id, database.id, { access: access.value });
    return granted.ok
        ? console.log(`${target.value.email} may use ${where} at ${granted.value.access}: oup pg proxy ${database.name} --access ${granted.value.access} or lower.${note}`)
        : fail(granted.error.message);
}

/** `oup alerts`: the linked Project's customer alerts firing now, each with its fix (decision 199). */
async function alerts(args: string[]): Promise<void> {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: 'string' }, json: { type: 'boolean' } } });
    if (positionals.length > 0) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const read = await client.listAlerts(project.id);
    if (!read.ok) {
        return fail(read.error.message);
    }
    console.log(values.json === true ? JSON.stringify(read.value, null, 2) : formatAlerts(read.value, project.name).join('\n'));
}

/** `oup events`: what happened to the linked Project's Services and Jobs in the last 30 days, newest first (decision 203). */
async function events(args: string[]): Promise<void> {
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { project: { type: 'string' }, service: { type: 'string' }, job: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' } },
    });
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (positionals.length > 0 || (values.service !== undefined && values.job !== undefined) || (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 500))) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const resourceId = await (async (): Promise<string | undefined> => {
        if (values.service !== undefined) {
            const list = await client.listServices(project.id);
            return list.ok ? (list.value.find((service) => service.name === values.service)?.id ?? fail(`No Service ${values.service} in ${project.name}.`)) : fail(list.error.message);
        }
        if (values.job !== undefined) {
            const list = await client.listJobs(project.id);
            return list.ok ? (list.value.find((job) => job.name === values.job)?.id ?? fail(`No Job ${values.job} in ${project.name}.`)) : fail(list.error.message);
        }
        return undefined;
    })();
    const read = await client.listEvents(project.id, { ...(limit === undefined ? {} : { limit }), ...(resourceId === undefined ? {} : { resourceId }) });
    if (!read.ok) {
        return fail(read.error.message);
    }
    console.log(values.json === true ? JSON.stringify(read.value, null, 2) : formatEvents(read.value, project.name).join('\n'));
}

async function usage(args: string[]): Promise<void> {
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { project: { type: 'string' }, instances: { type: 'boolean' }, json: { type: 'boolean' } },
    });
    if (positionals.length > 0) {
        return fail(USAGE);
    }
    const { client, project } = await inProject(values.project);
    const read = await client.getUsage(project.id);
    if (!read.ok) {
        return fail(read.error.message);
    }
    console.log(values.json === true ? JSON.stringify(read.value, null, 2) : formatUsage(read.value, project.name, { instances: values.instances ?? false }).join('\n'));
}

async function sites(args: string[]): Promise<void> {
    if (args.length > 0) {
        return fail(USAGE);
    }
    const read = await (await apiClient()).listSites();
    if (!read.ok) {
        return fail(read.error.message);
    }
    console.log(formatSites(read.value).join('\n'));
}

async function siteDeploy(args: string[]): Promise<void> {
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { bucket: { type: 'string' }, keep: { type: 'boolean' }, force: { type: 'boolean' } },
    });
    const [dir] = positionals;
    if (dir === undefined || values.bucket === undefined) {
        return fail(USAGE);
    }
    const access = await apiAccess(credentialsPath());
    if (!access.ok) {
        return fail(access.error);
    }
    const client = new OpenUpstreamClient({ baseUrl: access.value.apiUrl, token: access.value.token });
    const projects = await client.listProjects();
    if (!projects.ok) {
        return fail(projects.error.message);
    }
    // Bucket names are unique across all Projects.
    const listed = await Promise.all(projects.value.map((project) => client.listBuckets(project.id)));
    const found = listed.flatMap((buckets) => (buckets.ok ? buckets.value : [])).find((bucket) => bucket.name === values.bucket);
    if (found === undefined) {
        const failed = listed.find((buckets) => !buckets.ok);
        return fail(failed !== undefined && !failed.ok ? failed.error.message : `no Bucket ${values.bucket} in your Projects`);
    }
    const details = await client.getBucket(found.projectId, found.id);
    if (!details.ok) {
        return fail(details.error.message);
    }
    const { endpoint, region, accessKeyId, secretAccessKey } = details.value.access;
    if (secretAccessKey === undefined) {
        return fail('this API key may not read the Bucket\'s key; it needs openupstream:write');
    }
    // The Bucket's endpoint is its own hostname, <bucket>.s3.<domain>; the client puts the name in front itself.
    const host = new URL(endpoint).host.replace(`${found.name}.`, '');
    const s3 = new S3Client({ endpoint: `https://${host}`, region, credentials: { accessKeyId, secretAccessKey }, forcePathStyle: false });
    const plan = await deploy(s3, found.name, dir, { keep: values.keep ?? false, force: values.force ?? false, log: (line) => console.log(line) });
    console.log(`${plan.uploads.length} uploaded, ${plan.unchanged} unchanged, ${plan.deletions.length} deleted`);
}

const [command, ...rest] = process.argv.slice(2);
const run = async (): Promise<void> => {
    switch (command) {
        case 'login':
            return login(rest);
        case 'logout':
            return logout();
        case 'project':
            return project(rest);
        case 'link':
            return link(rest);
        case 'token':
            return token(rest);
        case 'member':
            return member(rest);
        case 'pg':
            return pg(rest);
        case 'service':
            return service(rest);
        case 'job':
            return job(rest);
        case 'function':
            return fn(rest);
        case 'secret':
            return secret(rest);
        case 'key':
            return key(rest);
        case 'bucket':
            return bucket(rest);
        case 'domain':
            return domain(rest);
        case 'dns':
            return dns(rest);
        case 'mail':
            return mail(rest);
        case 'route':
            return route(rest);
        case 'usage':
            return usage(rest);
        case 'alerts':
            return alerts(rest);
        case 'events':
            return events(rest);
        case 'sites':
            return sites(rest);
        case 'site':
            return rest[0] === 'deploy' ? siteDeploy(rest.slice(1)) : fail(USAGE);
        case 'version':
        case '--version':
        case '-v':
            console.log(`oup ${CLI_VERSION} (sdk ${SDK_VERSION})`);
            return;
        case undefined:
        case 'help':
        case '--help':
            console.log(USAGE);
            return;
        default:
            return fail(USAGE);
    }
};
await run().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
