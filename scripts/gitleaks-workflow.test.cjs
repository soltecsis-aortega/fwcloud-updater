const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const workflow = fs.readFileSync(
  path.join(__dirname, '../.github/workflows/gitleaks.yml'),
  'utf8',
);
const scan = workflow
  .split('- name: Scan complete Git history for secrets\n')[1]
  .split('run: |\n')[1]
  .replace(/^ {10}/gm, '');
const privateValue = 'DO_NOT_PUBLISH_THIS_DETAIL';
const finding = {
  RuleID: 'generic-api-key',
  Secret: privateValue,
  File: `src/${privateValue}.ts`,
  StartLine: 731,
};
const jqAvailable = spawnSync('jq', ['--version']).status === 0;

function runScan(t, { report, status = 0, log = '', ignored = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-gitleaks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkout = path.join(dir, 'checkout');
  const runner = path.join(dir, 'runner');
  fs.mkdirSync(checkout);
  fs.mkdirSync(runner);
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
    ),
    RUNNER_TEMP: runner,
    STUB_REPORT:
      typeof report === 'string' ? report : (JSON.stringify(report) ?? ''),
    STUB_STATUS: String(status),
    STUB_LOG: log,
  };
  const git = spawnSync('git', ['init', '--quiet', '--template='], {
    cwd: checkout,
    env,
  });
  assert.equal(git.status, 0, git.stderr?.toString());
  if (ignored) {
    fs.mkdirSync(path.join(checkout, 'nested'));
    fs.symlinkSync('missing', path.join(checkout, 'nested/.gitleaksignore'));
  }
  fs.writeFileSync(
    path.join(runner, 'gitleaks'),
    `#!/usr/bin/env bash
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    --report-path)
      if [ -n "$STUB_REPORT" ]; then printf '%s\\n' "$STUB_REPORT" > "$2"; fi
      shift
      ;;
  esac
  shift
done
printf '%s' "$STUB_LOG" >&2
exit "$STUB_STATUS"
`,
    { mode: 0o700 },
  );
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', scan], {
    cwd: checkout,
    encoding: 'utf8',
    env,
  });
  assert.ifError(result.error);
  assert.deepEqual(fs.readdirSync(runner), ['gitleaks']);
  const output = result.stdout + result.stderr;
  assert.ok(!output.includes(privateValue));
  return { status: result.status, output };
}

test('Gitleaks scans full history independently without publishing artifacts', () => {
  assert.match(
    workflow,
    /on:\n {2}push:\n {4}branches: \[devel, ENS\]\n {2}pull_request:\n {4}branches: \[devel, ENS\]/,
  );
  assert.match(
    workflow,
    /if: github\.event_name != 'push' \|\| !github\.event\.deleted/,
  );
  assert.match(workflow, /fetch-depth: 0\n\s+persist-credentials: false/);
  assert.match(scan, /--text --no-textconv --remerge-diff --all HEAD/);
  assert.doesNotMatch(workflow, /actions\/(?:upload|download)-artifact/);
});

test(
  'the scan step accepts a complete clean scan',
  { skip: !jqAvailable },
  (t) => {
    assert.deepEqual(runScan(t, { report: [] }), {
      status: 0,
      output: 'Secret findings: 0\n',
    });
  },
);

test(
  'the scan step logs only counts and rule ids on findings',
  { skip: !jqAvailable },
  (t) => {
    const result = runScan(t, {
      report: [finding, finding, { ...finding, RuleID: 'private-key' }],
      status: 5,
    });
    assert.equal(result.status, 5);
    assert.match(
      result.output,
      /^Secret findings: 3\nRules: generic-api-key, private-key\n/,
    );
    assert.doesNotMatch(result.output, /StartLine|731/);
  },
);

test(
  'the scan step fails closed on errors or inconsistent evidence',
  { skip: !jqAvailable },
  (t) => {
    for (const [options, message] of [
      [{ report: [], log: privateValue }, /could not complete/],
      [{ report: [], status: 2 }, /could not complete/],
      [{}, /valid findings report/],
      [{ report: privateValue }, /valid findings report/],
      [{ report: '[]\n[]' }, /valid findings report/],
      [{ report: [null], status: 5 }, /valid findings report/],
      [
        { report: [{ RuleID: `rule\n${privateValue}` }], status: 5 },
        /valid findings report/,
      ],
      [{ report: [], status: 5 }, /findings count disagree/],
      [{ report: [finding] }, /findings count disagree/],
      [{ report: [], ignored: true }, /entries are prohibited/],
    ]) {
      const result = runScan(t, options);
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, message);
    }
  },
);
