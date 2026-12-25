'use strict';

const assert = require('assert');
const {
  classifyPowerShellDestructiveCommand,
} = require('../../scripts/lib/powershell-destructive-command');

const RULES = Object.freeze({
  REMOVE_RECURSE: 'powershell.remove-item.recurse',
  REMOVE_FORCE: 'powershell.remove-item.force',
  REMOVE_WILDCARD: 'powershell.remove-item.wildcard',
  REMOVE_SPLAT: 'powershell.remove-item.splat',
  PIPELINE_RECURSE: 'powershell.remove-item.pipeline-recurse',
  CLEAR_CONTENT: 'powershell.clear-content',
  CLEAR_DISK: 'powershell.clear-disk',
  FORMAT_VOLUME: 'powershell.format-volume',
  DOTNET_DIRECTORY_DELETE: 'powershell.dotnet.directory-delete',
  DOTNET_FILE_DELETE: 'powershell.dotnet.file-delete',
  CMD_RECURSIVE_DELETE: 'powershell.cmd.recursive-delete',
  DYNAMIC_EXECUTION: 'powershell.dynamic-execution',
  SCAN_DEPTH_EXCEEDED: 'powershell.scan-depth-exceeded',
});

console.log('=== Testing powershell-destructive-command.js ===\n');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${error.message}`);
    failed += 1;
  }
}

function classify(command) {
  const findings = classifyPowerShellDestructiveCommand(command);
  assert.ok(Array.isArray(findings), 'classifier must return an array');
  assert.ok(
    findings.every(ruleId => typeof ruleId === 'string' && ruleId.length > 0),
    'every finding must be a non-empty rule-id string'
  );
  assert.strictEqual(
    new Set(findings).size,
    findings.length,
    `findings must be unique: ${JSON.stringify(findings)}`
  );
  return findings;
}

function expectRules(command, expected) {
  const actual = classify(command);
  assert.deepStrictEqual(
    [...actual].sort(),
    [...expected].sort(),
    `unexpected findings for ${JSON.stringify(command)}`
  );
}

function expectSafe(command) {
  expectRules(command, []);
}

console.log('Remove-Item forms:');

test('classifies recursive and force parameters independently', () => {
  expectRules('Remove-Item -Recurse -Force C:/tmp/demo', [
    RULES.REMOVE_RECURSE,
    RULES.REMOVE_FORCE,
  ]);
  expectRules('Remove-Item -Recurse C:/tmp/demo', [RULES.REMOVE_RECURSE]);
  expectRules('Remove-Item -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
});

test('classifies PowerShell parameter abbreviations case-insensitively', () => {
  expectRules('REMOVE-ITEM -Rec -Fo C:/tmp/demo', [
    RULES.REMOVE_RECURSE,
    RULES.REMOVE_FORCE,
  ]);
});

test('normalizes every PowerShell command-parameter dash character', () => {
  expectRules('Remove-Item –Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('Remove-Item —Recurse C:/tmp/demo', [RULES.REMOVE_RECURSE]);
  expectRules('Remove-Item ―Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
});

test('normalizes PowerShell backtick obfuscation after finding executable ranges', () => {
  expectRules('Rem`ove-Item -Rec`urse C:/tmp/demo', [RULES.REMOVE_RECURSE]);
});

test('classifies recursive Remove-Item aliases', () => {
  for (const alias of ['ri', 'rm', 'rmdir', 'rd', 'del', 'erase']) {
    expectRules(`${alias} -Recurse C:/tmp/demo`, [RULES.REMOVE_RECURSE]);
  }
  expectRules('rp -Force HKCU:/Software/Demo -Name setting', [RULES.REMOVE_FORCE]);
  expectRules('Remove-ItemProperty -Force HKCU:/Software/Demo -Name setting', [
    RULES.REMOVE_FORCE,
  ]);
});

test('classifies wildcard targets, including quoted provider paths', () => {
  expectRules('Remove-Item C:/build/*', [RULES.REMOVE_WILDCARD]);
  expectRules('Remove-Item "C:/build/file?.tmp"', [RULES.REMOVE_WILDCARD]);
});

test('classifies splatted Remove-Item parameters', () => {
  expectRules('Remove-Item @deleteParams', [RULES.REMOVE_SPLAT]);
});

test('returns deterministic, unique rule IDs when a rule matches repeatedly', () => {
  const command = 'Remove-Item -Force C:/one; Remove-Item -Force C:/two';
  const first = classify(command);
  const second = classify(command);

  assert.deepStrictEqual(first, second);
  assert.deepStrictEqual(first, [RULES.REMOVE_FORCE]);
});

console.log('\nAdditional destructive APIs:');

test('classifies Clear-Content, Clear-Disk, and Format-Volume', () => {
  expectRules('Clear-Content C:/tmp/log.txt', [RULES.CLEAR_CONTENT]);
  expectRules('Clear-Disk -Number 2 -RemoveData -Confirm:$false', [RULES.CLEAR_DISK]);
  expectRules('Format-Volume -DriveLetter D -Force', [RULES.FORMAT_VOLUME]);
});

test('classifies .NET directory and file deletion', () => {
  expectRules("[System.IO.Directory]::Delete('C:/tmp/demo', $true)", [
    RULES.DOTNET_DIRECTORY_DELETE,
  ]);
  expectRules("[IO.File]::Delete('C:/tmp/demo.txt')", [
    RULES.DOTNET_FILE_DELETE,
  ]);
  expectRules("[IO.Fi`le]::Delete('C:/tmp/demo.txt')", [
    RULES.DOTNET_FILE_DELETE,
  ]);
});

test('classifies recursive cmd.exe deletion reached through PowerShell', () => {
  expectRules('cmd /c rd /s /q C:/tmp/demo', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules('cmd.exe /c del /s /q C:/tmp/demo/*', [
    RULES.CMD_RECURSIVE_DELETE,
  ]);
  expectRules('cmd /c "rd /s /q C:/tmp/demo"', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules('cmd /c @rd /s /q C:/tmp/demo', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules('cmd /c --% rd /s /q C:/tmp/demo', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules('cmd /c if exist C:/tmp/demo rd /s /q C:/tmp/demo', [
    RULES.CMD_RECURSIVE_DELETE,
  ]);
  expectRules('cmd /c "(rd /s /q C:/tmp/demo)"', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules('cmd /c (rd /s /q C:/tmp/demo)', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules('cmd /c if /i "x"=="x" rd /s /q C:/tmp/demo', [
    RULES.CMD_RECURSIVE_DELETE,
  ]);
  expectRules('cmd /c for %i in (1) do rd /s /q C:/tmp/demo', [
    RULES.CMD_RECURSIVE_DELETE,
  ]);
  expectRules('cmd /c call rd /s /q C:/tmp/demo', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules('cmd /c start /wait rd /s /q C:/tmp/demo', [
    RULES.CMD_RECURSIVE_DELETE,
  ]);
  expectRules('cmd /c if exist C:/never echo safe else rd /s /q C:/tmp/demo', [
    RULES.CMD_RECURSIVE_DELETE,
  ]);
  for (const command of [
    'cmd /c if exist C:/never echo safe else if exist C:/never echo safe else rd /s /q C:/tmp/demo',
    'cmd /c for %i in (1) do if exist C:/never echo safe else rd /s /q C:/tmp/demo',
    'cmd /c call call rd /s /q C:/tmp/demo',
    'cmd /c start "job" /wait cmd /c rd /s /q C:/tmp/demo',
    'cmd /c >nul rd /s /q C:/tmp/demo',
    'cmd /c if /i "x" EQU "x" rd /s /q C:/tmp/demo',
    'cmd /c if 1 NEQ 2 rd /s /q C:/tmp/demo',
    'cmd /c if /i "x" EQU "x" if 1 NEQ 2 rd /s /q C:/tmp/demo',
  ]) {
    expectRules(command, [RULES.CMD_RECURSIVE_DELETE]);
  }
});

test('classifies pipeline recursion evidence upstream of Remove-Item', () => {
  expectRules('Get-ChildItem C:/tmp -Recurse | Remove-Item', [
    RULES.PIPELINE_RECURSE,
  ]);
});

console.log('\nNested shell payloads:');

test('does not resolve earlier invocations from later scalar assignments', () => {
  for (const invocation of [
    'pwsh -Command "$payload"',
    'pwsh -Command:$payload',
    'pwsh -EncodedCommand:$payload',
    'Invoke-Expression $payload',
    '& $payload',
  ]) {
    expectRules(`${invocation}; $payload = 'Write-Output ok'`, [RULES.DYNAMIC_EXECUTION]);
  }
  expectRules('pwsh -Command "$payload"; $payload = "Remove-Item -Force C:/tmp/demo"', [
    RULES.DYNAMIC_EXECUTION,
  ]);
  expectSafe('$payload = "Write-Output ok"; pwsh -Command "$payload"');
});

test('resolves scalar values supplied to aliases and shell stdin', () => {
  for (const command of [
    "$cmd='Remove-Item'; Set-Alias zap $cmd; zap -Force C:/tmp/demo",
    "$cmd='Remove-Item'; New-Alias -Name zap -Value $cmd; zap -Force C:/tmp/demo",
    "$cmd='Remove-Item'; Set-Alias -Name zap -Value:$cmd; zap -Force C:/tmp/demo",
    '$cmd=\'Remove-Item\'; Set-Alias zap "$cmd"; zap -Force C:/tmp/demo',
    "$payload='Remove-Item -Force C:/tmp/demo'; $payload | pwsh -Command -",
    "$payload='Remove-Item -Force C:/tmp/demo'; Write-Output $payload | pwsh -Command -",
    '$payload=\'Remove-Item -Force C:/tmp/demo\'; "$payload" | pwsh -Command -',
    '$payload=\'Remove-Item -Force C:/tmp/demo\'; Write-Output "$payload" | pwsh -Command -',
  ]) {
    expectRules(command, [RULES.REMOVE_FORCE]);
  }
  expectSafe('Set-Alias zap $runtimeCommand');
  expectSafe("$cmd='Write-Output'; Set-Alias zap $cmd; zap ok");
  expectSafe("$payload='Write-Output ok'; $payload | pwsh -Command -");
  expectSafe("$payload='Remove-Item -Force C:/tmp/demo'; '$payload' | pwsh -Command -");
  expectSafe("$cmd='Remove-Item'; Set-Alias zap '$cmd'; zap -Force C:/tmp/demo");
});

test('binds remaining alias positional arguments after named parameters', () => {
  for (const definition of [
    'Set-Alias -Name zap $cmd',
    'New-Alias -Name:zap $cmd',
    'Set-Alias -Value $cmd zap',
    'New-Alias zap -Value:$cmd',
  ]) {
    expectRules(`$cmd='Remove-Item'; ${definition}; zap -Force C:/tmp/demo`, [
      RULES.REMOVE_FORCE,
    ]);
    expectRules(`${definition}; zap -Force C:/tmp/demo`, [RULES.DYNAMIC_EXECUTION]);
    expectRules(`${definition}; zap -Force C:/tmp/demo; $cmd='Write-Output'`, [
      RULES.DYNAMIC_EXECUTION,
    ]);
    expectSafe(`$cmd='Write-Output'; ${definition}; zap ok`);
    expectSafe(definition);
  }
  expectRules('Set-Alias -Name zap Remove-Item; zap -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('Set-Alias -Value Remove-Item zap; zap -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectSafe("$cmd='Remove-Item'; Set-Alias -Name zap '$cmd'; zap -Force C:/tmp/demo");
});

test('binds alias auxiliary parameters independently of their layout', () => {
  const parameters = [
    '-Scope Global', '-Sc:Global', '-Description demo', '-Desc:demo',
    '-Option AllScope', '-Opt:AllScope', '-Option ReadOnly, Private',
    '-Force', '-Fo:$false', '-PassThru', '-Pass:$false',
    '-Verbose', '-vb:$false', '-Debug', '-db:$false',
    '-Confirm:$false', '-cf:$false', '-WhatIf:$false', '-wi:$false',
    '-ErrorAction Stop', '-ea:Stop', '-WarningAction Continue', '-wa:Continue',
    '-InformationAction Continue', '-infa:Continue', '-ProgressAction Continue',
    '-proga:Continue', '-ErrorVariable errors', '-ev:errors',
    '-WarningVariable warnings', '-wv:warnings', '-InformationVariable info', '-iv:info',
    '-OutVariable output', '-ov:output', '-OutBuffer 1', '-ob:1',
    '-PipelineVariable item', '-pv:item',
  ];
  for (const command of ['Set-Alias', 'New-Alias', 'sal', 'nal']) {
    for (const parameter of parameters) {
      for (const args of [
        `${parameter} -Name zap $cmd`,
        `-Name zap ${parameter} $cmd`,
        `-Name zap $cmd ${parameter}`,
        `${parameter} zap -Value $cmd`,
        `${parameter} zap $cmd`,
      ]) {
        const definition = `${command} ${args}`;
        expectRules(`$cmd='Remove-Item'; ${definition}; zap -Force C:/tmp/demo`, [RULES.REMOVE_FORCE]);
        expectRules(`${definition}; zap -Force C:/tmp/demo`, [RULES.DYNAMIC_EXECUTION]);
        expectSafe(`$cmd='Write-Output'; ${definition}; zap ok`);
        expectSafe(definition);
      }
    }
  }
  expectRules('Set-Alias -Scope Global -Name zap Remove-Item; zap -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
});

test('gates invoked aliases with unsupported or ambiguous parameter binding', () => {
  for (const definition of [
    'Set-Alias -Unknown demo -Name zap Write-Output',
    'Set-Alias -Unknown demo zap Write-Output',
    'Set-Alias -Name zap -V Write-Output',
    'Set-Alias -Name zap -Option AllScope extra Write-Output',
    'Set-Alias -Name zap @parameters',
  ]) {
    expectRules(`${definition}; zap ok`, [RULES.DYNAMIC_EXECUTION]);
    expectSafe(`${definition}; Write-Output ok`);
  }
});

test('gates unresolved aliases and stdin without using later or reassigned scalars', () => {
  for (const command of [
    'Set-Alias zap $cmd; zap -Force C:/tmp/demo',
    "Set-Alias zap $cmd; zap -Force C:/tmp/demo; $cmd='Write-Output'",
    "$cmd='Remove-Item'; Set-Alias zap $cmd; $cmd='Write-Output'; zap -Force C:/tmp/demo",
    '$payload | pwsh -Command -',
    'Write-Output $payload | pwsh -Command -',
    "$payload | pwsh -Command -; $payload='Write-Output ok'",
    "$payload='Remove-Item -Force C:/tmp/demo'; $payload | pwsh -Command -; $payload='Write-Output ok'",
  ]) {
    expectRules(command, [RULES.DYNAMIC_EXECUTION]);
  }
});

test('classifies powershell and pwsh command payloads recursively', () => {
  expectRules(
    'powershell -Command "Remove-Item -Recurse C:/tmp/demo"',
    [RULES.REMOVE_RECURSE]
  );
  expectRules(
    "pwsh -c 'Remove-Item -Force C:/tmp/demo'",
    [RULES.REMOVE_FORCE]
  );
  expectRules(
    'cmd /c pwsh -Command "Remove-Item -Force C:/tmp/demo"',
    [RULES.REMOVE_FORCE]
  );
  expectRules(
    "'Remove-Item -Force C:/tmp/demo' | pwsh -Command -",
    [RULES.REMOVE_FORCE]
  );
  expectRules(
    "Write-Output 'Remove-Item -Force C:/tmp/demo' | pwsh -Command -",
    [RULES.REMOVE_FORCE]
  );
  expectRules("@('Remove-Item -Force C:/tmp/demo') | pwsh -Command -", [
    RULES.REMOVE_FORCE,
  ]);
  expectRules("@'\nRemove-Item -Force C:/tmp/demo\n'@ | pwsh -Command -", [
    RULES.REMOVE_FORCE,
  ]);
  expectRules("@'\nRemove-Item -Force C:/tmp/demo\n'@ | pwsh -NoProfile -Command -", [
    RULES.REMOVE_FORCE,
  ]);
  expectRules(
    "Write-Output \"[IO.File]::Delete('C:/tmp/demo')\" | pwsh -Command -",
    [RULES.DOTNET_FILE_DELETE]
  );
  expectRules('pwsh -CommandWithArgs "Remove-Item -Force C:/tmp/demo"', [
    RULES.REMOVE_FORCE,
  ]);
  expectRules('pwsh -cwa "Remove-Item -Force C:/tmp/demo"', [RULES.REMOVE_FORCE]);
  expectRules('pwsh -Command:"Remove-Item -Force C:/tmp/demo"', [RULES.REMOVE_FORCE]);
  expectRules('pwsh -Command:Remove-Item -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules(
    "Start-Process pwsh -ArgumentList '-NoProfile -Command \"Remove-Item -Force C:/tmp/demo\"'",
    [RULES.REMOVE_FORCE]
  );
  for (const command of [
    "Start-Process pwsh -ArgumentList '-NoProfile','-Command','Remove-Item -Force C:/tmp/demo'",
    "Start-Process -FilePath pwsh -ArgumentList '-NoProfile', '-Command', 'Remove-Item -Force C:/tmp/demo'",
    "saps pwsh -ArgumentList '-NoProfile','-c','Remove-Item -Force C:/tmp/demo'",
    "Start-Process pwsh -ArgumentList @('-NoProfile','-Command','Remove-Item -Force C:/tmp/demo')",
    "Start-Process pwsh '-Command \"Remove-Item -Force C:/tmp/demo\"'",
    "Start-Process pwsh -Args '-Command \"Remove-Item -Force C:/tmp/demo\"'",
    "Start-Process -FilePath:pwsh -ArgumentList '-Command \"Remove-Item -Force C:/tmp/demo\"'",
    "Start-Process pwsh -ArgumentList:'-Command \"Remove-Item -Force C:/tmp/demo\"'",
    "Start-Process -Fi:pwsh -Arg:'-Command \"Remove-Item -Force C:/tmp/demo\"'",
    "Start-Process -ArgumentList '-Command \"Remove-Item -Force C:/tmp/demo\"' -FilePath pwsh",
    "Start-Process -WindowStyle Hidden pwsh -ArgumentList '-Command \"Remove-Item -Force C:/tmp/demo\"'",
    "Start-Process -WorkingDirectory C:/tmp pwsh -ArgumentList '-Command \"Remove-Item -Force C:/tmp/demo\"'",
    "Start-Process pwsh '-NoProfile','-Command','Remove-Item -Force C:/tmp/demo'",
    "Start-Process pwsh -ArgumentList @('-NoProfile',('-Command'),('Remove-Item -Force C:/tmp/demo'))",
  ]) {
    expectRules(command, [RULES.REMOVE_FORCE]);
  }
  expectRules("Start-Process cmd -ArgumentList '/c rd /s /q C:/tmp/demo'", [
    RULES.CMD_RECURSIVE_DELETE,
  ]);
  expectRules(
    "$params=@{FilePath='pwsh';ArgumentList='-Command \"Remove-Item -Force C:/tmp/demo\"'}; Start-Process @params",
    [RULES.DYNAMIC_EXECUTION]
  );
  expectRules(
    "$global:params=@{FilePath='pwsh';ArgumentList='-Command \"Remove-Item -Force C:/tmp/demo\"'}; Start-Process @global:params",
    [RULES.DYNAMIC_EXECUTION]
  );
  expectRules(
    "$shell='pwsh'; 'Remove-Item -Force C:/tmp/demo' | & $shell -Command -",
    [RULES.REMOVE_FORCE]
  );
  expectRules("@'\nRemove-Item -Force C:/tmp/demo\n'@ | & pwsh -Command -", [
    RULES.REMOVE_FORCE,
  ]);
});

test('classifies UTF-16LE EncodedCommand payloads', () => {
  const payload = Buffer.from(
    'Remove-Item C:/tmp/demo/*',
    'utf16le'
  ).toString('base64');

  expectRules(`pwsh -EncodedCommand ${payload}`, [RULES.REMOVE_WILDCARD]);
  expectRules(`pwsh -EncodedCommand:${payload}`, [RULES.REMOVE_WILDCARD]);
  expectRules(`$payload='${payload}'; pwsh -EncodedCommand:$payload`, [
    RULES.REMOVE_WILDCARD,
  ]);
  expectRules('pwsh -EncodedCommand $runtimePayload', [RULES.DYNAMIC_EXECUTION]);
  expectSafe(`$payload='${payload}'; pwsh -EncodedCommand:\`$payload`);
  expectSafe(`$payload='${payload}'; pwsh -EncodedCommand:'$payload'`);
});

test('ignores an invalid EncodedCommand payload without throwing', () => {
  assert.doesNotThrow(() => classify('pwsh -EncodedCommand %%%not-base64%%%'));
  expectSafe('pwsh -EncodedCommand %%%not-base64%%%');
});

test('bounds deeply nested encoded commands and reports conservative evidence', () => {
  let command = 'Remove-Item -Recurse C:/tmp/demo';
  for (let depth = 0; depth < 8; depth += 1) {
    const payload = Buffer.from(command, 'utf16le').toString('base64');
    command = `pwsh -EncodedCommand ${payload}`;
  }

  expectRules(command, [RULES.SCAN_DEPTH_EXCEEDED]);
});

function nestInIfBlocks(command, levels) {
  let nested = command;
  for (let level = 0; level < levels; level += 1) {
    nested = `if ($true) { ${nested} }`;
  }
  return nested;
}

test('does not spend the re-parse budget on nested literal containers', () => {
  expectSafe(
    'foreach ($f in 1,2) { gci | ForEach-Object { if ($_.Length) { if ($f) { "$($_.Name)" } } } }'
  );
  expectSafe(nestInIfBlocks('Get-Content C:/tmp/demo', 32));
  expectRules(nestInIfBlocks('Remove-Item -Recurse C:/tmp/demo', 32), [RULES.REMOVE_RECURSE]);
});

test('fails closed when script blocks exceed their own bound', () => {
  expectRules(nestInIfBlocks('Get-Content C:/tmp/demo', 33), [RULES.SCAN_DEPTH_EXCEEDED]);
  const deferred = '$f = { Get-Content C:/tmp/demo }; & $f';
  expectSafe(nestInIfBlocks(deferred, 31));
  expectRules(nestInIfBlocks(deferred, 32), [RULES.SCAN_DEPTH_EXCEEDED]);
});

test('fails closed on an unresolved hashtable member invocation', () => {
  const command = nestInIfBlocks('$h = @{ a = { Remove-Item -Force C:/tmp/demo } }; $h.a.Invoke()', 5);
  expectRules(command, [RULES.DYNAMIC_EXECUTION]);
  expectSafe(nestInIfBlocks('Get-Content C:/tmp/demo', 5));
});

test('uses only the current script-block member binding after reassignment', () => {
  expectSafe('$h.a = { Remove-Item -Force C:/tmp/demo }; $h.a = { Get-Content C:/tmp/demo }; $h.a.Invoke()');
  expectRules('$h.a = { Get-Content C:/tmp/demo }; $h.a = { Remove-Item -Force C:/tmp/demo }; $h.a.Invoke()', [RULES.REMOVE_FORCE]);
  expectRules('$h.a = { Get-Content C:/tmp/demo }; $h = @{}; $h.a.Invoke()', [RULES.DYNAMIC_EXECUTION]);
  expectRules('$h.a = { Remove-Item -Force C:/tmp/demo }; $h.a.Invoke(); $h.a = { Get-Content C:/tmp/demo }', [RULES.REMOVE_FORCE]);
  expectSafe('$h.a = { Get-Content C:/tmp/demo }; $h.a.Invoke(); $h.a = { Remove-Item -Force C:/tmp/demo }');
  expectSafe("$b = { Write-Output 1 }; Write-Output '; $b = harmless'; $b.Invoke()");
});

test('fails closed when deeply nested blocks change tracked state', () => {
  expectRules(
    `Set-Alias wipe Write-Output\n${nestInIfBlocks('Set-Alias wipe Remove-Item', 5)}\nwipe -Recurse C:/tmp/demo`,
    [RULES.SCAN_DEPTH_EXCEEDED]
  );
  expectRules(
    `$cmd = 'Remove-Item'\nif ($false) { ${nestInIfBlocks("$cmd = 'Write-Output'", 4)} }\n& $cmd -Recurse C:/tmp/demo`,
    [RULES.SCAN_DEPTH_EXCEEDED]
  );
  expectRules(
    `Set-Alias wipe Write-Output
${nestInIfBlocks("iex 'Set-Alias wipe Remove-Item'", 5)}
wipe -Recurse C:/tmp/demo`,
    [RULES.SCAN_DEPTH_EXCEEDED]
  );
  expectSafe(nestInIfBlocks('$size = $_.Length; Get-Content C:/tmp/demo', 5));
  expectSafe(nestInIfBlocks('Write-Output "Set-Alias"', 5));
  expectSafe(nestInIfBlocks('Get-Content C:/data/sal/report.txt', 5));
  expectSafe(nestInIfBlocks(`Write-Output "$name = 'x'"`, 5));
});

test('keeps the original bound for parenthesized values', () => {
  const wrap = value => `${'('.repeat(6)}${value}${')'.repeat(6)}`;
  for (const command of [
    `${wrap("'Remove-Item -Recurse C:/tmp/demo'")} | pwsh -Command -`,
    `${wrap("'Remove-' + 'Item -Recurse C:/tmp/demo'")} | pwsh -Command -`,
    `$cmd = 'Remove-Item'; ${wrap('"$cmd -Recurse C:/tmp/demo"')} | pwsh -Command -`,
    `& ${wrap("Write-Output -NoEnumerate 'Remove-Item'")} -Recurse C:/tmp/demo`,
    `Write-Output -InputObject ${wrap("Write-Output 'Remove-Item -Recurse C:/tmp/demo'")} | pwsh -Command -`,
  ]) {
    assert.ok(classify(command).includes(RULES.SCAN_DEPTH_EXCEEDED), command);
  }
});

test('keeps the re-parse bound for encoded commands wrapped in literal containers', () => {
  let command = 'Remove-Item -Recurse C:/tmp/demo';
  for (let depth = 0; depth < 5; depth += 1) {
    const payload = Buffer.from(command, 'utf16le').toString('base64');
    command = `pwsh -EncodedCommand ${payload}`;
  }

  expectRules(nestInIfBlocks(command, 10), [RULES.SCAN_DEPTH_EXCEEDED]);
});

test('keeps created script text on the re-parse budget', () => {
  let command = 'Remove-Item -Recurse C:/tmp/demo';
  for (let depth = 0; depth < 5; depth += 1) {
    command = `[scriptblock]::Create('${command.replace(/'/g, "''")}').Invoke()`;
  }
  expectRules(command, [RULES.SCAN_DEPTH_EXCEEDED]);
  expectRules(
    `$p = '[scriptblock]::Create($p).Invoke(); [scriptblock]::Create($p).Invoke()'; [scriptblock]::Create($p).Invoke()`,
    [RULES.SCAN_DEPTH_EXCEEDED]
  );
});

test('classifies destructive commands in executable PowerShell containers', () => {
  const commands = [
    '& { Remove-Item -Force C:/tmp/demo }',
    'if ($true) { Remove-Item -Force C:/tmp/demo }',
    'ForEach-Object { Remove-Item -Force C:/tmp/demo }',
    '@(Remove-Item -Force C:/tmp/demo)',
    '(Remove-Item -Force C:/tmp/demo)',
    'pwsh -Command "& { Remove-Item -Force C:/tmp/demo }"',
    'pwsh -Command { Remove-Item -Force C:/tmp/demo }',
    'switch ($x) { default { Remove-Item -Force C:/tmp/demo } }',
    "switch ($x) { 'match' { Remove-Item -Force C:/tmp/demo } }",
    '& ({ Remove-Item -Force C:/tmp/demo })',
    '& $( { Remove-Item -Force C:/tmp/demo } )',
    'Invoke-Command -ScriptBlock ({ Remove-Item -Force C:/tmp/demo })',
    'ForEach-Object -Process ({ Remove-Item -Force C:/tmp/demo })',
    'function cleanup { Remove-Item -Force C:/tmp/demo }; cleanup',
  ];
  for (const command of commands) expectRules(command, [RULES.REMOVE_FORCE]);
});

test('preserves executable context through spacing and nested grouping', () => {
  const commands = [
    `&${' '.repeat(300)}{ Remove-Item -Force C:/tmp/demo }`,
    '& (({ Remove-Item -Force C:/tmp/demo }))',
    'pwsh -Command (({ Remove-Item -Force C:/tmp/demo }))',
    '{ Remove-Item -Force C:/tmp/demo }.Invoke()',
    '{ Remove-Item -Force C:/tmp/demo }.InvokeReturnAsIs()',
    '{ Remove-Item -Force C:/tmp/demo }.Inv`oke()',
    "{ Remove-Item -Force C:/tmp/demo }.'Invoke'()",
    '{ Remove-Item -Force C:/tmp/demo }.InvokeWithContext($null, $null, @())',
    '{ Remove-Item -Force C:/tmp/demo } `\n.Invoke()',
    '{ Remove-Item -Force C:/tmp/demo }.GetNewClosure().Invoke()',
    '{ Remove-Item -Force C:/tmp/demo }.GetNewClosure().GetNewClosure().Invoke()',
    "{ Remove-Item -Force C:/tmp/demo }.'GetNewClosure'().Invoke()",
  ];
  for (const command of commands) expectRules(command, [RULES.REMOVE_FORCE]);
});

test('classifies invoked functions and filters across executable containers', () => {
  const commands = [
    'function cleanup { Remove-Item -Force C:/tmp/demo }; if ($true) { cleanup }',
    'function cleanup { Remove-Item -Force C:/tmp/demo }; $(cleanup)',
    'filter cleanup { Remove-Item -Force C:/tmp/demo }; 1 | cleanup',
    '1 | foreach { Remove-Item -Force C:/tmp/demo }',
    '1 | where { Remove-Item -Force C:/tmp/demo; $true }',
    '1 | Microsoft.PowerShell.Core\\ForEach-Object { Remove-Item -Force C:/tmp/demo }',
  ];
  for (const command of commands) expectRules(command, [RULES.REMOVE_FORCE]);
});

test('distinguishes foreach statements from the pipeline alias', () => {
  for (const command of [
    "foreach ($r in 'aaaaaaaaaaaaa') { $r }",
    "foreach ($r in 'aaaaaaaaaaaaaa') { $r }",
    "foreach ($s in 'BTCUSDT','ETHUSDT','SOLUSDT') { $s }",
  ]) {
    expectSafe(command);
  }

  expectRules(
    "foreach ($r in 'aaaaaaaaaaaaaa') { Remove-Item -Force C:/tmp/demo }",
    [RULES.REMOVE_FORCE]
  );
  expectRules(
    "foreach ($r in 'aaaaaaaaaaaaaa') {}; Remove-Item -Force C:/tmp/demo",
    [RULES.REMOVE_FORCE]
  );
  expectRules('1 | foreach { Remove-Item -Force C:/tmp/demo }', [
    RULES.REMOVE_FORCE,
  ]);
  expectRules('1 | foreach ({ Remove-Item -Force C:/tmp/demo })', [
    RULES.REMOVE_FORCE,
  ]);
});

test('foreach headers and nested bodies retain destructive scanning', () => {
  for (const command of [
    'foreach ($x in $(Remove-Item -Force C:/tmp/demo)) { $x }',
    'foreach ($x in (Remove-Item -Force C:/tmp/demo)) { $x }',
    'FoReAcH  \n ($x in @("a")) { Remove-Item -Force C:/tmp/demo }',
    'Get-Date; foreach ($x in "a") { foreach ($y in "b") { Remove-Item -Force C:/tmp/demo } }',
  ]) expectRules(command, [RULES.REMOVE_FORCE]);
  for (const command of [
    'FoReAcH \n ($x in @("a", "b")) { $x }',
    'Get-Date; foreach ($x in "a") { $x }',
    'foreach ($x in @({ Remove-Item -Force C:/tmp/demo })) { $x }',
    'Write-Output "foreach ($x in Remove-Item -Force C:/tmp/demo)"',
  ]) expectSafe(command);
});

test('a foreach statement ends with its loop body', () => {
  for (const command of [
    'foreach ($x in 1..3) { $x }\nforeach ($y in 4..6) { $y }',
    'foreach ($x in 1..3) { $x }\nif ($any) { $x }',
    'foreach ($x in 1..3) { $x }\n$d = (Get-Date)',
    'foreach ($x in 1..3)\n{ $x }\n$d = (Get-Date)',
    'foreach ($x in 1..3) `\n{ $x }\n$d = (Get-Date)',
    'foreach ($x in 1..3) { foreach ($y in 4..6) { $y } }\n$d = (Get-Date)',
    'foreach (${x} in 1..3) { $x }\nwhile ($x -lt (Get-Limit)) { $x++ }',
    'foreach ($x in 1..3) { $x }\nGet-ChildItem | Select-Object -First (2)',
  ]) expectSafe(command);
});

test('what follows a foreach statement is still scanned', () => {
  for (const tail of [
    'Remove-Item -Force C:/tmp/demo',
    '$d = (Remove-Item -Force C:/tmp/demo)',
    '& { Remove-Item -Force C:/tmp/demo }',
    'if ($any) { Remove-Item -Force C:/tmp/demo }',
    'foreach ($y in 4..6) { Remove-Item -Force C:/tmp/demo }',
    '1..3 | ForEach-Object { Remove-Item -Force C:/tmp/demo }',
  ]) expectRules(`foreach ($x in 1..3) { $x }\n${tail}`, [RULES.REMOVE_FORCE]);
  for (const tail of ['& $y', '& ($y)', 'iex ($y)', '1..3 | ForEach-Object ($y)']) {
    expectRules(`foreach ($x in 1..3) { $x }\n${tail}`, [RULES.DYNAMIC_EXECUTION]);
  }
});

test('a command on the same line as a foreach body is its own statement', () => {
  const loop = 'foreach ($x in 1..3) { $x }';
  for (const tail of [
    'Remove-Item -Force C:/tmp/demo',
    'Remove-Item -Force ($p)',
    '& { Remove-Item -Force C:/tmp/demo }',
    'if ($any) { Remove-Item -Force C:/tmp/demo }',
  ]) expectRules(`${loop} ${tail}`, [RULES.REMOVE_FORCE]);
  for (const tail of ['iex ($y)', '& $y', 'pwsh -c $y ($z)']) {
    expectRules(`${loop} ${tail}`, [RULES.DYNAMIC_EXECUTION]);
  }
  for (const tail of ['$d = (Get-Date)', 'Get-ChildItem | Select-Object -First (2)']) {
    expectSafe(`${loop} ${tail}`);
  }
});

test('the foreach pipeline alias keeps every block it is given', () => {
  for (const command of [
    '1..3 | foreach { $a = 1 } { Remove-Item -Force C:/tmp/demo }',
    '1..3 |\n  foreach { $a = 1 } { Remove-Item -Force C:/tmp/demo }',
    '1..3 | foreach -Begin { $a = 1 } -Process { Remove-Item -Force C:/tmp/demo }',
  ]) expectRules(command, [RULES.REMOVE_FORCE]);
});

test('a foreach statement hides no block that a command after it takes', () => {
  const block = '{ Remove-Item -Force C:/tmp/demo }';
  for (const statement of [
    `icm ${block}`,
    `icm -ScriptBlock ${block}`,
    `icm -NoNewScope ${block}`,
    `icm (${block})`,
    `icm -ArgumentList 1 ${block}`,
    `icm -ArgumentList 1, 2 ${block}`,
    `icm -ArgumentList (1) ${block}`,
    `icm -ArgumentList 'a b' ${block}`,
    `icm -ArgumentList { 1 } ${block}`,
    `icm -ArgumentList 1, { 1 } ${block}`,
    `icm { 1 } ${block}`,
    `icm '-ArgumentList' ${block}`,
    `icm -- -ArgumentList ${block}`,
    `icm x\` -ArgumentList ${block}`,
    `$result = icm ${block}`,
    `Start-ThreadJob ${block}`,
    `Start-ThreadJob -Name demo ${block}`,
    `Start-ThreadJob -ArgumentList 1 ${block}`,
    `Start-ThreadJob -InitializationScript ${block} { 1 }`,
    `New-Module ${block}`,
    `New-Module demo ${block}`,
    `New-Module -ArgumentList 1 ${block}`,
    `nmo ${block}`,
    `1 | Sort-Object ${block}`,
    `1 | Sort-Object -Property Length, ${block}`,
    `1 | Sort-Object -InputObject ${block}`,
    `1 | sort -Descending ${block}`,
    `1 | Select-Object ${block}`,
    `1 | Group-Object ${block}`,
    `1 | Measure-Object -Property ${block}`,
  ]) {
    for (const separator of ['\n', ' ']) {
      const command = `foreach ($x in 1) { $x }${separator}${statement}`;
      assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
    }
  }
});

test('a foreach statement hides nothing that follows it', () => {
  const block = '{ Remove-Item -Force C:/tmp/demo }';
  for (const statement of [
    `$job = Start-Job ${block}`,
    `$job = Start-Job -Name demo ${block}`,
    `$jobs += Start-Job ${block}`,
    `return Start-Job ${block}`,
    `& Start-Job ${block}`,
    `$result += icm ${block}`,
    `$a, $b = icm ${block}`,
    `[string] $result = icm ${block}`,
    `$table['a b'] = icm ${block}`,
    `& 'icm' -ArgumentList 1 ${block}`,
    `icm -ArgumentList a\`|b ${block}`,
    `1, 2 | sort Length,\n  ${block}`,
    `1 | Select-Object Name,\n  ${block}`,
    `icm -ArgumentList 1,\n  2 ${block}`,
    `Invoke-Command -ArgumentList 1,\n  2 ${block}`,
    `icm -ArgumentList @{ a = 1 } ${block}`,
    `icm -ArgumentList a, -ar ${block}`,
    `New-Module -Function a, -args ${block}`,
    `New-Module -Name: -ar ${block}`,
    `icm 2> -ar ${block}`,
    `New-Module demo\`\n-ArgumentList ${block}`,
    `$block = ${block}\nStart-ThreadJob $block`,
    `$block = ${block}\n1 | sort $block`,
    `$block = ${block}\nNew-Module $block`,
    `$result = if (1) ${block}`,
    `$result = try ${block} catch { 1 }`,
    `$result = foreach ($y in 1) ${block}`,
    `$result = switch (1) { default ${block} }`,
    `:outer while (1) ${block}`,
    `Use-Block ${block}`,
    "pwsh -c ('Remove-Item -Force C:/tmp/demo')",
    `$block = ${block}\n1 | select @{ n = 'a'; e = $block }`,
    `$block = ${block}\n$splat = @{ ScriptBlock = $block }\nicm @splat`,
    `$block = ${block}\n(gv block).Value.Invoke()`,
    `\${a b} = ${block}\nicm \${a b}`,
    `$function:g = ${block}\ng`,
    `$result = ${block} | iex`,
    `function f ${block}\n$x, $y = f`,
    `function f ${block}\n[string] $x = f`,
    `function f.x ${block}\nf.x`,
    `Write-Output ${block} | Use-Block`,
    `echo ${block} \`\n | iex`,
    `echo ${block}\n| iex`,
    `echo ${block} '1;2' | iex`,
    `Write-Output ${block} -OutVariable s\n$s | iex`,
    `icm -ArgumentList ${block} { icm \${ar\`gs}[0] }`,
  ]) {
    const findings = classify(`foreach ($x in 1) { $x }\n${statement}`);
    assert.ok(findings.includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(statement)}`);
  }
  for (const statement of ['1 | Sort-Object $property', '1 | Select-Object $names', 'Measure-Object -Property $name']) {
    expectSafe(`foreach ($x in 1) { $x }\n${statement}`);
  }
  // The cases of an assigned switch are scanned only after a loop, and only one
  // level deep. So the finding there was after a loop stays.
  for (const separator of ['\n', ' ']) {
    for (const body of ['Remove-Item -Force C:/tmp/demo', 'iex $env:PAYLOAD']) {
      expectRules(`foreach ($x in 1) { $x }${separator}$result = switch (1) { 1 { ${body} } }`, [RULES.DYNAMIC_EXECUTION]);
    }
  }
});

test('a foreach statement does not hide a block given as an argument', () => {
  const block = '{ Remove-Item -Force C:/tmp/demo }';
  for (const statement of [
    `icm -ArgumentList ${block} { & $args[0] }`,
    `icm -ArgumentList ${block} { . $args[0] }`,
    `icm -ArgumentList ${block} { & @args }`,
    `icm -ArgumentList ${block} { param($b) $b.Invoke() }`,
    `icm -ArgumentList ${block} {\n  param($b)\n  icm $b\n}`,
    `icm -ArgumentList ${block} { (Get-Variable a*).Value | icm }`,
    `icm { $MyInvocation.UnboundArguments[0].Invoke() } -ArgumentList ${block}`,
    `icm $run -ArgumentList ${block}`,
    `icm $run \`\n  -ArgumentList ${block}`,
    `icm -ArgumentList ${block} $run`,
    `icm -ArgumentList ${block} { 1 } $run`,
    `icm (Get-Block) -ArgumentList ${block}`,
    `icm @options -ArgumentList ${block}`,
    `icm -FilePath run.ps1 -ArgumentList ${block}`,
    `icm server run.ps1 -ArgumentList ${block}`,
    `icm -ArgumentList ${block} -FilePath run.ps1`,
    `& './run.ps1' icm -ArgumentList ${block} { 1 }`,
    `icm -ArgumentList ${block} { f }`,
  ]) {
    const command = `foreach ($x in 1) { $x }\n${statement}`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
});

test('leaves the blocks that commands take as data inert', () => {
  const block = '{ Remove-Item -Force C:/tmp/demo }';
  for (const statement of [
    `icm -ArgumentList ${block} { Get-Date }`,
    `icm -ArgumentList:${block} { Get-Date }`,
    `icm -Args ${block} -ScriptBlock { Get-Date }`,
    `icm { Get-Date } -ArgumentList ${block}`,
    `icm { Get-Date } -ArgumentList 1, ${block}`,
    `icm { Get-Date } -ArgumentList { 1 }, ${block}`,
    `icm { Get-Date } \`\n  -ArgumentList ${block}`,
    `Start-ThreadJob -ArgumentList ${block} { Get-Date }`,
    `New-Module -ArgumentList ${block} { Get-Date }`,
  ]) expectSafe(statement);
  expectSafe(`Write-Output ${block}`);
  expectSafe(`$block = ${block}`);
  for (const statement of [
    '1 | Select-Object -First ($count)',
    '1 | Sort-Object ($property)',
    "1 | Select-Object Name, @{ n = 'Size'; e = { $_.Length } }",
    'Get-ChildItem -Path (Join-Path $root logs)',
    'Write-Host "at $(Get-Date)"',
    '$b = { Get-Date }\n& $b',
  ]) expectSafe(`foreach ($x in 1) { $x }\n${statement}`);
  for (const command of [
    '$b = { Remove-Item -Force C:/tmp/demo }; Start-ThreadJob -ArgumentList $b { Get-Date }',
    'Select-Object -InputObject { Remove-Item -Force C:/tmp/demo }',
    "$b = { Remove-Item -Force C:/tmp/demo }; New-Module -Name '$b' -ScriptBlock { Get-Date }",
    '$b = { Remove-Item -Force C:/tmp/demo }\nNew-Module -ArgumentList $b -ScriptBlock { Get-Date }',
    `icm -ArgumentList ${Array.from({ length: 300 }, () => '1').join(', ')}, { Remove-Item -Force C:/tmp/demo } { Get-Date }`,
  ]) expectSafe(command);
});

test('dynamic execution after a foreach statement stays reported', () => {
  const loop = 'foreach ($x in 1) { $x }';
  for (const tail of [
    'sajb { iex $env:PAYLOAD }',
    'Use-Block { iex $env:PAYLOAD }',
    '$v = (1, { iex $env:PAYLOAD })',
    'sajb { foreach ($a in 1) { $a }\n& ($y) }',
    '$d = (Get-Date)\nsajb { iex $env:PAYLOAD }',
    'icm { Get-Date } -ArgumentList ($value)',
  ]) {
    expectRules(`${loop}\n${tail}`, [RULES.DYNAMIC_EXECUTION]);
    expectRules(`${loop} ${tail}`, [RULES.DYNAMIC_EXECUTION]);
  }
  // A value that a branch may have replaced is not known, loop or no loop.
  const assigned = "$p = 'Remove-Item -Force C:/tmp/demo'\n$r = switch (1) { 2 { $p = 'Write-Output ok' } }";
  for (const rest of ['iex $p', `${loop}\niex $p`, `${loop}\n$d = (Get-Date)\niex $p`, `${loop} iex $p`]) {
    expectRules(`${assigned}\n${rest}`, [RULES.DYNAMIC_EXECUTION]);
  }
});

test('a block that only the loop ran leaves nothing behind for the rest of the command', () => {
  const loop = 'foreach ($x in 1) { 1 }';
  for (const rest of [
    "function f { $p = 'x' }\n$d = (Get-Date)\niex $p",
    "function f { $p = 'x' }\n$d = (Get-Date)\n& $p",
    "function f { $p = 'x' }\n$d = (Get-Date)\npwsh -c $p",
    "function f { $b = { 1 } }\n$d = (Get-Date)\n$b.Invoke()",
    "$b = { $p = 'x' }\n$d = (Get-Date)\niex $p",
    "function f { $p = 'x' }\niex $p",
    "Use-Block { $p = 'x' }\niex $p",
  ]) {
    const command = `${loop}\n${rest}`;
    assert.ok(classify(command).includes(RULES.DYNAMIC_EXECUTION), `nothing dynamic reported for ${JSON.stringify(command)}`);
  }
  for (const before of ['$p = $env:P', "$p = 'Remove-Item -Force C:/tmp/demo'"]) {
    for (const rest of ["$h = @({ $p = 'x' })\niex $p", "$r = ({ $p = 'x' })\niex $p"]) {
      const command = `${before}\n${loop}\n${rest}`;
      assert.ok(classify(command).length > 0, `nothing reported for ${JSON.stringify(command)}`);
    }
  }
  // An assignment on the line of the loop body replaces the block as any other.
  for (const call of ['& $b', '$b.Invoke()']) {
    expectRules(`$b = { 1 }\n${loop} $b = $env:P\n$d = (Get-Date)\n${call}`, [RULES.DYNAMIC_EXECUTION]);
    expectRules(`$b = { 1 }\n${loop} $b = $env:P\n${call}`, [RULES.DYNAMIC_EXECUTION]);
    expectSafe(`$b = { 1 }\n${loop} $c = $env:P\n$d = (Get-Date)\n${call}`);
  }
  expectRules(`${loop} $p = 'Remove-Item -Force C:/tmp/demo'\niex $p`, [RULES.REMOVE_FORCE]);
  expectRules(`$p = 'Get-Date'\n${loop} $p = 'Remove-Item -Force C:/tmp/demo'\niex $p`, [RULES.DYNAMIC_EXECUTION]);
  expectRules(`${loop} $p = $env:P\niex $p`, [RULES.DYNAMIC_EXECUTION]);
  // Backticks before the loop shorten the text that assignments are read from.
  for (const before of ['Write-Output q`q`q`q`q', 'Write-Output `a`b', "Write-Output 'q`q' `q"]) {
    for (const call of ['& $b', '$b.Invoke()']) {
      expectRules(`${before}\n$b = { Get-Date }\n${loop} 1\n$b = $env:P\n${call}`, [RULES.DYNAMIC_EXECUTION]);
      expectRules(`${before}\n$b = { Get-Date }\n${loop} $b = $env:P\n${call}`, [RULES.DYNAMIC_EXECUTION]);
    }
  }
  // More backticks than there are characters between a block and what replaces it.
  const remove = 'Remove-Item -Force C:/tmp/demo';
  const many = `Write-Output ${'`a'.repeat(16)}`;
  for (const call of ['& $b', '$b.Invoke()']) {
    expectRules(`${many}\n${loop}\n$b = { Get-Date }\n$b = $env:P\n${call}`, [RULES.DYNAMIC_EXECUTION]);
    expectRules(`${many}\n${loop} $b = { Get-Date }\n$b = $env:P\n${call}`, [RULES.DYNAMIC_EXECUTION]);
    expectRules(`${many}\n$b = { Get-Date }\n${loop}\n$b = $env:P\n${call}`, [RULES.DYNAMIC_EXECUTION]);
  }
  for (const call of ['& $b', '$b.Invoke()']) {
    const replaced = `$b = { ${remove} }\n${loop}\n$b = { Get-Date }\n${many}\n${call}`;
    assert.deepStrictEqual(classify(replaced), [], `reported a block that was replaced in ${JSON.stringify(replaced)}`);
    expectRules(`$b = { Get-Date }\n${loop}\n$b = { ${remove} }\n${many}\n${call}`, [RULES.REMOVE_FORCE]);
  }
  // A call through a member, an index or a closure is ordered by its offset too.
  // With more backticks than the block is long it still comes after the block.
  const more = `Write-Output ${'`a'.repeat(80)}`;
  for (const [define, call] of [
    [`$h = @{}; $h.a = { ${remove} }`, '$h.a.Invoke()'],
    [`$h = @{}; $h[0] = { ${remove} }`, '$h[0].Invoke()'],
    [`$b = { ${remove} }`, '$b.GetNewClosure().Invoke()'],
  ]) {
    for (const command of [`${more}; ${loop}; ${define}; ${call}`, `${more}; ${define}; ${loop}; ${call}`]) {
      assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the block that ${call} runs in ${JSON.stringify(command)}`);
    }
  }
});

test('a foreach statement may use any loop variable name', () => {
  for (const name of ['$x', '${x}', '${file-name}', '${file name}', '${a`}b}', '$script:x', '${script:file-name}', '$\u00e9t\u00e9']) {
    const loop = `foreach (${name} in 1) { $null }`;
    expectSafe(`${loop}\n$d = (Get-Date)`);
    expectSafe(`${loop} $d = (Get-Date)`);
    expectRules(`${loop} Remove-Item -Force C:/tmp/demo`, [RULES.REMOVE_FORCE]);
    expectRules(`${loop} Remove-Item -Force ($path)`, [RULES.REMOVE_FORCE]);
  }
  expectSafe('foreach (${file-name}in 1) { $null }\n$d = (Get-Date)');
});

test('short dynamic groups preserve following command boundaries', () => {
  for (const command of [
    'iex ($a)\nRemove-Item -Force C:/tmp/demo',
    'iex ($a) | Remove-Item -Force C:/tmp/demo',
    '& ($a); iex ($b); Remove-Item -Force C:/tmp/demo',
  ]) expectRules(command, [RULES.DYNAMIC_EXECUTION, RULES.REMOVE_FORCE]);
});

test('resolved scalar output longer than its group preserves following commands', () => {
  expectRules("$name='Remove-Item'; & $($name) -Force C:/tmp/demo; Clear-Content C:/tmp/demo", [
    RULES.REMOVE_FORCE, RULES.CLEAR_CONTENT,
  ]);
});

test('classifies invoked static script-block variables but leaves assignments inert', () => {
  expectSafe('$cleanup = { Remove-Item -Force C:/tmp/demo }');
  expectRules('$cleanup = { Remove-Item -Force C:/tmp/demo }; & $cleanup', [
    RULES.REMOVE_FORCE,
  ]);
  expectRules('$cleanup = { Remove-Item -Force C:/tmp/demo }; $cleanup.Invoke()', [
    RULES.REMOVE_FORCE,
  ]);
  expectRules('${cleanup} = { Remove-Item -Force C:/tmp/demo }; & ${cleanup}', [
    RULES.REMOVE_FORCE,
  ]);
  for (const command of [
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; Invoke-Command -ScriptBlock $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; 1 | ForEach-Object -Process $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; Start-Job -ScriptBlock $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; Measure-Command -Expression $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; Register-EngineEvent x -Action $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; Invoke-Command $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; 1 | ForEach-Object $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; Start-Job $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; Measure-Command $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; $cleanup.GetNewClosure().Invoke()',
    '${cleanup} = { Remove-Item -Force C:/tmp/demo }; ${cleanup}.GetNewClosure().Invoke()',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; icm -ScriptBlock $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; sajb -ScriptBlock $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; Trace-Command demo -Expression $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; Invoke-Command -NoNewScope $cleanup',
    '$cleanup = { Remove-Item -Force C:/tmp/demo }; 1 | ForEach-Object -Begin {} $cleanup',
  ]) {
    expectRules(command, [RULES.REMOVE_FORCE]);
  }
});

test('classifies static command results reached through the call operator', () => {
  expectRules("& ('Remove-Item') -Force C:/tmp/demo", [RULES.REMOVE_FORCE]);
  expectRules("& $('Remove-Item') -Force C:/tmp/demo", [RULES.REMOVE_FORCE]);
  expectRules("& (('Remove-Item')) -Force C:/tmp/demo", [RULES.REMOVE_FORCE]);
  expectRules("& $(( 'Remove-Item')) -Force C:/tmp/demo", [RULES.REMOVE_FORCE]);
});

test('classifies assignments, hashtables, and multiline executable blocks', () => {
  const commands = [
    '$x = Remove-Item -Force C:/tmp/demo',
    '$h = @{ x = $(Remove-Item -Force C:/tmp/demo) }',
    'if ($true)\n{ Remove-Item -Force C:/tmp/demo }',
    'switch ($x)\n{ default { Remove-Item -Force C:/tmp/demo } }',
    'function cleanup\n{ Remove-Item -Force C:/tmp/demo }; cleanup',
    'if ($true) `\n{ Remove-Item -Force C:/tmp/demo }',
  ];
  for (const command of commands) expectRules(command, [RULES.REMOVE_FORCE]);
  expectRules('$null = Clear-Disk -Number 2 -RemoveData -Confirm:$false', [
    RULES.CLEAR_DISK,
  ]);
});

test('classifies compact, scoped, indexed, property, and return execution', () => {
  const commands = [
    '$result=Remove-Item -Force C:/tmp/demo',
    '[object]$result=Remove-Item -Force C:/tmp/demo',
    '$script:x = Remove-Item -Force C:/tmp/demo',
    '${x} = Remove-Item -Force C:/tmp/demo',
    '$x[0] = Remove-Item -Force C:/tmp/demo',
    '$x.Value = Remove-Item -Force C:/tmp/demo',
    '$x,$y = Remove-Item -Force C:/tmp/demo',
    'return Remove-Item -Force C:/tmp/demo',
    '$script:cleanup = { Remove-Item -Force C:/tmp/demo }; & $script:cleanup',
  ];
  for (const command of commands) expectRules(command, [RULES.REMOVE_FORCE]);
});

test('classifies named function blocks and sibling consumer blocks', () => {
  const commands = [
    'function cleanup { begin { Remove-Item -Force C:/tmp/demo } }; cleanup',
    'function cleanup { process { Remove-Item -Force C:/tmp/demo } }; 1 | cleanup',
    'workflow cleanup { Remove-Item -Force C:/tmp/demo }; cleanup',
    '1 | ForEach-Object { Write-Output safe } { Remove-Item -Force C:/tmp/demo }',
    'Trace-Command demo -Expression { Remove-Item -Force C:/tmp/demo }',
    'Register-EngineEvent demo -Action { Remove-Item -Force C:/tmp/demo }',
    'Register-EngineEvent demo -Action:{ Remove-Item -Force C:/tmp/demo }',
    'class Cleanup { static [void] Run() { Remove-Item -Force C:/tmp/demo } }; [Cleanup]::Run()',
    'class Cleanup { Cleanup() { Remove-Item -Force C:/tmp/demo } }; [Cleanup]::new()',
    'class Cleanup { Cleanup() { Remove-Item -Force C:/tmp/demo } }; New-Object -TypeName Cleanup',
    'class Cleanup { Cleanup() { Remove-Item -Force C:/tmp/demo } }; New-Object Cleanup',
    'class Cleanup { Cleanup() { Remove-Item -Force C:/tmp/demo } }; New-Object ([Cleanup])',
    "class Cleanup { Cleanup() { Remove-Item -Force C:/tmp/demo } }; New-Object ('Cleanup')",
    'class Cleanup { Cleanup() { Remove-Item -Force C:/tmp/demo } }; [Activator]::CreateInstance([Cleanup])',
    "$type = 'Cleanup'; class Cleanup { Cleanup() { Remove-Item -Force C:/tmp/demo } }; New-Object $type",
  ];
  for (const command of commands) expectRules(command, [RULES.REMOVE_FORCE]);
});

test('classifies static execution primitives', () => {
  expectRules("iex 'Remove-Item -Force C:/tmp/demo'", [RULES.REMOVE_FORCE]);
  expectRules("Invoke-Expression 'Remove-Item -Force C:/tmp/demo'", [
    RULES.REMOVE_FORCE,
  ]);
  expectRules("& ([scriptblock]::Create('Remove-Item -Force C:/tmp/demo'))", [
    RULES.REMOVE_FORCE,
  ]);
  expectRules("Invoke-Expression @'\nRemove-Item -Force C:/tmp/demo\n'@", [
    RULES.REMOVE_FORCE,
  ]);
  expectRules("[scriptblock]::Create(@'\nRemove-Item -Force C:/tmp/demo\n'@).Invoke()", [
    RULES.REMOVE_FORCE,
  ]);
  expectRules("& (@'\nRemove-Item\n'@) -Force C:/tmp/demo", [RULES.REMOVE_FORCE]);
  for (const command of [
    "$cmd = 'Remove-Item -Force C:/tmp/demo'; Invoke-Expression $cmd",
    "$cmd='Remove-Item -Force C:/tmp/demo'; iex $cmd",
    "$cmd = 'Remove-Item -Force C:/tmp/demo'; & ([scriptblock]::Create($cmd))",
    "$name = 'Remove-Item'; & $name -Force C:/tmp/demo",
    "$args = '-Command \"Remove-Item -Force C:/tmp/demo\"'; Start-Process pwsh -ArgumentList $args",
    "$payload = 'Remove-Item -Force C:/tmp/demo'; pwsh -Command $payload",
    "$payload = 'Remove-Item -Force C:/tmp/demo'; pwsh -Command \"$payload\"",
    "$payload = 'Remove-Item -Force C:/tmp/demo'; pwsh -Command \"Write-Output ready; $payload\"",
    "$payload = 'Remove-Item -Force C:/tmp/demo'; pwsh -Command \"Write-Output ready; $($payload)\"",
    "$payload = 'Remove-Item -Force C:/tmp/demo'; pwsh -Command:$payload",
    "$payload = 'Remove-Item'; pwsh -Command $payload -Force C:/tmp/demo",
    "$payload = \"Remove-Item `\n-Force C:/tmp/demo\"; pwsh -Command $payload",
  ]) {
    expectRules(command, [RULES.REMOVE_FORCE]);
  }
  expectRules('Invoke-Expression $runtimeValue', [RULES.DYNAMIC_EXECUTION]);
  expectRules('pwsh -Command $runtimeValue', [RULES.DYNAMIC_EXECUTION]);
  expectRules('pwsh -Command "Write-Output ready; $runtimeValue"', [
    RULES.DYNAMIC_EXECUTION,
  ]);
  expectRules('pwsh -Command "Write-Output ready; $($runtimeValue)"', [
    RULES.DYNAMIC_EXECUTION,
  ]);
  expectRules('pwsh -Command $runtimeValue -Force C:/tmp/demo', [
    RULES.DYNAMIC_EXECUTION,
  ]);
  expectSafe("$payload = 'Remove-Item -Force C:/tmp/demo'; pwsh -Command '$payload'");
  expectSafe("$payload = 'Remove-Item -Force C:/tmp/demo'; pwsh -Command \"Write-Output `$payload\"");
  expectSafe("$payload = 'Remove-Item -Force C:/tmp/demo'; pwsh -Command:`$payload");
  expectSafe("$payload = 'Remove-Item -Force C:/tmp/demo'; pwsh -Command:'$payload'");
  expectRules('Start-Process pwsh -ArgumentList $runtimeArgs', [RULES.DYNAMIC_EXECUTION]);
  expectRules("$cmd='Remove-'; $cmd+='Item'; & $cmd -Force C:/tmp/demo", [
    RULES.DYNAMIC_EXECUTION,
  ]);
  expectRules(
    '$verb=\'Remove\'; $cmd="${verb}-Item"; & $cmd -Force C:/tmp/demo',
    [RULES.DYNAMIC_EXECUTION]
  );
  expectRules('& (Get-Command Remove-Item) -Force C:/tmp/demo', [
    RULES.DYNAMIC_EXECUTION,
  ]);
  for (const command of [
    'iex ($a); Remove-Item -Force C:/tmp/demo',
    'Invoke-Expression ($a); Remove-Item -Force C:/tmp/demo',
    '& ($a); Remove-Item -Force C:/tmp/demo',
  ]) {
    expectRules(command, [RULES.DYNAMIC_EXECUTION, RULES.REMOVE_FORCE]);
  }
  expectRules("iex ('Remove-'+'Item -Force C:/tmp/demo')", [
    RULES.DYNAMIC_EXECUTION,
  ]);
  expectRules("iex ('{0}-Item -Force C:/tmp/demo' -f 'Remove')", [
    RULES.DYNAMIC_EXECUTION,
  ]);
  expectRules(
    '$cleanup={ Remove-Item -Force C:/tmp/demo }; Invoke-Command -ScriptBlock (Get-Variable cleanup -ValueOnly)',
    [RULES.DYNAMIC_EXECUTION]
  );
  expectRules('Set-Alias zap Remove-Item; zap -Force C:/tmp/demo', [
    RULES.REMOVE_FORCE,
  ]);
  expectRules('New-Alias -Name zap -Value Remove-Item; zap -Force C:/tmp/demo', [
    RULES.REMOVE_FORCE,
  ]);
  expectRules(
    "$ExecutionContext.InvokeCommand.InvokeScript('Remove-Item -Force C:/tmp/demo')",
    [RULES.REMOVE_FORCE]
  );
  expectRules(
    "${ExecutionContext}.InvokeCommand.InvokeScript('Remove-Item -Force C:/tmp/demo')",
    [RULES.REMOVE_FORCE]
  );
  expectRules(
    "$ExecutionContext.InvokeCommand.InvokeScript(\"Write-Output safe; `\nRemove-Item -Force C:/tmp/demo\")",
    [RULES.REMOVE_FORCE]
  );
  expectRules(
    "$ExecutionContext.InvokeCommand.InvokeScript(\"Write-Output safe; `\rRemove-Item -Force C:/tmp/demo\")",
    [RULES.REMOVE_FORCE]
  );
});

test('scans malformed InvokeScript string arguments in bounded time', () => {
  const command = `$ExecutionContext.InvokeCommand.InvokeScript("${'`!'.repeat(10000)}`;
  const assignment = '$payload = "' + '`!'.repeat(10000);
  const startedAt = Date.now();
  expectRules(command, [RULES.DYNAMIC_EXECUTION]);
  expectSafe(assignment);
  assert.ok(Date.now() - startedAt < 4000, 'malformed string scan should remain below hook timeout');
});

test('classifies command names composed from static subexpression output', () => {
  expectRules('Remove-$(Write-Output Item) -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('Clear-$(echo Disk) -Number 2', [RULES.CLEAR_DISK]);
  expectRules('Format-$(echo Volume) -DriveLetter D', [RULES.FORMAT_VOLUME]);
  expectRules('r$(echo m) -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
});

test('classifies executable containers inside EncodedCommand payloads', () => {
  const payload = Buffer.from(
    '& { Remove-Item -Force C:/tmp/demo }',
    'utf16le'
  ).toString('base64');
  expectRules(`pwsh -EncodedCommand ${payload}`, [RULES.REMOVE_FORCE]);
});

console.log('\nPowerShell subexpressions:');

test('classifies destructive commands in unquoted subexpressions', () => {
  expectRules('Write-Output $(Remove-Item -Force C:/tmp/demo)', [
    RULES.REMOVE_FORCE,
  ]);
});

test('classifies destructive commands in double-quoted subexpressions', () => {
  expectRules('Write-Output "$(Remove-Item -Recurse C:/tmp/demo)"', [
    RULES.REMOVE_RECURSE,
  ]);
});

test('classifies recursively nested subexpressions', () => {
  expectRules(
    'Write-Output "$(Write-Output $(Remove-Item -Force C:/tmp/demo))"',
    [RULES.REMOVE_FORCE]
  );
});

test('classifies sibling subexpressions without duplicating rule IDs', () => {
  expectRules(
    'Write-Output $(Remove-Item -Force C:/one) $(Remove-Item -Force C:/two)',
    [RULES.REMOVE_FORCE]
  );
});

test('keeps quoted delimiters inside subexpressions from splitting commands', () => {
  expectRules(
    'Write-Output $(Write-Output "safe;|&"; Remove-Item -Force "C:/tmp/a;b/*")',
    [RULES.REMOVE_FORCE, RULES.REMOVE_WILDCARD]
  );
});

test('keeps a quoted closing parenthesis inside a subexpression body', () => {
  expectRules(
    'Write-Output $(Write-Output ")"; Remove-Item -Force C:/tmp/demo)',
    [RULES.REMOVE_FORCE]
  );
});

test('keeps double-quoted apostrophes from suppressing executable subexpressions', () => {
  expectRules(
    'Write-Output "it\'s $(Remove-Item -Force C:/tmp/demo)"',
    [RULES.REMOVE_FORCE]
  );
});

test('treats subexpression text inside single quotes as literal', () => {
  expectSafe("Write-Output '$(Remove-Item -Force C:/tmp/demo)'");
});

test('treats a backtick-escaped subexpression inside double quotes as literal', () => {
  expectSafe('Write-Output "`$(Remove-Item -Force C:/tmp/demo)"');
});

test('respects literal and expandable PowerShell here-strings', () => {
  expectSafe("@'\nliteral's Remove-Item -Force C:/tmp/demo\n'@");
  expectSafe('Write-Output "@\'\nRemove-Item -Force C:/tmp/demo\n\'@"');
  expectRules('@"\n$(Remove-Item -Force C:/tmp/demo)\n"@', [
    RULES.REMOVE_FORCE,
  ]);
  expectRules('@"\n" # $(Remove-Item -Force C:/tmp/demo)\n"@', [
    RULES.REMOVE_FORCE,
  ]);
  expectSafe('@"\n" # literal Remove-Item -Force C:/tmp/demo\n"@');
});

test('normalizes PowerShell smart quotes before lexical analysis', () => {
  expectRules('& ‘Remove-Item’ -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('& ‚Remove-Item‚ -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('& ‛Remove-Item‛ -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('& „Remove-Item„ -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectSafe('Write-Output ‘$(Remove-Item -Force C:/tmp/demo)’');
  expectSafe('Write-Output ‚$(Remove-Item -Force C:/tmp/demo)‚');
});

test('does not treat a backslash as an escape for an executable subexpression', () => {
  expectRules('Write-Output \\$(Remove-Item -Force C:/tmp/demo)', [
    RULES.REMOVE_FORCE,
  ]);
});

test('handles backtick line continuations before destructive parameters', () => {
  expectRules('Remove-Item `\n-Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('Remove-Item `\r\n-Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
});

test('ignores comment syntax without letting it poison following parser state', () => {
  expectRules('# (\nRemove-Item -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('<# ( #>\nRemove-Item -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('<# ignored <# #> Remove-Item -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectSafe('Write-Output safe # ; Remove-Item -Force C:/tmp/demo');
  expectSafe('Write-Output safe# | Remove-Item -Force C:/tmp/demo');
  expectSafe("# [IO.File]::Delete('C:/tmp/demo')");
  expectRules('# @"\nRemove-Item -Force C:/tmp/demo\n"@', [RULES.REMOVE_FORCE]);
  expectRules('${a#b}=1; Remove-Item -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
  expectRules('${a<#b}=1; Remove-Item -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
});

test('scans large comments and unmatched openers in bounded time', () => {
  const started = Date.now();
  expectRules(`<# ${'$('.repeat(40000)} #>\nRemove-Item -Force C:/tmp/demo`, [
    RULES.REMOVE_FORCE,
  ]);
  expectSafe('$('.repeat(40000));
  expectSafe('()'.repeat(10000));
  assert.ok(Date.now() - started < 2000, 'large malformed input should remain bounded');
});

test('resolves long invoked-function chains within the hook time budget', () => {
  const definitions = [];
  for (let index = 0; index < 20001; index += 1) {
    const body = index === 20000
      ? 'Remove-Item -Force C:/tmp/demo'
      : `f${index + 1}`;
    definitions.push(`function f${index} { ${body} }`);
  }
  const started = Date.now();
  expectRules(`${definitions.join('; ')}; f0`, [RULES.REMOVE_FORCE]);
  assert.ok(Date.now() - started < 4000, 'function resolution should remain below hook timeout');
});

test('scans many sibling executable containers within the hook time budget', () => {
  const command = Array.from(
    { length: 40000 },
    (_, index) => index === 39999
      ? '$(Remove-Item -Force C:/tmp/demo)'
      : '$(Write-Output safe)'
  ).join(' ');
  const started = Date.now();
  expectRules(command, [RULES.REMOVE_FORCE]);
  assert.ok(Date.now() - started < 4000, 'sibling containers should remain bounded');
});

console.log('\nBenign controls:');

test('allows plain non-recursive, non-forced, non-wildcard Remove-Item', () => {
  expectSafe('Remove-Item C:/tmp/notes.txt');
});

test('allows benign PowerShell and non-recursive cmd commands', () => {
  expectSafe('Get-ChildItem C:/tmp');
  expectSafe('Get-Date');
  expectSafe('cmd /c del C:/tmp/notes.txt');
  expectSafe('cmd /c echo rd /s /q C:/tmp/demo');
  expectSafe('cmd /c "echo safe ^& rd /s /q C:/tmp/demo"');
  expectSafe("function cleanup { Remove-Item -Force C:/tmp/demo }; 'cleanup'");
  expectSafe('Write-Output safe`nRemove-Item -Force C:/tmp/demo');
});

test('allows explicitly false destructive switches and inert script blocks', () => {
  expectSafe('Remove-Item -Force:$false C:/tmp/demo');
  expectSafe('Remove-Item -Force:$null C:/tmp/demo');
  expectSafe('Remove-Item -Recurse:$false C:/tmp/demo');
  expectSafe("Remove-Item '-Force'");
  expectSafe("Remove-Item -LiteralPath 'C:/tmp/file*.txt'");
  expectSafe('{ Remove-Item -Force C:/tmp/demo }');
  expectSafe('function cleanup { Remove-Item -Force C:/tmp/demo }');
});

test('treats backticks literally inside single-quoted strings', () => {
  expectRules("Write-Output 'safe`'; Remove-Item -Force C:/tmp/demo", [
    RULES.REMOVE_FORCE,
  ]);
});

test('handles empty and non-string commands', () => {
  expectSafe('');
  expectSafe(null);
  expectSafe(undefined);
});

test('handles a trailing backtick without throwing or inventing a finding', () => {
  assert.doesNotThrow(() => classify('Write-Output safe`'));
  expectSafe('Write-Output safe`');
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) {
  process.exit(1);
}
