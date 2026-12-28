const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const scriptPath = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'post-bash-command-log.js');
const { LOG_MAX_BYTES, sanitizeCommand } = require(scriptPath);

function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    return true;
  } catch (error) {
    console.log(`FAIL: ${name}`);
    console.log(`  ${error.message}`);
    return false;
  }
}

function runHook(mode, payload, homeDir) {
  return spawnSync('node', [scriptPath, mode], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
    },
  });
}

function readLogSnapshot(filename) {
  const descriptor = fs.openSync(filename, 'r');
  try {
    return { content: fs.readFileSync(descriptor, 'utf8'), stat: fs.fstatSync(descriptor) };
  } finally {
    fs.closeSync(descriptor);
  }
}

let passed = 0;
let failed = 0;

if (
  test('sanitizeCommand redacts common secret formats', () => {
    const input = 'gh pr create --token abc123 Authorization: Bearer hello password=swordfish ghp_abc github_pat_xyz';
    const sanitized = sanitizeCommand(input);
    assert.ok(!sanitized.includes('abc123'));
    assert.ok(!sanitized.includes('swordfish'));
    assert.ok(!sanitized.includes('ghp_abc'));
    assert.ok(!sanitized.includes('github_pat_xyz'));
    assert.ok(sanitized.includes('--token=<REDACTED>'));
    assert.ok(sanitized.includes('Authorization:<REDACTED>'));
    assert.ok(sanitized.includes('password=<REDACTED>'));
  })
)
  passed++;
else failed++;

// Synthetic secrets, assembled at runtime so secret scanners do not flag
// this file. None of these are real credentials.
const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'FAKEFAKEFAKEFAKEFAKEFAKEFAKE_x-y'].join('-');
const FAKE_OPENAI_KEY = ['sk', 'proj', 'FAKEfakeFAKEfakeFAKEfakeFAKE'].join('-');
const FAKE_JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmYWtlIn0', 'ZmFrZXNpZ25hdHVyZQ'].join('.');
const PEM_BEGIN = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
const PEM_END = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
const FAKE_VALUE = ['not', 'a', 'real', 'value'].join('-');

if (
  test('sanitizeCommand redacts bare sk- API keys wherever they appear (#3846)', () => {
    const commands = [
      `ANTHROPIC_API_KEY=${FAKE_ANTHROPIC_KEY} claude -p hi`,
      `curl -H "x-api-key: ${FAKE_ANTHROPIC_KEY}" https://api.example.com`,
      `echo ${FAKE_ANTHROPIC_KEY} > key.txt`,
      `OPENAI_API_KEY=${FAKE_OPENAI_KEY} node app.js`,
    ];
    for (const command of commands) {
      const sanitized = sanitizeCommand(command);
      assert.ok(!sanitized.includes('FAKEFAKE'), `key leaked: ${sanitized}`);
      assert.ok(!sanitized.includes('FAKEfake'), `key leaked: ${sanitized}`);
      assert.ok(sanitized.includes('<REDACTED>'), `no redaction marker: ${sanitized}`);
    }
    assert.strictEqual(sanitizeCommand(`echo ${FAKE_ANTHROPIC_KEY} > key.txt`), 'echo <REDACTED> > key.txt');
    const ansiToken = `ghp_\x1b[32m${'A'.repeat(36)}\x1b[0m`;
    assert.strictEqual(sanitizeCommand(`echo ${ansiToken}`), 'echo <REDACTED>');
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts JWTs and PEM private key blocks (#3846)', () => {
    assert.strictEqual(sanitizeCommand(`export TOKEN_VALUE=${FAKE_JWT}`), 'export TOKEN_VALUE=<REDACTED>');

    const pem = `printf '${PEM_BEGIN}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n${PEM_END}' > id_rsa`;
    const sanitizedPem = sanitizeCommand(pem);
    assert.ok(!sanitizedPem.includes('MIIEvQ'), sanitizedPem);
    assert.strictEqual(sanitizedPem, "printf '<REDACTED>' > id_rsa");

    const truncated = sanitizeCommand(`echo "${PEM_BEGIN}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC`);
    assert.ok(!truncated.includes('MIIEvQ'), truncated);
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts JWTs whose header has whitespace after the brace', () => {
    const spacedHeader = Buffer.from('{ "alg": "HS256" }').toString('base64url');
    const newlineHeader = Buffer.from('{\n"alg":"HS256"}').toString('base64url');
    assert.ok(spacedHeader.startsWith('eyA'), spacedHeader);
    assert.ok(newlineHeader.startsWith('ew'), newlineHeader);
    for (const header of [spacedHeader, newlineHeader]) {
      const token = [header, 'eyJzdWIiOiJmYWtlIn0', 'ZmFrZXNpZ25hdHVyZQ'].join('.');
      assert.strictEqual(sanitizeCommand(`export TOKEN_VALUE=${token}`), 'export TOKEN_VALUE=<REDACTED>');
    }

    // Same shape, but the first segment does not decode to a JWT header.
    const notJwt = 'eyesightdata.example.com';
    assert.strictEqual(sanitizeCommand(`ping ${notJwt}`), `ping ${notJwt}`);
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts whole quoted assignment values, including escapes', () => {
    assert.strictEqual(
      sanitizeCommand(`app --secret="first\\"${FAKE_VALUE}" --next`),
      'app --secret=<REDACTED> --next'
    );
    assert.strictEqual(
      sanitizeCommand(`app --secret=$'first\\'${FAKE_VALUE}' --next`),
      'app --secret=<REDACTED> --next'
    );
    assert.strictEqual(sanitizeCommand(`app --secret=first\\"${FAKE_VALUE} --next`), 'app --secret=<REDACTED> --next');
    assert.strictEqual(sanitizeCommand(`app --secret="${FAKE_VALUE} unterminated`), 'app --secret=<REDACTED>');
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts the whole Bash word when fragments are joined', () => {
    const tail = ['suffix', 'tail', '123'].join('');
    const commands = [
      `app --secret='prefix-'${tail} --next`,
      `app --secret=prefix-"${tail} two" --next`,
      `app --secret=first\\ ${tail} --next`,
      `app --secret=${FAKE_VALUE}\\`,
    ];
    for (const command of commands) {
      const sanitized = sanitizeCommand(command);
      assert.ok(!sanitized.includes(tail) && !sanitized.includes(FAKE_VALUE), `value leaked: ${sanitized}`);
    }
    assert.strictEqual(sanitizeCommand(commands[0]), 'app --secret=<REDACTED> --next');
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand keeps the rest of the command when the keyword is searched for', () => {
    const commands = ['grep -n "secret =" settings.py', "rg 'api_key:' config/ --type yaml"];
    for (const command of commands) {
      assert.strictEqual(sanitizeCommand(command), command);
    }
    assert.strictEqual(
      sanitizeCommand(`curl -H "x-api-key: ${FAKE_VALUE}" -d "payload" https://api.example.com`),
      'curl -H "x-api-key: <REDACTED>" -d "payload" https://api.example.com'
    );
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts JWTs joined to a hyphenated or underscored prefix', () => {
    assert.strictEqual(
      sanitizeCommand(`curl --cookie "session=jwt-${FAKE_JWT}" https://example.com`),
      'curl --cookie "session=jwt-<REDACTED>" https://example.com'
    );
    assert.strictEqual(sanitizeCommand(`echo prefix-${FAKE_JWT}`), 'echo prefix-<REDACTED>');
    assert.strictEqual(sanitizeCommand(`echo ey-${FAKE_JWT}`), 'echo ey-<REDACTED>');
    assert.strictEqual(sanitizeCommand(`open https://x.example.com/a.${FAKE_JWT}`), 'open https://x.example.com/a.<REDACTED>');
    assert.strictEqual(sanitizeCommand('ping eyesightdata.example.com'), 'ping eyesightdata.example.com');    assert.strictEqual(sanitizeCommand(`echo session_${FAKE_JWT}`), 'echo session_<REDACTED>');
    assert.strictEqual(sanitizeCommand(`export AUTH=bearer_${FAKE_JWT}`), 'export AUTH=bearer_<REDACTED>');
    assert.strictEqual(sanitizeCommand('ls my_eyes.backup.tar'), 'ls my_eyes.backup.tar');
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand tries later JWT headers after a prefix candidate fails', () => {
    const spacedHeader = Buffer.from('{ "alg": "HS256" }').toString('base64url');
    const newlineHeader = Buffer.from('{\n"alg":"HS256"}').toString('base64url');
    for (const header of [spacedHeader, newlineHeader]) {
      const token = [header, 'eyJzdWIiOiJmYWtlIn0', 'ZmFrZXNpZ25hdHVyZQ'].join('.');
      assert.strictEqual(sanitizeCommand(`echo eyewear_session_${token}`), 'echo eyewear_session_<REDACTED>');
      assert.strictEqual(sanitizeCommand(`echo ey-eye-${token}`), 'echo ey-eye-<REDACTED>');
    }
    assert.strictEqual(sanitizeCommand('ls eyewear_session_eyebrows.backup.tar'), 'ls eyewear_session_eyebrows.backup.tar');
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts a JWT that follows more decoy header candidates than the decode budget', () => {
    const spacedHeader = Buffer.from('{ "alg":"HS256"}').toString('base64url');
    const token = [spacedHeader, 'e30', 'c2ln'].join('.');
    for (const count of [7, 8, 9, 20]) {
      const prefix = 'eyAg-'.repeat(count);
      assert.strictEqual(sanitizeCommand(`echo ${prefix}${token}`), `echo ${prefix.slice(0, 5 * Math.min(count, 8))}<REDACTED>`);
    }
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand stays linear on long runs of plausible JWT header candidates', () => {
    const start = Date.now();
    sanitizeCommand(`${'eyAg-'.repeat(200000)}x.y.z`);
    sanitizeCommand(`${'ewog_'.repeat(200000)}x.y.z`);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand stays linear on long ey- runs followed by dots', () => {
    const start = Date.now();
    sanitizeCommand(`${'ey-'.repeat(300000)}x.y.z`);
    sanitizeCommand(`${'ew-'.repeat(300000)}x.y.z`);
    sanitizeCommand('ey-ey-ey-ey.'.repeat(80000));
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand stays linear on long dot-free ey- runs', () => {
    const start = Date.now();
    sanitizeCommand('ey-'.repeat(350000));
    sanitizeCommand('eyJ-'.repeat(250000));
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts secret= and api_key= assignments (#3846)', () => {
    assert.strictEqual(
      sanitizeCommand(`app --secret=${FAKE_VALUE} --api_key=${FAKE_VALUE} --api-key="${FAKE_VALUE} two"`),
      'app --secret=<REDACTED> --api_key=<REDACTED> --api-key=<REDACTED>'
    );
    assert.strictEqual(sanitizeCommand(`CLIENT_SECRET=${FAKE_VALUE} run`), 'CLIENT_SECRET=<REDACTED> run');
    assert.strictEqual(
      sanitizeCommand(`curl -H "x-api-key: ${FAKE_VALUE}" https://api.example.com`),
      'curl -H "x-api-key: <REDACTED>" https://api.example.com'
    );
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts names that carry the credential word inside', () => {
    const cases = [
      [`AWS_SECRET_ACCESS_KEY=${FAKE_VALUE} aws s3 ls`, 'AWS_SECRET_ACCESS_KEY=<REDACTED> aws s3 ls'],
      [`export STRIPE_SECRET_KEY="${FAKE_VALUE}"`, 'export STRIPE_SECRET_KEY=<REDACTED>'],
      [`NPM_TOKEN=${FAKE_VALUE} npm publish`, 'NPM_TOKEN=<REDACTED> npm publish'],
      [`ACCESS_TOKENS=${FAKE_VALUE} ./deploy.sh`, 'ACCESS_TOKENS=<REDACTED> ./deploy.sh'],
      // Only a plain number after a limit such as `max_tokens` is a count.
      [`BOT_TOKENS=123456:${FAKE_VALUE} ./bot.sh`, 'BOT_TOKENS=<REDACTED> ./bot.sh'],
      ['GITLAB_TOKEN=12345678 glab ci list', 'GITLAB_TOKEN=<REDACTED> glab ci list'],
      ['ACCESS_TOKENS=123456 ./deploy.sh', 'ACCESS_TOKENS=<REDACTED> ./deploy.sh'],
      ['TOKENS_SECRET=12345678 app', 'TOKENS_SECRET=<REDACTED> app'],
      ['MAX_TOKENS_SECRET=12345678 app', 'MAX_TOKENS_SECRET=<REDACTED> app'],
      ['MAX_BOT_TOKEN=12345678 app', 'MAX_BOT_TOKEN=<REDACTED> app'],
      ['MAX_TOKENS_BOT_TOKEN=12345678 app', 'MAX_TOKENS_BOT_TOKEN=<REDACTED> app'],
      ['MAX_SECRET_TOKENS=12345678 app', 'MAX_SECRET_TOKENS=<REDACTED> app'],
      ['MAX_API_KEY_TOKENS=12345678 app', 'MAX_API_KEY_TOKENS=<REDACTED> app'],
      ['client --api-key=12345678 run', 'client --api-key=<REDACTED> run'],
      [`app --access-token=${FAKE_VALUE} --verbose`, 'app --access-token=<REDACTED> --verbose'],
      [`curl -H "X-Auth-Token: ${FAKE_VALUE}" https://x.test`, 'curl -H "X-Auth-Token: <REDACTED>" https://x.test'],
      // What follows the closing quote is part of the same word.
      [`curl -H "X-Auth-Token: password="${FAKE_VALUE} https://x.test`, 'curl -H "X-Auth-Token: <REDACTED> https://x.test'],
      [`curl -H "X-Auth-Token: abc"'${FAKE_VALUE}' https://x.test`, 'curl -H "X-Auth-Token: <REDACTED> https://x.test'],
      // An expansion joined after the quote is part of the word, whatever it holds.
      ['curl -H "x-api-key: prefix"${KEY:-left&right} https://x.test', 'curl -H "x-api-key: <REDACTED> https://x.test'],
      ['curl -H "X-Auth-Token: prefix"$(echo${IFS}private-value) https://x.test', 'curl -H "X-Auth-Token: <REDACTED> https://x.test'],
      ['echo --secret=abc{def --verbose; whoami', 'echo --secret=<REDACTED> --verbose; whoami'],
      ['echo --secret=${KEY:-left)middle&right}', 'echo --secret=<REDACTED>'],
    ];
    for (const [command, expected] of cases) {
      assert.strictEqual(sanitizeCommand(command), expected);
    }
    for (const command of ['llm --max_tokens=4096', 'generate --max-new-tokens=512', 'MAX_THINKING_TOKENS=31999 app',
      'serve --max_tokens_per_request=4096', 'train --tokenizer=bpe']) {
      assert.strictEqual(sanitizeCommand(command), command);
    }
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand stays linear on long names and many assignments', () => {
    const start = Date.now();
    sanitizeCommand('_secret'.repeat(20000));
    sanitizeCommand('a=b '.repeat(250000));
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand leaves ordinary commands untouched', () => {
    const commands = [
      'gh secret set DEPLOY_KEY --repo owner/name',
      'git commit -m "rotate the secret handling"',
      'npm run task-runner-with-a-very-long-script-name',
      'cat config/api_key.example.json',
      'grep -rn "eyJ" src/',
    ];
    for (const command of commands) {
      assert.strictEqual(sanitizeCommand(command), command);
    }
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts the password in a URL and keeps the rest', () => {
    const cases = [
      ['psql postgres://app:PASS@db.example.com:5432/prod -c \'select 1\'', FAKE_VALUE],
      ['DATABASE_URL=postgres://app:PASS@db.example.com/prod npm run migrate', FAKE_VALUE],
      ['git clone https://deploy:PASS@git.example.com/org/repo.git', FAKE_VALUE],
      ['redis-cli -u redis://:PASS@cache.example.com:6379 ping', FAKE_VALUE],
      ["mongosh 'mongodb+srv://app:PASS@cluster0.example.net/prod'", FAKE_VALUE],
      ['psql "postgres://app:PASS@db.example.com/prod"', FAKE_VALUE],
      ['curl "https://user:PASS@db.example.com?email=alice:other@query.example"', FAKE_VALUE],
      ['curl "https://user:PASS@db.example.com#note:other@fragment.example"', FAKE_VALUE],
      ['pg_dump POSTGRES://app:PASS@a.example.com/x | psql postgres://app:PASS@b.example.com/x', FAKE_VALUE],
      ['psql postgres://app:PASS@db.example.com/prod', 'fake%40pass%2Fword'],
      ['psql postgres://app:PASS@db.example.com/prod', '12345'],
      // An unescaped @ or an escaped shell character is still password text.
      ['psql postgres://app:PASS@db.example.com/prod', 'fake@pass'],
      ['psql postgres://app:PASS@db.example.com/prod', 'foo"bar"'],
      ['psql postgres://app:PASS@db.example.com/prod', "foo'bar'"],
      ['psql postgres://app:PASS@db.example.com/prod', 'password=beta'],
      ['psql postgres://app:PASS@db.example.com/prod', 'alpha;username=beta'],
      ['psql "postgres://app:PASS@db.example.com/prod"', 'fake\\$pass'],
      // So is everything after the first colon when the user name holds an @.
      ['psql postgres://app@srv:PASS@srv.example.com/db', FAKE_VALUE],
      ['git clone https://john@corp.example:PASS@git.example.com/o/r.git', FAKE_VALUE],
      // Cloud database and registry tokens used as passwords pass 1,000 characters.
      ['psql postgres://app:PASS@db.example.com/prod', 'x'.repeat(2000)],
      // No length is too long to hide, for the password or for the user before it.
      ['psql postgres://app:PASS@db.example.com/prod', 'x'.repeat(20000)],
      [`psql postgres://${'u'.repeat(1000)}:PASS@db.example.com/prod`, FAKE_VALUE],
    ];
    for (const [command, password] of cases) {
      assert.strictEqual(
        sanitizeCommand(command.replaceAll('PASS', () => password)),
        command.replaceAll('PASS', '<REDACTED>')
      );
    }
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand redacts a named credential with an @ after a URL port', () => {
    const cases = [
      ['sqlcmd jdbc:sqlserver://db.example.com:1433;user=sa;password=fake@pass', 'sqlcmd jdbc:sqlserver://db.example.com:1433;user=sa;password=<REDACTED>'],
      ['curl http://localhost:8080?user=a&password=fake@pass', 'curl http://localhost:8080?user=a&password=<REDACTED>'],
      ['curl http://localhost:8080?token=fake@pass', 'curl http://localhost:8080?token=<REDACTED>'],
      ['curl http://localhost:8080?api_key=fake@pass', 'curl http://localhost:8080?api_key=<REDACTED>'],
      ['TOKEN_URL=https://app:fake@pass@example.com/x npm start', 'TOKEN_URL=<REDACTED> npm start'],
    ];
    for (const [command, expected] of cases) {
      assert.strictEqual(sanitizeCommand(command), expected);
    }
    assert.strictEqual(
      sanitizeCommand("curl 'http://localhost:3000' --password='canary-head@canary-tail'"),
      "curl 'http://localhost:3000' --password=<REDACTED>"
    );
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand leaves URLs without a password untouched', () => {
    const commands = [
      'curl http://localhost:3000/a@b',
      'curl https://example.com:8443/path?email=a@b.example',
      'git clone git@github.com:org/repo.git',
      'git clone ssh://git@github.com/org/repo.git',
      'git clone ssh://git@git.example.com:2222/org/repo.git',
      'curl https://user@example.com',
      'curl http://localhost:3000 && scp user@host:/path .',
      'curl -d \'{"url":"http://localhost:3000","email":"a@b.example"}\' http://localhost:4000',
      'npm i pkg@1.2.3',
      'docker pull img:tag@sha256:abc',
      'echo file:///tmp/x :// done',
      'curl https://example.com?email=alice:other@query.example',
      'curl https://example.com#note:other@fragment.example',
    ];
    for (const command of commands) {
      assert.strictEqual(sanitizeCommand(command), command);
    }
  })
)
  passed++;
else failed++;

if (
  test('sanitizeCommand stays linear on long URL-like runs', () => {
    for (const command of ['://a:'.repeat(40000), `://a:${'x'.repeat(200000)}`, '://'.repeat(60000), `://a:${'@x'.repeat(100000)}/`, "curl 'http://localhost:3000' " + "'a' ".repeat(26)]) {
      const start = Date.now();
      sanitizeCommand(command);
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 2000, `took ${elapsed}ms`);
    }
  })
)
  passed++;
else failed++;

if (
  test('audit mode does not write bare API keys to the log (#3846)', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-log-'));
    const payload = {
      tool_input: {
        command: `echo ${FAKE_ANTHROPIC_KEY} > key.txt`,
      },
    };

    try {
      const result = runHook('audit', payload, homeDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);

      const logContent = fs.readFileSync(path.join(homeDir, '.claude', 'bash-commands.log'), 'utf8');
      assert.ok(logContent.includes('echo <REDACTED> > key.txt'), logContent);
      assert.ok(!logContent.includes(FAKE_ANTHROPIC_KEY), logContent);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

if (
  test('audit and cost modes do not write URL passwords to the logs', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-log-'));
    const longPassword = 'p'.repeat(20000);
    const longUser = 'u'.repeat(1000);

    try {
      for (const [mode, fileName] of [['audit', 'bash-commands.log'], ['cost', 'cost-tracker.log']]) {
        for (const command of [
          `psql postgres://app:${FAKE_VALUE}@db.example.com/prod`,
          `curl "http://localhost:8080?user=a&password=fake@${FAKE_VALUE}"`,
          `psql postgres://app:${longPassword}@long.example.com/prod`,
          `psql postgres://${longUser}:${FAKE_VALUE}@long-user.example.com/prod`,
        ]) {
          const result = runHook(mode, { tool_input: { command } }, homeDir);
          assert.strictEqual(result.status, 0, result.stdout + result.stderr);
        }

        const logContent = fs.readFileSync(path.join(homeDir, '.claude', fileName), 'utf8');
        assert.ok(!logContent.includes(FAKE_VALUE), logContent);
        assert.ok(!logContent.includes(longPassword.slice(0, 32)), logContent);
        assert.ok(logContent.includes('postgres://app:<REDACTED>@db.example.com/prod'), logContent);
        assert.ok(logContent.includes('password=<REDACTED>'), logContent);
        assert.ok(logContent.includes('postgres://app:<REDACTED>@long.example.com/prod'), logContent);
        assert.ok(logContent.includes(`postgres://${longUser}:<REDACTED>@long-user.example.com/prod`), logContent);
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

if (
  test('audit mode logs sanitized bash commands and preserves stdout', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-log-'));
    const payload = {
      tool_input: {
        command: 'git push --token abc123',
      },
    };

    try {
      const result = runHook('audit', payload, homeDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.strictEqual(result.stdout, JSON.stringify(payload));

      const logFile = path.join(homeDir, '.claude', 'bash-commands.log');
      const logContent = fs.readFileSync(logFile, 'utf8');
      assert.ok(logContent.includes('--token=<REDACTED>'));
      assert.ok(!logContent.includes('abc123'));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

if (
  test('cost mode writes command metrics log', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cost-log-'));
    const payload = {
      tool_input: {
        command: 'npm publish',
      },
    };

    try {
      const result = runHook('cost', payload, homeDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);

      const logFile = path.join(homeDir, '.claude', 'cost-tracker.log');
      const logContent = fs.readFileSync(logFile, 'utf8');
      assert.match(logContent, /tool=Bash command=npm publish/);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

// POSIX permission bits do not apply on Windows.
const checkModes = process.platform !== 'win32';

if (
  test('audit and cost logs are created readable by the owner only (#3846)', () => {
    if (!checkModes) return;
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-log-'));

    try {
      for (const [mode, fileName] of [
        ['audit', 'bash-commands.log'],
        ['cost', 'cost-tracker.log'],
      ]) {
        const result = runHook(mode, { tool_input: { command: 'ls' } }, homeDir);
        assert.strictEqual(result.status, 0, result.stdout + result.stderr);

        const logFile = path.join(homeDir, '.claude', fileName);
        assert.strictEqual(readLogSnapshot(logFile).stat.mode & 0o777, 0o600, fileName);
        assert.ok(!fs.existsSync(`${logFile}.1`), `${fileName} should not rotate`);
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

if (
  test('an existing group/world-readable log is tightened on the next write (#3846)', () => {
    if (!checkModes) return;
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-log-'));
    const logFile = path.join(homeDir, '.claude', 'bash-commands.log');

    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, '[earlier] git status\n');
      fs.chmodSync(logFile, 0o664);

      const result = runHook('audit', { tool_input: { command: 'git log' } }, homeDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);

      const snapshot = readLogSnapshot(logFile);
      assert.strictEqual(snapshot.stat.mode & 0o777, 0o600);
      const logContent = snapshot.content;
      assert.ok(logContent.startsWith('[earlier] git status\n'), logContent);
      assert.ok(logContent.includes('git log'), logContent);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

if (
  test('a log at the size cap rotates to .1 and keeps one rotated copy (#3846)', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-log-'));
    const logFile = path.join(homeDir, '.claude', 'bash-commands.log');
    const rotated = `${logFile}.1`;

    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, '[first] generation\n');
      // Sparse fill keeps the fixture cheap while reporting the full size.
      fs.truncateSync(logFile, LOG_MAX_BYTES);

      let result = runHook('audit', { tool_input: { command: 'echo second' } }, homeDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);

      const previous = readLogSnapshot(rotated);
      assert.strictEqual(previous.stat.size, LOG_MAX_BYTES);
      assert.ok(previous.content.startsWith('[first] generation\n'));
      const fresh = readLogSnapshot(logFile);
      assert.match(fresh.content, /^\[[^\]]+\] echo second\n$/);
      if (checkModes) assert.strictEqual(fresh.stat.mode & 0o777, 0o600);

      // Filling the new log again replaces the previous rotated copy.
      fs.truncateSync(logFile, LOG_MAX_BYTES);
      result = runHook('audit', { tool_input: { command: 'echo third' } }, homeDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);

      assert.ok(readLogSnapshot(rotated).content.includes('echo second'));
      assert.ok(!fs.existsSync(`${logFile}.2`));
      assert.match(readLogSnapshot(logFile).content, /^\[[^\]]+\] echo third\n$/);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

if (
  test('a legacy group/world-readable log at the cap rotates to a private .1 (#3846)', () => {
    if (!checkModes) return;
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-log-'));
    const logFile = path.join(homeDir, '.claude', 'bash-commands.log');

    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, '[legacy] history\n');
      fs.truncateSync(logFile, LOG_MAX_BYTES);
      fs.chmodSync(logFile, 0o664);

      const result = runHook('audit', { tool_input: { command: 'echo next' } }, homeDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);

      const previous = readLogSnapshot(`${logFile}.1`);
      assert.ok(previous.content.startsWith('[legacy] history\n'));
      assert.strictEqual(previous.stat.mode & 0o777, 0o600);
      assert.strictEqual(readLogSnapshot(logFile).stat.mode & 0o777, 0o600);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

if (
  test('a failed rotation still records the command (#3846)', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-log-'));
    const logFile = path.join(homeDir, '.claude', 'bash-commands.log');

    try {
      // A non-empty directory at <log>.1 makes the rename fail on every platform.
      fs.mkdirSync(path.join(`${logFile}.1`, 'blocker'), { recursive: true });
      fs.writeFileSync(logFile, '[first] generation\n');
      fs.truncateSync(logFile, LOG_MAX_BYTES);

      const result = runHook('audit', { tool_input: { command: 'echo kept' } }, homeDir);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);

      assert.ok(fs.statSync(`${logFile}.1`).isDirectory());
      const fd = fs.openSync(logFile, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        assert.ok(size > LOG_MAX_BYTES);
        const tail = Buffer.alloc(64);
        const read = fs.readSync(fd, tail, 0, tail.length, size - tail.length);
        assert.ok(tail.subarray(0, read).toString('utf8').endsWith('echo kept\n'));
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

if (
  test('redacts PGP keys, mismatched END labels, ghu_/ghr_ tokens, and colon passwords', () => {
    const { sanitizeCommand } = require('../../scripts/hooks/post-bash-command-log');

    const pgp = sanitizeCommand(
      'cat <<EOF\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nSECRET_PGP_BODY_123\n-----END PGP PRIVATE KEY BLOCK-----\nEOF'
    );
    assert.ok(!pgp.includes('SECRET_PGP_BODY_123'), pgp);
    assert.ok(pgp.includes('<REDACTED>'), pgp);

    const mismatched = sanitizeCommand(
      '-----BEGIN RSA PRIVATE KEY-----\nPART1\n-----END FAKE PRIVATE KEY-----\nSECRET_PART2\n-----END RSA PRIVATE KEY-----'
    );
    assert.ok(!mismatched.includes('PART1'), mismatched);
    assert.ok(!mismatched.includes('SECRET_PART2'), mismatched);
    assert.strictEqual(mismatched, '<REDACTED>');

    const fakeUserToken = 'ghu_TEST_EXAMPLE';
    const fakeRefreshToken = 'ghr_TEST_EXAMPLE';
    assert.strictEqual(sanitizeCommand(`curl -H ${fakeUserToken} -H ${fakeRefreshToken}`),
      'curl -H <REDACTED> -H <REDACTED>');

    for (const prefix of ['X_', 'A', '1', '']) {
      assert.strictEqual(sanitizeCommand(`echo ${prefix}${fakeUserToken}`),
        `echo ${prefix}<REDACTED>`);
    }

    for (const value of [FAKE_VALUE, '"sample two words"', "'sample two words'", 'sample\\two\\ words']) {
      assert.strictEqual(sanitizeCommand(`login --password: ${value} --next`),
        'login --password=<REDACTED> --next');
    }
    assert.strictEqual(sanitizeCommand('PASSWORD= git status'), 'PASSWORD= git status');
    assert.strictEqual(sanitizeCommand(`echo password= ${FAKE_VALUE} > app.ini`),
      'echo password=<REDACTED> > app.ini');
    for (const key of ['password', 'api_key']) {
      assert.strictEqual(sanitizeCommand(`cat > app.ini <<EOF\n${key}= ${FAKE_VALUE}\nEOF`),
        `cat > app.ini <<EOF ${key}=${key === 'password' ? '' : ' '}<REDACTED> EOF`);
    }
    assert.strictEqual(sanitizeCommand(`PASSWORD= cat <<'EOF'\npassword= ${FAKE_VALUE}\nEOF`),
      "PASSWORD= cat <<'EOF' password=<REDACTED> EOF");
    assert.strictEqual(sanitizeCommand(`cat > app.ini <<EOF\npassword=&${FAKE_VALUE}\nEOF`),
      'cat > app.ini <<EOF password=<REDACTED> EOF');
    assert.strictEqual(sanitizeCommand(`cat > app.ini <<EOF\npassword=a&b;c|d\nEOF`),
      'cat > app.ini <<EOF password=<REDACTED> EOF');
    assert.strictEqual(sanitizeCommand(`cat > app.ini <<EOF\npassword=correct horse battery staple\nEOF`),
      'cat > app.ini <<EOF password=<REDACTED> EOF');
    assert.strictEqual(sanitizeCommand(`cat <<EOF\nhello\nEOF\napp --password=first\\ second --next`),
      'cat <<EOF hello EOF app --password=<REDACTED> --next');
    assert.strictEqual(sanitizeCommand(`cat <<\\EOF\npassword= ${FAKE_VALUE}\nEOF`),
      'cat <<\\EOF password=<REDACTED> EOF');
    assert.strictEqual(sanitizeCommand(`cat <<'END-TAG'\npassword= ${FAKE_VALUE}\nEND-TAG`),
      "cat <<'END-TAG' password=<REDACTED> END-TAG");
    assert.strictEqual(sanitizeCommand(`cat <<A <<B\nhello\nA\npassword= ${FAKE_VALUE}\nB`),
      'cat <<A <<B hello A password=<REDACTED> B');
    assert.strictEqual(sanitizeCommand('env PASSWORD= git status'), 'env PASSWORD= git status');
    assert.strictEqual(sanitizeCommand('# API_TOKEN= opaque-canary'), '# API_TOKEN= <REDACTED>');
    assert.strictEqual(sanitizeCommand('PASSWORD=\rcanary ./client'), 'password=<REDACTED> ./client');
    assert.strictEqual(sanitizeCommand('app --password=first\rtail --next'), 'app --password=<REDACTED> --next');
    assert.strictEqual(sanitizeCommand('FOO=1 PASSWORD= git status'), 'FOO=1 PASSWORD= git status');
    assert.strictEqual(sanitizeCommand('(PASSWORD= cmd)'), '(PASSWORD= cmd)');
    assert.strictEqual(sanitizeCommand('echo $(PASSWORD= cmd)'), 'echo $(PASSWORD= cmd)');
    assert.strictEqual(sanitizeCommand(`cat <<'A\\B'\npassword= ${FAKE_VALUE}\nA\\B`),
      "cat <<'A\\B' password=<REDACTED> A\\B");
    assert.strictEqual(sanitizeCommand(`cat <<''\npassword= ${FAKE_VALUE}\n\napp --password=${FAKE_VALUE}`),
      "cat <<'' password=<REDACTED>  app --password=<REDACTED>");
    assert.strictEqual(sanitizeCommand(`cat <<EOF\npassword="unclosed\nEOF\napp --password=${FAKE_VALUE}`),
      'cat <<EOF password=<REDACTED> EOF app --password=<REDACTED>');
    assert.strictEqual(sanitizeCommand('cat > env.sh <<EOF\nPASSWORD="first\nsecond"\nEOF'),
      'cat > env.sh <<EOF password=<REDACTED> EOF');
    assert.strictEqual(sanitizeCommand('echo `true` PASSWORD= sample'), 'echo `true` password=<REDACTED>');
    assert.strictEqual(sanitizeCommand('$(printf echo) PASSWORD= synthetic-value'), '$(printf echo) password=<REDACTED>');
    assert.strictEqual(sanitizeCommand('echo\\\n PASSWORD= sample'), 'echo\\  password=<REDACTED>');
    assert.strictEqual(sanitizeCommand('FOO=$(true) PASSWORD= git status'), 'FOO=$(true) PASSWORD= git status');
    assert.strictEqual(sanitizeCommand(`export PASSWORD= ${FAKE_VALUE}`), 'export password=<REDACTED>');
    // Repeated empty assignments and nested substitutions stay linear.
    const repeatedEmpty = 'PASSWORD= '.repeat(2500) + 'git status';
    const started = Date.now();
    assert.strictEqual(sanitizeCommand(repeatedEmpty), repeatedEmpty);
    const nested = 'A=x$('.repeat(4000) + 'PASSWORD= cmd' + ')'.repeat(4000);
    assert.strictEqual(sanitizeCommand(nested), nested);
    assert.ok(Date.now() - started < 1000, 'Repeated empty assignments / nested substitutions exceeded 1s budget');
    assert.strictEqual(sanitizeCommand(`login --private_key=${FAKE_VALUE} --next`),
      `login --private_key=<REDACTED> --next`);
    assert.strictEqual(sanitizeCommand(`AWS_ACCESS_KEY=${FAKE_VALUE} cmd`),
      'AWS_ACCESS_KEY=<REDACTED> cmd');
    assert.strictEqual(sanitizeCommand(`passwd=${FAKE_VALUE} DB_PASSWD: ${FAKE_VALUE}`),
      'password=<REDACTED> DB_password=<REDACTED>');
    assert.strictEqual(sanitizeCommand('MAX_TOKENS=4096 app'), 'MAX_TOKENS=4096 app');
    assert.strictEqual(sanitizeCommand('MAX_PASSWORD=123 app'), 'MAX_password=<REDACTED> app');
    assert.strictEqual(sanitizeCommand('PASSWORD=bearer npm test'), 'password=<REDACTED> npm test');
  })
)
  passed++;
else failed++;

if (
  test('keeps heredoc bodies and quote state aligned and handles nonbreaking spaces', () => {
    const nbsp = '\u00a0';
    // Body apostrophes must neither expose the password nor swallow the next command.
    assert.strictEqual(
      sanitizeCommand("cat <<EOF\nIt's fine\npassword=supersecret\nEOF\ngit status"),
      "cat <<EOF It's fine password=<REDACTED> EOF git status"
    );
    assert.strictEqual(
      sanitizeCommand(`cat <<$'EOF'\nhello\nEOF\napp --password=${FAKE_VALUE}; git status`),
      "cat <<$'EOF' hello EOF app --password=<REDACTED>; git status"
    );
    assert.strictEqual(
      sanitizeCommand(`cat <<$'E\\x4fF'\nhello\nEOF\napp --password=${FAKE_VALUE}; git status`),
      "cat <<$'E\\x4fF' hello EOF app --password=<REDACTED>; git status"
    );
    assert.strictEqual(
      sanitizeCommand("cat <<EOF\nhello\nEOF\r\nAPI_TOKEN= canary-cr-boundary\nEOF"),
      "cat <<EOF hello EOF\r API_TOKEN= <REDACTED> EOF"
    );
    const continuedTail = ['second', 'canary'].join('-');
    assert.strictEqual(
      sanitizeCommand(`cat <<EOF\nAPI_TOKEN=first\\\n${continuedTail}\nEOF`),
      'cat <<EOF API_TOKEN=<REDACTED> EOF'
    );
    assert.strictEqual(
      sanitizeCommand("cat <<EOF\ndon't\nEOF\npassword=supersecret\ngit status"),
      "cat <<EOF don't EOF password=<REDACTED> git status"
    );
    assert.strictEqual(
      sanitizeCommand("cat <<EOF\nit's fine\nEOF\nPASSWORD= git status"),
      "cat <<EOF it's fine EOF PASSWORD= git status"
    );
    assert.strictEqual(
      sanitizeCommand("cat <<EOF\ndon't worry\npassword=\"first\nsecond\"\nEOF\ngit status"),
      "cat <<EOF don't worry password=<REDACTED> EOF git status"
    );
    assert.strictEqual(
      sanitizeCommand("cat <<EOF\n\"unclosed\npassword=val1\nEOF\napp --password=val2; git status"),
      'cat <<EOF "unclosed password=<REDACTED> EOF app --password=<REDACTED>; git status'
    );

    // Quoted, escaped, commented `<<`, and here-strings must not start heredoc bodies.
    for (const prefix of ['echo "<<EOF"', "echo '<<EOF'", 'echo \\<<EOF', '# cat <<EOF', 'echo ok # <<EOF', 'cat <<<EOF']) {
      const sanitized = sanitizeCommand(`${prefix}\npassword=secret; git status`);
      assert.strictEqual(sanitized, `${prefix} password=<REDACTED>; git status`, prefix);
    }
    assert.strictEqual(
      sanitizeCommand('echo "line1\n<<EOF"\npassword=secret; git status'),
      'echo "line1 <<EOF" password=<REDACTED>; git status'
    );
    assert.strictEqual(
      sanitizeCommand("cat <<EOF\nhello\nEOF\n# don't\nPASSWORD= git status"),
      "cat <<EOF hello EOF # don't PASSWORD= git status"
    );
    // Escaped space before `#` is part of the word, not a comment start.
    assert.strictEqual(
      sanitizeCommand('env NOTE=a\\ #note cat > app.ini <<EOF\npassword= synthetic-value\nEOF'),
      'env NOTE=a\\ #note cat > app.ini <<EOF password=<REDACTED> EOF'
    );
    // Quoted credentials inside shell comments stay completely redacted.
    assert.strictEqual(
      sanitizeCommand('echo ok # login "--password=first second"'),
      'echo ok # login "--password=<REDACTED>"'
    );
    // Trailing backslash in a comment must not carry its quote across the newline.
    assert.strictEqual(
      sanitizeCommand('# example "\\\necho "--password=first second"'),
      '# example "\\ echo "--password=<REDACTED>"'
    );

    // Nonbreaking spaces are not shell separators and must never leave password tails visible.
    const nbspCases = [
      [`PASSWORD=${nbsp}secret`, 'password=<REDACTED>'],
      [`PASSWORD=first${nbsp}tail`, 'password=<REDACTED>'],
      [`PASSWORD=a${nbsp}b${nbsp}c --next`, 'password=<REDACTED> --next'],
      [`FOO=1${nbsp}PASSWORD= secret`, `FOO=1${nbsp}password=<REDACTED>`],
      [`FOO=1 PASSWORD=${nbsp}secret`, 'FOO=1 password=<REDACTED>'],
      [`A=x${nbsp}PASSWORD= secret`, `A=x${nbsp}password=<REDACTED>`],
      [`app --password=first${nbsp}tail --next`, 'app --password=<REDACTED> --next'],
      [`login --password: a${nbsp}b --next`, 'login --password=<REDACTED> --next'],
      [`env${nbsp}PASSWORD=${nbsp}secret`, `env${nbsp}password=<REDACTED>`],
      ['PASSWORD=first tail', 'password=<REDACTED> tail'],
      ['PASSWORD= git status', 'PASSWORD= git status'],
    ];
    for (const [cmd, expected] of nbspCases) {
      assert.strictEqual(sanitizeCommand(cmd), expected, JSON.stringify(cmd));
    }

    // Many heredocs remain linear via the monotonic range cursor.
    const manyHeredocs = "cat <<EOF\nit's ok\npassword=secretval\nEOF\n".repeat(400) + 'git status';
    const start = Date.now();
    const out = sanitizeCommand(manyHeredocs);
    assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
    assert.ok(!out.includes('secretval'));
    assert.ok(out.endsWith('git status'));

    // Real audit and cost hook regressions: redact complete values, keep later command, pass through stdout.
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-log-heredoc-'));
    try {
      const commands = [
        "cat <<EOF\nIt's fine\npassword=supersecret\nEOF\ngit status",
        `PASSWORD=first${nbsp}secret_tail; git status`,
        '# cat <<EOF\npassword=secretval; git status',
      ];
      for (const [mode, fileName] of [
        ['audit', 'bash-commands.log'],
        ['cost', 'cost-tracker.log'],
      ]) {
        for (const command of commands) {
          const payload = { tool_input: { command } };
          const result = runHook(mode, payload, homeDir);
          assert.strictEqual(result.status, 0, result.stdout + result.stderr);
          assert.strictEqual(result.stdout, JSON.stringify(payload), `${mode} stdout pass-through`);
        }
        const logContent = fs.readFileSync(path.join(homeDir, '.claude', fileName), 'utf8');
        assert.ok(!logContent.includes('supersecret'), `${mode} leaked supersecret: ${logContent}`);
        assert.ok(!logContent.includes('secret_tail'), `${mode} leaked secret_tail: ${logContent}`);
        assert.ok(!logContent.includes('secretval'), `${mode} leaked secretval: ${logContent}`);
        assert.ok(logContent.includes('<REDACTED>'), `${mode} missing redaction marker`);
        assert.strictEqual((logContent.match(/git status/g) || []).length, commands.length, `${mode} lost later command`);
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })
)
  passed++;
else failed++;

console.log(`\nPassed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
