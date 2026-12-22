const githubScriptWorkflow = body => {
  const indented = body.split('\n').map(line => `            ${line}`).join('\n');
  return `name: Test\non:\n  push:\njobs:\n  update:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/github-script@v9\n        with:\n          script: |\n${indented}\n`;
};

const auditWithScriptWorkflow = body => {
  const indented = body.split('\n').map(line => `            ${line}`).join('\n');
  return `name: Test\non:\n  push:\njobs:\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n      - uses: actions/github-script@v9\n        with:\n          script: |\n${indented}\n`;
};

function storedCommandCases() {
  return [
    {
      name: 'rejects github-script call inside a declaration initializer',
      files: { 'unsafe-initializer-call.yml': githubScriptWorkflow("const { execSync } = require('child_process');\nconst output = execSync('npm ci');") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'allows guarded github-script call inside a declaration initializer',
      files: { 'safe-initializer-call.yml': githubScriptWorkflow("const { execSync } = require('child_process');\nconst output = execSync('npm ci --ignore-scripts');") },
      expectFailure: false,
    },
    {
      name: 'rejects github-script chained call inside a declaration initializer',
      files: { 'unsafe-chained-initializer.yml': githubScriptWorkflow("const output = require('child_process').execSync('npm ci');") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'invalidates reassigned github-script command for audit signatures',
      files: { 'unsafe-reassigned-audit.yml': auditWithScriptWorkflow("let cmd = 'npm audit signatures';\ncmd = 'echo safe';\nrequire('child_process').execSync(cmd);") },
      expectFailure: true,
      pattern: /npm audit must also verify registry signatures/,
    },
    {
      name: 'invalidates reassigned github-script command for install guard',
      files: { 'unsafe-reassigned-guard.yml': githubScriptWorkflow("let cmd = 'npm ci --ignore-scripts';\ncmd = 'npm ci';\nrequire('child_process').execSync(cmd);") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'updates reassigned github-script command to a guarded value',
      files: { 'safe-reassigned-guard.yml': githubScriptWorkflow("let cmd = 'npm ci';\ncmd = 'npm ci --ignore-scripts';\nrequire('child_process').execSync(cmd);") },
      expectFailure: false,
    },
    {
      name: 'keeps constant bindings across equality checks and string append',
      files: { 'safe-equality-append.yml': githubScriptWorkflow("let cmd = 'npm ci --ignore-scripts';\nif (cmd === 'npm ci') console.log(cmd);\ncmd += ' ';\nrequire('child_process').execSync(cmd);") },
      expectFailure: false,
    },
  ];
}

function receiverAndExpressionCases() {
  return [
    {
      name: 'ignores non-child_process exec and computed exec member calls',
      files: { 'safe-non-child-process-exec.yml': githubScriptWorkflow("const match = /release/.exec(context.ref);\nconst out = target['exec'](context.ref);\nconsole.log('npm ci');") },
      expectFailure: false,
    },
    {
      name: 'rejects unresolved commands through destructured child_process bindings',
      files: { 'unsafe-destructured-unresolved.yml': githubScriptWorkflow("const { execSync } = require('child_process');\nconst output = execSync(process.env.CMD);") },
      expectFailure: true,
      pattern: /cannot be statically checked/,
    },
    {
      name: 'recognizes destructured child_process import bindings',
      files: { 'unsafe-imported-exec.yml': githubScriptWorkflow("import { execSync } from 'child_process';\nexecSync('npm ci');") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'rejects resolved prefix followed by replace member call',
      files: { 'unsafe-replace-literal.yml': githubScriptWorkflow("require('child_process').execSync('npm ci --ignore-scripts'.replace('--ignore-scripts', ''));") },
      expectFailure: true,
      pattern: /cannot be statically checked/,
    },
    {
      name: 'rejects constant followed by replace member call',
      files: { 'unsafe-replace-constant.yml': githubScriptWorkflow("const cmd = 'npm ci --ignore-scripts';\nrequire('child_process').execSync(cmd.replace('--ignore-scripts', ''));") },
      expectFailure: true,
      pattern: /cannot be statically checked/,
    },
  ];
}

function round6Cases() {
  return [
    ...storedCommandCases(),
    ...receiverAndExpressionCases(),
  ];
}

module.exports = { round6Cases };
