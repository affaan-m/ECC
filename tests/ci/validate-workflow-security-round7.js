const githubScriptWorkflow = body => {
  const indented = body.split('\n').map(line => `            ${line}`).join('\n');
  return `name: Test\non:\n  push:\njobs:\n  update:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/github-script@v9\n        with:\n          script: |\n${indented}\n`;
};

function dynamicImportCases() {
  return [
    {
      name: 'recognizes child_process destructured from dynamic import',
      files: { 'unsafe-dynamic-import.yml': githubScriptWorkflow("const { execSync } = await import('node:child_process');\nexecSync('npm ci');") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'allows guarded command from dynamic import binding',
      files: { 'safe-dynamic-import.yml': githubScriptWorkflow("const { execSync } = await import('child_process');\nexecSync('npm ci --ignore-scripts');") },
      expectFailure: false,
    },
    {
      name: 'recognizes module variable bound by dynamic import',
      files: { 'unsafe-dynamic-import-module.yml': githubScriptWorkflow("const cp = await import('node:child_process');\ncp.execSync('npm ci');") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
  ];
}

function conditionalCases() {
  return [
    {
      name: 'invalidates command assigned only inside an if statement',
      files: { 'unsafe-conditional-assignment.yml': githubScriptWorkflow("let cmd = 'npm ci';\nif (false) cmd = 'npm ci --ignore-scripts';\nrequire('child_process').execSync(cmd);") },
      expectFailure: true,
      pattern: /cannot be statically checked/,
    },
    {
      name: 'invalidates command assigned only inside an if block',
      files: { 'unsafe-conditional-block.yml': githubScriptWorkflow("let cmd = 'npm ci';\nif (false) { cmd = 'npm ci --ignore-scripts'; }\nrequire('child_process').execSync(cmd);") },
      expectFailure: true,
      pattern: /cannot be statically checked/,
    },
    {
      name: 'invalidates command assigned from a ternary expression',
      files: { 'unsafe-ternary-assignment.yml': githubScriptWorkflow("let cmd = 'npm ci';\ncmd = true ? 'npm ci --ignore-scripts' : 'npm ci';\nrequire('child_process').execSync(cmd);") },
      expectFailure: true,
      pattern: /cannot be statically checked/,
    },
    {
      name: 'keeps tracking top-level assignment after a conditional statement',
      files: { 'safe-top-level-after-if.yml': githubScriptWorkflow("let cmd = 'npm ci';\nif (false) console.log('x');\ncmd = 'npm ci --ignore-scripts';\nrequire('child_process').execSync(cmd);") },
      expectFailure: false,
    },
  ];
}

function blockScopeCases() {
  return [
    {
      name: 'restores outer child_process binding after an inner shadowing block',
      files: { 'unsafe-block-shadow-restore.yml': githubScriptWorkflow("const { execSync } = require('child_process');\n{\n  const execSync = () => {};\n}\nexecSync('npm ci');") },
      expectFailure: true,
      pattern: /npm ci must include --ignore-scripts/,
    },
    {
      name: 'does not treat shadowed inner function as child_process',
      files: { 'safe-block-shadow-call.yml': githubScriptWorkflow("const { execSync } = require('child_process');\n{\n  const execSync = (cmd) => console.log(cmd);\n  execSync('npm ci');\n}") },
      expectFailure: false,
    },
  ];
}

function round7Cases() {
  return [
    ...dynamicImportCases(),
    ...conditionalCases(),
    ...blockScopeCases(),
  ];
}

module.exports = { round7Cases };
