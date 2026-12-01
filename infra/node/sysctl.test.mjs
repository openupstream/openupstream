// Tests for infra/node/sysctl.sh (ARCHITECTURE.md, decision 205): the
// inotify limits it writes and applies. sysctl is a stub on PATH that
// answers with the live values in INSTANCES_STUB and WATCHES_STUB; the
// file goes to a temporary folder. Run by `npm test` at the repository
// root; needs bash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const stubs = mkdtempSync(join(tmpdir(), 'node-sysctl-stubs-'));
writeFileSync(
    join(stubs, 'sysctl'),
    `#!/usr/bin/env bash
echo "sysctl $*" >>"$STUB_LOG"
case "$*" in
  "-n fs.inotify.max_user_instances") echo "$INSTANCES_STUB" ;;
  "-n fs.inotify.max_user_watches") echo "$WATCHES_STUB" ;;
esac
exit 0
`,
);
chmodSync(join(stubs, 'sysctl'), 0o755);

const run = (instances, watches, other = '') => {
    const dir = mkdtempSync(join(tmpdir(), 'node-sysctl-'));
    if (other) writeFileSync(join(dir, '99-other.conf'), other);
    const file = join(dir, '90-openupstream-node.conf');
    const log = join(dir, 'log');
    writeFileSync(log, '');
    const result = spawnSync('bash', [join(here, 'sysctl.sh')], {
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: `${stubs}:${process.env.PATH}`,
            SYSCTL_FILE: file,
            SYSCTL_DIRS: dir,
            STUB_LOG: log,
            INSTANCES_STUB: String(instances),
            WATCHES_STUB: String(watches),
        },
    });
    assert.equal(result.status, 0, result.stderr);
    return { file: readFileSync(file, 'utf8'), log: readFileSync(log, 'utf8'), stderr: result.stderr };
};

test("raises Ubuntu's defaults and applies the file", () => {
    const { file, log, stderr } = run(128, 65536);
    assert.equal(stderr, '');
    assert.equal(file, 'fs.inotify.max_user_instances = 8192\nfs.inotify.max_user_watches = 524288\n');
    assert.match(log, /^sysctl -q -p .*90-openupstream-node\.conf$/m);
});

test('keeps a live value above the minimum', () => {
    const { file } = run(8192, 1048576);
    assert.equal(file, 'fs.inotify.max_user_instances = 8192\nfs.inotify.max_user_watches = 1048576\n');
});

test('names another sysctl file that sets the same keys and may override it at boot', () => {
    const { stderr } = run(128, 65536, 'fs.inotify.max_user_instances = 128\n');
    assert.match(stderr, /warning: .*99-other\.conf/);
    assert.doesNotMatch(stderr, /90-openupstream-node\.conf:/);
});
