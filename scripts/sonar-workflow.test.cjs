const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const workflow = fs.readFileSync(
  path.join(root, '.github/workflows/sonarqube.yml'),
  'utf8',
);
const eligible = workflow.match(/^ {4}if: >-\n\s+\$\{\{ ([\s\S]*?) \}\}$/m)[1];

test('only eligible events on the official repository run SonarQube', () => {
  const repository = 'soltecsis/fwcloud-updater';
  const pull_request = {
    head: { repo: { full_name: repository } },
    user: { login: 'contributor' },
  };
  for (const [event, eventData, overrides, expected] of [
    ['push', { deleted: false }, {}, true],
    ['push', { deleted: true }, {}, false],
    ['push', { deleted: false }, { actor: 'dependabot[bot]' }, false],
    ['push', { deleted: false }, { repository: 'fork/fwcloud-updater' }, false],
    ['pull_request', { pull_request }, {}, true],
    [
      'pull_request',
      {
        pull_request: {
          ...pull_request,
          head: { repo: { full_name: 'fork/fwcloud-updater' } },
        },
      },
      {},
      false,
    ],
    [
      'pull_request',
      {
        pull_request: {
          ...pull_request,
          user: { login: 'dependabot[bot]' },
        },
      },
      {},
      false,
    ],
    ['pull_request', { pull_request }, { actor: 'dependabot[bot]' }, false],
    ['workflow_dispatch', {}, {}, false],
  ]) {
    const github = {
      repository,
      actor: 'maintainer',
      event_name: event,
      event: eventData,
      ...overrides,
    };
    assert.equal(vm.runInNewContext(eligible, { github }), expected);
  }
});

test('the standalone workflow analyzes and tests the same revision', () => {
  assert.match(
    workflow,
    /on:\n {2}push:\n {4}branches: \[devel, ENS\]\n {2}pull_request:\n {4}branches: \[devel, ENS\]/,
  );
  assert.match(workflow, /permissions:\n {2}contents: read/);
  assert.match(
    workflow,
    /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}\n\s+fetch-depth: 0\n\s+persist-credentials: false/,
  );
  assert.match(workflow, /node-version: '22'/);
  assert.doesNotMatch(
    workflow,
    /^\s+needs:|actions\/(?:download|upload)-artifact|continue-on-error:/m,
  );
  const scanner = workflow.split(
    '- name: Run SonarQube analysis and wait for the Quality Gate',
  )[1];
  assert.match(
    scanner,
    /uses: SonarSource\/sonarqube-scan-action@[0-9a-f]{40}/,
  );
  assert.match(scanner, /skipSignatureVerification: false/);
  assert.match(scanner, /SONAR_TOKEN: \$\{\{ secrets\.SONAR_TOKEN \}\}/);
  assert.equal(workflow.match(/^\s+SONAR_TOKEN:/gm).length, 1);
  const properties = fs.readFileSync(
    path.join(root, 'sonar-project.properties'),
    'utf8',
  );
  const { jest } = require('../package.json');
  assert.ok(
    properties.includes(
      `sonar.javascript.lcov.reportPaths=${jest.coverageDirectory}/lcov.info\n`,
    ),
  );
  assert.match(properties, /^sonar\.qualitygate\.wait=true$/m);
});

test('the actual coverage step requires successful Jest and fresh source LCOV', (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-sonar-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const body = workflow
    .match(
      /- name: Run tests and generate LCOV\n[^]*?run: \|\n((?: {10}.+\n)+)/,
    )[1]
    .replace(/^ {10}/gm, '');
  const report = path.join(workspace, 'reports/coverage/lcov.info');
  fs.mkdirSync(path.dirname(report), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, 'npm'),
    `#!/usr/bin/env bash
set -eu
test "$*" = 'run test:cov -- --ci --verbose --coverageReporters=text --coverageReporters=lcov'
if [ -n "$LCOV_SOURCE" ]; then
  printf 'SF:%s\\nend_of_record\\n' "$LCOV_SOURCE" > reports/coverage/lcov.info
fi
exit "$JEST_STATUS"
`,
    { mode: 0o700 },
  );
  for (const [source, jestStatus, expected] of [
    ['src/main.ts', '0', 0],
    ['config/updater.ts', '0', 1],
    ['', '0', 1],
    ['src/main.ts', '7', 7],
  ]) {
    fs.writeFileSync(report, 'SF:src/stale.ts\nend_of_record\n');
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', body], {
      cwd: workspace,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${workspace}${path.delimiter}${process.env.PATH}`,
        LCOV_SOURCE: source,
        JEST_STATUS: jestStatus,
      },
    });
    assert.equal(
      result.status,
      expected,
      result.stderr || result.error?.message,
    );
  }
});
