const assert = require('assert');
const { round6Cases } = require('./validate-workflow-security-round6');
const { round7Cases } = require('./validate-workflow-security-round7');

function githubScriptWorkflow(body) {
  const indented = body.split('\n').map(line => `            ${line}`).join('\n');
  return `name: Test\non:\n  push:\njobs:\n  update:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/github-script@v9\n        with:\n          script: |\n${indented}\n`;
}

function shellBlockWorkflow(script) {
  const indented = script.split('\n').map(line => `          ${line}`).join('\n');
  return `name: Test\non:\n  pull_request:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n${indented}\n`;
}

function aliasBombWorkflow() {
  const aliases = Array.from(
    { length: 24 },
    (_, index) => `  a${index + 1}: &a${index + 1} [*a${index}, *a${index}]`,
  );
  return [
    'name: Bomb',
    'on: push',
    'custom:',
    '  a0: &a0 [safe]',
    ...aliases,
    'jobs:',
    '  audit:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo safe',
    '',
  ].join('\n');
}

function javascriptCommandCases() {
  return [
    {
      name: 'rejects github-script install stored in a string constant',
      files: { 'unsafe-stored-command.yml': githubScriptWorkflow("const cmd = 'npm ci';\nrequire('child_process').execSync(cmd);") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'allows github-script guarded install stored in a string constant',
      files: { 'safe-stored-command.yml': githubScriptWorkflow("const cmd = 'npm ci --ignore-scripts';\nrequire('child_process').execSync(cmd);") },
      expectFailure: false,
    },
    {
      name: 'rejects github-script command built from string concatenation',
      files: { 'unsafe-concat-command.yml': githubScriptWorkflow("const cmd = 'npm ' + 'ci';\nrequire('child_process').execSync(cmd);") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'rejects github-script command built from a template literal',
      files: { 'unsafe-template-command.yml': githubScriptWorkflow(['const pm = "npm";', 'const cmd = `${pm} ci`;', 'require("child_process").execSync(cmd);'].join('\n')) },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'rejects github-script calls whose command cannot be checked',
      files: { 'unsafe-unresolved-command.yml': githubScriptWorkflow("require('child_process').execSync(process.env.CMD);") },
      expectFailure: true,
      pattern: /cannot be statically checked/,
    },
    {
      name: 'rejects github-script computed execSync member calls',
      files: { 'unsafe-computed-exec.yml': githubScriptWorkflow("require('child_process')['execSync']('npm ci');") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'allows guarded github-script computed execSync member calls',
      files: { 'safe-computed-exec.yml': githubScriptWorkflow('require("child_process")["execSync"]("npm ci --ignore-scripts");') },
      expectFailure: false,
    },
  ];
}

function heredocCases() {
  return [
    {
      name: 'checks outer substitutions in unquoted shell-program heredocs',
      files: { 'unsafe-heredoc-outer-expansion.yml': shellBlockWorkflow("bash <<EOF\necho '$(npm install x)'\nEOF") },
      expectFailure: true,
      pattern: /npm install must include --ignore-scripts/,
    },
    {
      name: 'does not expand substitutions in quoted shell-program heredocs',
      files: { 'safe-quoted-heredoc-program.yml': shellBlockWorkflow("bash <<'EOF'\necho '$(npm install x)'\nEOF") },
      expectFailure: false,
    },
    {
      name: 'recognizes bash -o option operand before heredoc stdin program',
      files: { 'unsafe-heredoc-option-operand.yml': shellBlockWorkflow('bash -o pipefail <<EOF\nnpm install\nEOF') },
      expectFailure: true,
      pattern: /npm install must include --ignore-scripts/,
    },
    {
      name: 'recognizes sh option operands before heredoc stdin program',
      files: { 'unsafe-heredoc-sh-options.yml': shellBlockWorkflow('sh -e -o errexit -s <<EOF\nnpm install\nEOF') },
      expectFailure: true,
      pattern: /npm install must include --ignore-scripts/,
    },
  ];
}

function aliasCases() {
  return [
    {
      name: 'reports YAML alias expansion budget overflows',
      files: { 'unsafe-alias-bomb.yml': aliasBombWorkflow() },
      expectFailure: true,
      pattern: /YAML alias expansion limit exceeded/,
    },
  ];
}

function runCase(test, runValidator, definition) {
  return test(definition.name, () => {
    const result = runValidator(definition.files);
    if (definition.expectFailure) {
      assert.notStrictEqual(result.status, 0, 'Expected validator to fail');
      if (definition.pattern) assert.match(result.stderr, definition.pattern);
      return;
    }
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  });
}

function runRound5({ test, runValidator }) {
  const cases = [
    ...javascriptCommandCases(),
    ...heredocCases(),
    ...aliasCases(),
    ...round6Cases(),
    ...round7Cases(),
  ];
  let passed = 0;
  let failed = 0;
  for (const definition of cases) {
    if (runCase(test, runValidator, definition)) passed += 1;
    else failed += 1;
  }
  return { passed, failed };
}

module.exports = { runRound5 };
