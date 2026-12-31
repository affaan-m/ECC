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

function classify(command, options) {
  const findings = classifyPowerShellDestructiveCommand(command, options);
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

test('a block handed to Sort-Object or Select-Object does not hide a stored deletion', () => {
  for (const alias of ['sort', 'select']) {
    const command = `$b = { Remove-Item -Force C:/tmp/demo }\n$f = { $b = { 1 } }\n1 | ${alias} $f\n& $b`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
});

test('a call in a body finds the values of the scopes that invoke the body', () => {
  const outer = '$b = { Get-Date }\n';
  const callee = 'function g { & $b }\n';
  for (const rest of [
    'function f { $b = $env:P; g }\nfunction g { & $b }\nf',
    `${callee}function f { $b = $env:P; g }\nf`,
    `${callee}function f { $b = $env:P; h }\nfunction h { g }\nf`,
    `${callee}& { $b = $env:P; g }`,
    `${callee}& { $b = $env:P; & { g } }`,
    '$g = { & $b }\n& { $b = $env:P; & $g }',
  ]) {
    for (const loop of ['', 'foreach ($x in 1) { $x }\n']) {
      expectRules(`${loop}${outer}${rest}`, [RULES.DYNAMIC_EXECUTION]);
    }
  }
  for (const caller of ['function f { $b = { Remove-Item -Force C:/tmp/demo }; g }\nf', '& { $b = { Remove-Item -Force C:/tmp/demo }; g }']) {
    expectRules(`${outer}${callee}${caller}`, [RULES.REMOVE_FORCE]);
  }
  for (const rest of [
    `${callee}g`,
    `${callee}function f { $b = { Get-Item x }; g }\nf`,
    `${callee}function f { $c = $env:P; g }\nf`,
    `${callee}& { g; $b = $env:P }`,
    `${callee}function f { $b = $env:P }\nf; g`,
    'function g { $b = { Get-Date }; & $b }\nfunction f { $b = $env:P; g }\nf',
  ]) expectSafe(`${outer}${rest}`);
});

test('a call in a body finds what each scope that invokes the body holds at that time', () => {
  const callee = 'function g { & $b }\n';
  const benign = '{ Get-Date }';
  const destructive = '{ Remove-Item -Force C:/tmp/demo }';
  // A finding holds with a loop in front too, where the reading from before
  // the loop ended can add `dynamic-execution`.
  const expectFound = (command, rule) => {
    expectRules(command, [rule]);
    const afterLoop = `foreach ($x in 1) { $x }\n${command}`;
    assert.ok(classify(afterLoop).includes(rule), `missed ${rule} in ${JSON.stringify(afterLoop)}`);
  };

  // A caller that is certain to bind the variable decides the call, whatever
  // it replaced and whatever the scopes around it hold.
  for (const outer of ['', '$b = $env:P\n', `$b = ${destructive}\n`, `$b = ${benign}\n`]) {
    const start = `${outer}${callee}`;
    expectSafe(`${start}function f { $b = ${benign}; g }\nf`);
    expectSafe(`${start}function f { $b = $env:P; $b = ${benign}; g }\nf`);
    expectSafe(`${start}function f { g }\nfunction h { $b = ${destructive}; $b = ${benign}; f }\nh`);
    expectFound(`${start}function f { $b = $env:P; $b = ${destructive}; g }\nf`, RULES.REMOVE_FORCE);
    expectFound(`${start}function f { $b = ${benign}; $b = $env:P; g }\nf`, RULES.DYNAMIC_EXECUTION);
  }

  // A caller that may leave the variable alone passes the question on, and
  // every caller is read.
  for (const callers of [
    'function f { $b = $env:P; if ($x) { $b = { Get-Date } }; g }\nf',
    'function f { if ($x) { $b = { Get-Date } }; g }\nf',
    'function f { g }\nfunction h { $b = { Get-Date }; g }\nf; h',
    'function f { $b = { Get-Date }; g }\nf; g',
  ]) expectFound(`${callee}${callers}`, RULES.DYNAMIC_EXECUTION);
  expectSafe(`$b = ${benign}\n${callee}function f { if ($x) { $b = { Get-Item x } }; g }\nf`);
  expectFound(`$b = ${destructive}\n${callee}function f { if ($x) { $b = ${benign} }; g }\nf`, RULES.REMOVE_FORCE);
  expectFound(`$b = ${benign}\n${callee}function f { g }\nfunction h { $b = $env:P; g }\nf; h`, RULES.DYNAMIC_EXECUTION);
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

// What a call runs is the value the variable holds when the call happens. The
// classifier only reads these strings; nothing here is executed.
const DEMO_DELETE = 'Remove-Item -Force C:/tmp/demo';
const DEMO_BLOCK = `$b = { ${DEMO_DELETE} }`;
const AFTER = Object.freeze(['', 'foreach ($x in 1) { $x }']);
const lines = (...parts) => parts.filter(Boolean).join('\n');
const oneLine = (...parts) => parts.filter(Boolean).join('; ');

test('a later script block does not authorize an earlier call', () => {
  for (const call of [
    '& $b -Force C:/tmp/demo',
    '$v = & $b',
    'ForEach-Object $b',
    'Invoke-Command -ScriptBlock $b',
    'icm $b',
    '$b.Invoke()',
    '$b.GetNewClosure().Invoke()',
    "iex '& $b'",
    'if ($true) { & $b }',
    '$(& $b)',
  ]) {
    for (const loop of AFTER) {
      for (const join of [lines, oneLine]) {
        for (const before of ['$b = $env:P', '']) {
          expectRules(join(before, call, loop, '$b = { Get-Date }'), [RULES.DYNAMIC_EXECUTION]);
        }
      }
    }
  }
  expectRules(lines('$h = @{}', '$h.a = $env:P', '& $h.a', '$h.a = { Get-Date }'), [RULES.DYNAMIC_EXECUTION]);
});

test('a call inside a function or a stored block is read where it is invoked', () => {
  for (const [define, run] of [['function f { & $b }', 'f'], ['$c = { & $b }', '& $c']]) {
    for (const loop of AFTER) {
      expectRules(lines('$b = $env:P', define, run, loop, '$b = { Get-Date }'), [RULES.DYNAMIC_EXECUTION]);
      expectRules(lines(define, run, loop, '$b = { Get-Date }'), [RULES.DYNAMIC_EXECUTION]);
      expectSafe(lines(define, '$b = { Get-Date }', loop, run));
      expectSafe(lines('$b = { Get-Date }', define, loop, run));
    }
    expectRules(
      lines('$b = { Get-Date }', define, run, '$b = $env:P', run, '$b = { Get-Date }'),
      [RULES.DYNAMIC_EXECUTION]
    );
  }
  expectRules(
    lines('$b = $env:P', 'function f { & $b }', 'function g { f }', 'g', '$b = { Get-Date }'),
    [RULES.DYNAMIC_EXECUTION]
  );
});

test('a block stays reported where it was invoked, whatever replaces it later', () => {
  for (const call of ['& $b', '. $b', '$b.Invoke()', 'icm $b', 'Invoke-Command -ScriptBlock $b']) {
    for (const loop of AFTER) {
      expectRules(lines(DEMO_BLOCK, call, loop, '$b = { Get-Date }'), [RULES.REMOVE_FORCE]);
    }
  }
});

test('a call that follows its script block stays quiet', () => {
  for (const call of ['& $b', '. $b', '$b.Invoke()', 'icm $b', 'Invoke-Command -ScriptBlock $b', "iex '& $b'"]) {
    for (const loop of AFTER) {
      for (const join of [lines, oneLine]) {
        expectSafe(join('$b = { Get-Date }', loop, call));
        expectSafe(join('$b = { Get-Date }', call, loop, '$b = { Get-Date }'));
      }
    }
  }
  expectSafe(lines('$b = { Get-Date }', 'if ($true) { & $b }'));
  expectSafe(lines('if ($true) { $b = { Get-Date }; & $b }'));
  expectSafe(lines('if ($x) { $b = { Get-Date } }', '& $b'));
  expectSafe(lines('$b = { Get-Date }', 'icm -ArgumentList $later { Get-Date }', '$later = { Get-Date }'));
});

test('orders an assignment after escaped characters against its block', () => {
  const escaped = '`a'.repeat(4);
  for (const prefix of [`${escaped};`, `Write-Output ${'`a'.repeat(40)}\n`, `Write-Output "${escaped}" ${escaped}\n`]) {
    for (const call of ['& $b', '$b.Invoke()']) {
      expectRules(`${prefix}$b={1};$b=$env:P;${call}`, [RULES.DYNAMIC_EXECUTION]);
      expectRules(`${prefix}if ($true) { $b={1};$b=$env:P;${call} }`, [RULES.DYNAMIC_EXECUTION]);
    }
  }
});

test('a child scope assignment leaves the parent binding in place', () => {
  for (const child of [
    '& { $b = { Get-Date } }',
    '& { $b = 1 }',
    `& { ${' '.repeat(120)}$b = { Get-Date } }`,
    '& {\n$b = $env:P\n}',
    '& { & { $b = $env:P } }',
    '{ $b = $env:P }.Invoke()',
    'function f { $b = { Get-Date } }\nf',
  ]) {
    for (const loop of AFTER) {
      expectRules(lines(DEMO_BLOCK, child, loop, '& $b'), [RULES.REMOVE_FORCE]);
    }
  }
  expectSafe(lines('$b = { Get-Date }', '& { $b = $env:P }', '& $b'));
  expectSafe(lines('$b = { Get-Date }', '& {\n$b = $env:P\n}', '& $b'));
  // A function body keeps its own binding away from the caller too, but the
  // block it may have changed by a dot-source stays gated.
  assert.ok(classify(lines(DEMO_BLOCK, 'function f {\n$b = $env:P\n}', '& $b')).includes(RULES.REMOVE_FORCE));
});

test('a child scope never authorizes a parent call', () => {
  for (const child of [
    '& { $b = { Get-Date } }',
    '{ $b = { Get-Date } }.Invoke()',
    'function f { $b = { Get-Date } }\nf',
    "pwsh -Command '$b = { Get-Date }'",
  ]) {
    for (const before of ['$b = $env:P', '']) {
      expectRules(lines(before, child, '& $b'), [RULES.DYNAMIC_EXECUTION]);
    }
  }
});

test('a binding in the same scope or in a branch is followed conservatively', () => {
  expectSafe(lines(DEMO_BLOCK, '. { $b = { Get-Date } }', '& $b'));
  expectRules(lines('$b = { Get-Date }', `. { $b = { ${DEMO_DELETE} } }`, '& $b'), [RULES.REMOVE_FORCE]);
  expectRules(lines('$b = { Get-Date }', '. { $b = $env:P }', '& $b'), [RULES.DYNAMIC_EXECUTION]);
  expectRules(lines(DEMO_BLOCK, 'if ($x) { $b = { Get-Date } }', '& $b'), [RULES.REMOVE_FORCE]);
  expectRules(lines('$b = $env:P', 'if ($x) { $b = { Get-Date } }', '& $b'), [RULES.DYNAMIC_EXECUTION]);
  expectRules(lines('$b = { Get-Date }', 'if ($x) { $b = $env:P }', '& $b'), [RULES.DYNAMIC_EXECUTION]);
});

test('a script or global assignment in a child scope reaches the parent', () => {
  for (const scope of ['script', 'global']) {
    const name = `$${scope}:b`;
    for (const child of [`& { ${name} = $env:P }`, `& { & { ${name} = $env:P } }`, `& {\n${name} = $env:P\n}`]) {
      expectRules(lines(`${name} = { Get-Date }`, child, `& ${name}`), [RULES.DYNAMIC_EXECUTION]);
    }
    expectRules(lines(`${name} = { Get-Date }`, `& { ${name} = { ${DEMO_DELETE} } }`, `& ${name}`),
      [RULES.REMOVE_FORCE]);
    // Another process has its own, so its block answers for nothing here.
    expectRules(lines(`${name} = $env:P`, `pwsh -Command '${name} = { Get-Date }'`, `& ${name}`),
      [RULES.DYNAMIC_EXECUTION]);
  }
  expectSafe(lines('$local:b = { Get-Date }', '& { $local:b = $env:P }', '& $local:b'));
});

test('a consumer runs the block in place at its call, whatever the variable holds later', () => {
  for (const call of ['icm $b -ArgumentList 1', 'Invoke-Command $b -ArgumentList 1']) {
    for (const later of ['$b = $env:P', '. { $b = $env:P }', 'foreach ($i in 1) { $b = $env:P }',
      'if ($x) { $b = $env:P }']) {
      expectRules(lines(DEMO_BLOCK, call, later), [RULES.REMOVE_FORCE]);
      expectRules(lines(`. { ${DEMO_BLOCK} }`, call, later), [RULES.REMOVE_FORCE]);
    }
  }
});

test('a member call already marked as dynamic still finds the block in place', () => {
  expectRules(lines('ForEach-Object $b', `. { ${DEMO_BLOCK} }`, '$b.Invoke()', 'if ($x) { $b = $env:P }'),
    [RULES.DYNAMIC_EXECUTION, RULES.REMOVE_FORCE]);
});

test('orders many calls and bindings within the hook time budget', () => {
  const count = 4000;
  const command = lines(
    ...Array.from({ length: count }, (_, index) => `$b${index} = { Get-Date }`),
    ...Array.from({ length: count }, (_, index) => `& $b${index}`),
    ...Array.from({ length: 500 }, () => '$s = { Get-Date }\n& $s'),
    DEMO_BLOCK,
    '& $b'
  );
  const started = Date.now();
  expectRules(command, [RULES.REMOVE_FORCE]);
  assert.ok(Date.now() - started < 4000, 'binding order should remain bounded');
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

test('reads the tail of a stop-parsing token as literal text', () => {
  for (const tail of ['{', '(', '"', "'", '#', "@'", '$(', '@(', '`']) {
    expectRules(`cmd --% /c echo ${tail}\nRemove-Item -Force C:/tmp/demo`, [RULES.REMOVE_FORCE]);
  }
  expectRules('cmd --% /c echo a & rd /s /q C:\\tmp\\demo', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules('cmd --% /c echo # & rd /s /q C:\\tmp\\demo', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules('cmd --% /c rd /s /q C:\\tmp\\demo', [RULES.CMD_RECURSIVE_DELETE]);
  expectRules(
    'cmd --% /c echo { | ForEach-Object { Remove-Item -Force C:/tmp/demo }',
    [RULES.REMOVE_FORCE]
  );
  for (const command of [
    'cmd --% /c echo "a & b" (c) {d}',
    'cmd --% /c echo a; echo b',
    'git --% log --format=%H',
    "Write-Output '--% {'\nGet-Date",
    'Get-Date # --% {\nGet-Date',
  ]) expectSafe(command);
});

test('ends a stop-parsing tail where PowerShell does', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const command of [
    `cmd --% /c echo hi && ${remove}`,
    `cmd --% /c "echo a|findstr a"\n${remove}`,
    `cmd --% /c echo "abc\n${remove}`,
    `cmd --% /c echo "a\`" | ForEach-Object { ${remove} }`,
    `cmd /c echo a --%\n${remove}`,
  ]) expectRules(command, [RULES.REMOVE_FORCE]);
  expectSafe('cmd --% /c echo "a | b" && echo {');
});

test('scans repeated stop-parsing tokens in bounded time', () => {
  const startedAt = Date.now();
  expectSafe(`x${' --%'.repeat(20000)}`);
  expectSafe('git --% log\n'.repeat(5000));
  assert.ok(Date.now() - startedAt < 4000, 'stop-parsing scan should remain below hook timeout');
});

test('normalizes a stop-parsing tail once across nested blocks', () => {
  const nest = (body, levels) => `${'if ($true) { '.repeat(levels)}${body}\n${'}'.repeat(levels)}`;
  const startedAt = Date.now();
  expectSafe(nest('cmd --% /c echo `', 22));
  expectSafe(nest('cmd --% /c echo "a`b" {', 30));
  expectRules(nest('cmd --% /c echo `\nRemove-Item -Force C:/tmp/demo', 22), [RULES.REMOVE_FORCE]);
  assert.ok(Date.now() - startedAt < 4000, 'nested tails should remain below hook timeout');
});

test('reads each stop-parsing occurrence on its own', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const command of [
    `cmd --% /c echo {\n$i = 5; $i --% $(${remove})`,
    `cmd --% /c echo {\nWrite-Output a, --% ; ${remove}`,
    `cmd --% /c echo {\nWrite-Output -InputObject: --% ; ${remove}`,
    `cmd --% /c echo {\nWrite-Output \u2013\u2013% ; ${remove}`,
    `$i = 5; $i --% $(${remove})\ncmd --% /c echo {`,
    `& $tool (1) --% {\n$i = 5; $i --% $(${remove})`,
    `if ($true) { cmd --% /c echo {\n$i --% $(${remove}) }`,
    `iex 'cmd --% /c echo {\n$i --% $(${remove})'`,
  ]) {
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
  expectSafe('cmd --% /c echo {\n$i = 5; $i --% 3');
});

test('reads any number of --% in expressions as operators', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  const startedAt = Date.now();
  for (const count of [1, 4, 5000]) expectSafe('$i --% 3\n'.repeat(count));
  expectRules(`${'$i --% 3\n'.repeat(5000)}$i --% $(${remove})`, [RULES.REMOVE_FORCE]);
  assert.ok(Date.now() - startedAt < 4000, 'operators should remain below hook timeout');
  for (const path of ['"C:\\tmp\\a b"', '$path', '(Join-Path $root logs)']) {
    expectSafe(`icacls ${path} --% /grant Users:(F)\n`.repeat(40));
  }
});

test('keeps text printed through a stop-parsing tail inert', () => {
  for (const command of [
    'cmd --% /c echo \'"$(Remove-Item -Force C:/tmp/demo)"\'',
    'cmd --% /c echo \'[IO.File]::Delete("C:/tmp/demo.txt")\'',
    'cmd --% /c echo \'[IO.Directory]::Delete("C:/tmp/demo")\'',
    "cmd --% /c echo 'a' '$(Clear-Disk)' `",
  ]) expectSafe(command);
  // A child PowerShell does run what it is handed.
  assert.ok(classify('powershell --% -Command "$(Remove-Item -Force C:/tmp/demo)"').includes(RULES.REMOVE_FORCE));
  expectRules(
    'powershell --% -Command "[IO.File]::Delete(\'C:/tmp/demo.txt\')"',
    [RULES.DOTNET_FILE_DELETE]
  );
});

test('keeps stop-parsing offsets aligned after characters outside the Basic Multilingual Plane', () => {
  for (const count of [1, 2, 5, 40]) {
    const emoji = '\u{1F600}'.repeat(count);
    for (const command of [
      `Write-Output '${emoji}'; cmd --% /c echo {\nRemove-Item -Force C:/tmp/demo`,
      `Write-Output '${emoji}' # ${emoji}\ncmd --% /c echo ${emoji} {\nRemove-Item -Force C:/tmp/demo`,
      `if ($true) { '${emoji}'; cmd --% /c echo {\nRemove-Item -Force C:/tmp/demo }`,
    ]) expectRules(command, [RULES.REMOVE_FORCE]);
    expectSafe(`Write-Output '${emoji}'\ncmd --% /c rd C:/tmp/empty \n'/s'`);
  }
});

test('finds the stop-parsing token where PowerShell does', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const command of [
    `cmd /c "echo a"--% {\n${remove}`,
    `cmd /c echo --%; {\n${remove}`,
    `cmd /c echo\u00a0--%\u00a0{\n${remove}`,
    `cmd /c $tool.name--% {\n${remove}`,
    `cmd /c <# note #>--% {\n${remove}`,
    `$out = cmd --% /c echo {\n${remove}`,
  ]) expectRules(command, [RULES.REMOVE_FORCE]);
  for (const command of [
    `cmd /c echo --%"a"; ${remove}`,
    `cmd /c echo a--% ; ${remove}`,
    `cmd /c echo '--%' ; ${remove}`,
  ]) expectRules(command, [RULES.REMOVE_FORCE]);
});

test('reads no stop-parsing token inside a word', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  // `a--%` is one argument, so the quoted lines after it are still a string.
  for (const word of ['a', 'a.b', 'C:\\tmp\\x', '-a', 'x=1', '%']) {
    expectSafe(`Write-Output ${word}--% "\n${remove}\n"`);
    expectRules(`Write-Output ${word}--% zz; ${remove}`, [RULES.REMOVE_FORCE]);
  }
  // After a member name it is two operators: a block after them is a value and
  // does not run, a subexpression does.
  for (const before of ['$x. foo', '$x. <# c #> foo', '[int]:: foo', '$x.\nfoo', '$x. # c\nfoo.bar']) {
    expectSafe(`${before}--% {\n${remove}\n}`);
    expectRules(`cmd --% /c echo {\n${before}--% $(${remove})`, [RULES.REMOVE_FORCE]);
  }
  // After `-Name:` it is the value, and after an expression the token.
  expectRules(`cmd /c echo -InputObject:--% ; ${remove}`, [RULES.REMOVE_FORCE]);
  for (const word of ['$tool.name', '"a"']) {
    expectRules(`cmd /c echo ${word}--% {\n${remove}`, [RULES.REMOVE_FORCE]);
  }
});

test('finds the command in a stop-parsing tail whatever surrounds it', () => {
  const remove = 'rd /s /q C:\\tmp\\demo';
  for (const command of [
    `& { foo --% x\ncmd __ecc_stop_parsing_tail_0__ --% /c echo ' & ${remove}\n}`,
    `& { foo --% x\ncmd __ecc_stop_parsing_tail_9__ --% /c echo ' & ${remove}\n}`,
    `& { $x.\nfoo --% 3; cmd --% /c echo ' & ${remove}\n}`,
    `& { [int]::\nfoo --% 3; cmd --% /c echo ' & ${remove}\n}`,
    `Set-Alias shell cmd; shell --% /c echo ' & ${remove}`,
    `$shell = 'cmd'; & $shell --% /c echo ' & ${remove}`,
    `$out = cmd --% /c echo ' & ${remove}`,
  ]) expectRules(command, [RULES.CMD_RECURSIVE_DELETE]);
});

test('reads a member name after a comment as no command for a stop-parsing token', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const before of ['$x. # c', '$x. <# c #>', '$x.\n# c', "$h = '#'; $x.", '[int]:: # c']) {
    const command = `& $tool --% {\n${before}\nfoo --% $(${remove})`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
  // An earlier tail is no code: a quote or comment opener in it changes nothing.
  for (const tail of ['<#', '"', "'", '#', '@"', '${']) {
    for (const before of ['$x.', '$x. # c', '$x. <# c #>', '[int]::\n# c']) {
      const command = `cmd --% /c echo ${tail}\n${before}\nfoo --% $(${remove})`;
      assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
    }
  }
  // A comment before `.` or `::` does not part it from its expression.
  for (const before of ['$x<#a#>.<#c#>', '$x<#a#>.#c', '[a]<#a#>::<#c#>', '$x.y<#a#>.#c', '$x<#a\nb#>.#c', '[a]<#a\r\nb#>::<#c\nd#>']) {
    const command = `whoami --% it's\n${before}\nfoo --% $(${remove})`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
  // `<#` goes on with a plain word, so no member access follows and `foo` is a command.
  for (const before of ['return<#a#>1.5.', 'echo<#a\nb#>$x.', 'a.b<#c#>(1).', '..<#c#>"abc".']) {
    expectSafe(`whoami --% it's\n${before} # c\nfoo --% 1; ${remove}`);
  }
  // The first name of a chain is the member name, after any expression.
  for (const before of ['$x.', '"abc".', '(1).', '$a[0].', '1.5.']) {
    for (const name of ['foo', 'foo.bar', 'foo.bar.baz']) {
      const command = `cmd --% /c echo {\n${before} # c\n${name} --% $(${remove})`;
      assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
    }
  }
  // In an argument a comment right after the dot lets the name follow on a later
  // line, so the command goes on and takes the token.
  for (const argument of [
    '$x.<#c#>\n"bar"', '$x.<#c\nd#> \n\n"bar"', '$x.<#c#>\n #d\n$y', '(1).<##>\r\n(1)', '"a".<#c#><#d#>\n\'bar\'',
    '$x::<#c#>\n{ 1 }', '-a:$x.y.<#c#>\n@(1)', '$a[0].<#c#>\n"bar".<#d#>\n"baz"', '${x}.<#c#>\n"bar"(1)', '$(1).<#c#>\n1',
  ]) {
    for (const head of ['foo', '&']) {
      const command = `cmd --% /c echo {\n${head} ${argument} --% {\n${remove}`;
      assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
    }
  }
  // The name that was due ends like any member name: `#` after it starts a
  // comment, and `--%` is the token.
  for (const argument of ['$x.<#c#>bar#d {', '$x.<#c#>\n$y.<#e#>z#d {', '$x::<#c#> bar<#{#>', '$x.<#c#>bar--% {']) {
    const command = `cmd --% /c echo {\nfoo ${argument}\n${remove}`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
  // A quoted or variable name after `::`, or after a backtick line break.
  for (const argument of ["$x::'bar'--% {", "$x.`\n'bar'#d {", '$x::`\n"bar" --% {', '$x[0]::$y.z#d {', '"a".`\n$y.z--% {']) {
    const command = `cmd --% /c echo {\nfoo ${argument}\n${remove}`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
  // Windows PowerShell has no `?.`: there `?` and what follows are text, and so is the `#`.
  expectRules(`foo (1)?.b#; ${remove}`, [RULES.REMOVE_FORCE]);
  expectRules(`foo (1)?[0]#; ${remove}`, [RULES.REMOVE_FORCE]);
  expectRules(`foo (1)?#; ${remove}`, [RULES.REMOVE_FORCE]);
  expectRules(`foo (1)?x#; ${remove}`, [RULES.REMOVE_FORCE]);
  // A member name is not a command, and the next statement is one again.
  expectSafe(Array.from({ length: 40 }, () => '$x.\nfoo; icacls $path --% /grant Users:(F)').join('\n'));
  expectSafe(Array.from({ length: 40 }, () => '$x. # c\nfoo.bar; icacls $path --% /grant Users:(F)').join('\n'));
  // `.` and `a.` are arguments of a command and start no member access.
  for (const argument of ['.', '..', 'a.', 'C:\\tmp\\a.', '::']) {
    const command = `Write-Output ${argument} # note\nicacls $path --% /grant Users:(F)`;
    expectSafe(Array.from({ length: 40 }, () => command).join('\n'));
  }
});

test('reads a dot that ends a plain word or a comment as no member access', () => {
  const grant = 'icacls $path --% /grant Users:(F)';
  for (const before of [
    'cd ..', 'git add .', 'Write-Output done.', 'Write-Output . # note', 'Write-Output done. # note',
    '# Grant access.', 'cmd C:\\tmp\\.', 'cmd a::', '$x = a.', '$x.\ny; cd ..',
  ]) expectSafe(Array.from({ length: 40 }, () => `${before}\n${grant}`).join('\n'));
  // A dot after a value goes on with a member name, also after another one.
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const before of ['$x.', '(1).', '"a".', '1kb.', '$x.y.', '$x.\ny.', '$x.\ny.z.', '$x. <# c #> y.', '[int]::']) {
    const command = `& $tool --% {\n${before}\nfoo --% $(${remove})`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
});

test('reads --% at the end of a plain word as part of the word', () => {
  for (const word of ['a--%', 'a.b--%', '1--%', '/c--%', '-a--%', 'C:\\tmp--%']) {
    expectSafe(`Write-Output ${word} "\nRemove-Item -Force C:/tmp/demo\n"`);
  }
  // It ends these arguments and is a token of its own.
  for (const argument of ['$x.y', '"a"', '(1)', '$x[0]', '"a"\'b\'', '2>&1', '-a@(1)']) {
    expectRules(`cmd ${argument}--% {\nRemove-Item -Force C:/tmp/demo`, [RULES.REMOVE_FORCE]);
  }
  // After `-Name:` it is the value.
  expectRules('cmd -Name:--% ; Remove-Item -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
});

test('reads --%<# in a command as a word and not as the start of a comment', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const before of [
    'cmd --%<#', 'icacls $x --%<#', 'cmd--%<#', 'cmd a--%<#', 'cmd $x.y--%<#', 'cmd "a"--%<#', 'cmd (1)--%<#',
    'cmd -n:--%<#', 'cmd a, --%<#', 'cmd > --%<#', '$o = cmd --%<#', 'cmd --%<#a;', 'cmd --%<##', 'cmd --%<#<#',
    '$i --%<# c #> 3; cmd a, --%<#', "$i --%<# don't #> 3; cmd --%<#",
  ]) {
    const command = `${before}\n${remove}`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
  expectRules(`cmd --%<##; ${remove}`, [RULES.REMOVE_FORCE]);
  expectRules(`cmd --%<#$(${remove})`, [RULES.REMOVE_FORCE]);
  // The end of a subexpression is found past it, also when a `#>` comes later.
  for (const [open, close] of [['"', '"'], ['"', ' #>"'], ['@"\n', '\n"@'], ['@"\n', '\n"@\n<# c #>']]) {
    expectRules(`${open}$(cmd --%<#\n${remove})${close}`, [RULES.REMOVE_FORCE]);
  }
  // After a value it is two operators and a comment.
  for (const value of ['$i', '$x.y', '1', '$x.\nfoo']) {
    expectSafe(`${value} --%<# c #> 3`);
    expectSafe(`${value} --%<# ${remove} #> 3`);
  }
  expectSafe('cmd --%<#\nGet-ChildItem');
});

test('reads <# inside a word of a command as text', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const before of [
    'cmd a<#', 'cmd a<#b', 'cmd a<# #>', 'cmd a"b c"<#', 'cmd "a"b<#', "cmd 'a'b<#", 'cmd $x<#', 'cmd ${x}<#', 'cmd $env:a/b<#',
    'cmd $x.y-z<#', 'cmd $x[0]a<#', 'cmd (1)a<#', 'cmd a$(1)<#', 'cmd 1<#', 'cmd -a<#', 'cmd -a:b<#', 'cmd [a]<#',
    'cmd a,\n$x<#', 'cmd a `\n$x<#', 'cmd a`\n<#', 'cmd > a<#', 'cmd a>b<#', 'cmd %<#', 'foo<#', '.\\foo<#', '7z<#', '& $x<#',
    '$a = b<#', '$a = cmd $x<#', '$x | foo $y<#', 'foo && bar a<#', '-a b<#', '$x > a<#', 'cmd "a"<# c #> b<#',
    '$x # a\ncmd a<#', "$x<# don't #>; cmd a<#",
  ]) {
    const command = `${before}\n${remove}`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
  for (const [open, close] of [['"', '"'], ['@"\n', '\n"@'], ['& { ', ' }'], ['if ($x) { ', ' }'], ["iex '", "'"]]) {
    expectRules(`${open}$(cmd a<#\n${remove})${close}`, [RULES.REMOVE_FORCE]);
  }
});

test('reads <# after a value as the start of a comment', () => {
  const comment = '<#\nRemove-Item -Force C:/tmp/demo\n#>';
  for (const [before, after] of [
    ['$x', ''], ['$x.y', ''], ['1', ''], ['[int]$x', ''], ['$x = 1', ''], ['$x = $y', ''], ['$x + $y', ''], ['$i --%', ' 3'],
    ['param($x', ')'], ['param(\n  $a,\n  [string]$x', '\n)'], ['foreach ($i in $y', ') { $i }'], ['$x.f($y', ')'], ['return $x', ''],
    ['cmd ', ''], ['cmd a,', ' b'], ['cmd "a b"', ''], ["cmd 'a'", ''], ['cmd $x.y', ''], ['cmd $x[0]', ''],
    ['cmd (1)', ''], ['cmd {1}', ''], ['cmd $(1)', ''], ['cmd -a:', ' b'], ['cmd 2>&1', ''], ['& "a"', ''],
  ]) expectSafe(`${before}${comment}${after}`);
  expectSafe('$x<# c #>; cmd $y<# c #>\n'.repeat(40));
});

test('reads # inside a word of a command as text', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const before of [
    'Write-Output C#', 'Write-Output a#b', 'git show HEAD#1', 'cmd a##', 'cmd a#<#', 'cmd a"b"#', 'cmd "a"b#', 'cmd $x#', 'cmd ${x}#',
    'cmd 1#', 'cmd -a#', 'cmd https://a.b/c#d', 'cmd C:\\a#b', 'cmd a, b#', 'cmd > a#', 'foo#', '$a = b#', '$x | foo $y#',
    '$x# note\ncmd a#', 'cmd --%#',
  ]) expectRules(`${before}; ${remove}`, [RULES.REMOVE_FORCE]);
  expectRules(`git show HEAD#1 && ${remove}`, [RULES.REMOVE_FORCE]);
  expectRules(`"$(cmd a#; ${remove})"`, [RULES.REMOVE_FORCE]);
  expectRules(`& { cmd a#; ${remove} }`, [RULES.REMOVE_FORCE]);
  expectRules('cmd /c rd /s C:\\a#b', [RULES.CMD_RECURSIVE_DELETE]);
});

test('reads # after a value or a delimiter as the start of a comment', () => {
  const comment = '# ; Remove-Item -Force C:/tmp/demo';
  for (const before of [
    '', 'cmd ', 'cmd;', 'cmd |', 'cmd a,', 'if ($x) {', 'if ($x) { cmd }', '$x', '$x.y', '1', '$x = 1', '$x = $y', '$x = "a"', '$x + $y',
    '[int]$x', 'cmd "a b"', "cmd 'a'", 'cmd $x.y', 'cmd $x[0]', 'cmd (1)', 'cmd $(1)', 'cmd 2>&1', '& "a"', 'return $x', '$x.f()',
    'cmd a `\n',
  ]) expectSafe(`${before}${comment}\nGet-Item b`);
  expectSafe("Write-Output C# # don't; Remove-Item -Force C:/tmp/demo\n".repeat(40));
});

test('reads # and <# after values that touch each other as PowerShell does', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const opener of ['#', '<#']) {
    // The last argument is a word, so the opener is part of it.
    for (const before of [
      'cmd $_$x[0]', 'cmd {1}${x}', 'cmd (1)${x}', "1'q'", '$i = 1"a b"', '1é', '. $x$x.y', 'cmd "a"$x', 'cmd $x.y$z', 'cmd $x[0]$y',
      'cmd (1)..', 'cmd ]a', 'cmd a`\n', 'cmd :a', 'cmd :a.b', 'cmd :a:b', 'cmd :$(1)', 'cmd -a`\nb', 'cmd 2>&1a', 'cmd -a.b:', 'cmd $x..', 'cmd "a"-b', '1.a', '$x > $y', 'if ($a) { 1 } cmd b',
      'foreach ($i in cmd a', 'function f { 1 } cmd b', '@{ a = cmd b',
    ]) {
      const close = { 'foreach ($i in cmd a': ') { 1 }', '@{ a = cmd b': ' }' }[before] || '';
      const command = `${before}${opener}; ${remove}${close}`.replace('cmd a' + opener + ';', 'cmd a' + opener + ' |');
      assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
    }
    // The last argument is a complete value, so a comment follows it.
    for (const [before, after] of [
      ['cmd "a b"\'q\'', ''], ["foo (1)'q'", ''], ['. $x.y$x.y', ''], ['. {1}$x.y', ''], ['. {1}$x[0]', ''], [". 'q'$(1)", ''],
      ['cmd $x@(1)', ''], ['cmd *@(1)', ''], ['cmd ..@(1)', ''], ['cmd -a@(1)', ''], ['cmd -a$(1)', ''], ['cmd a2>&1', ''],
      ['cmd :a$(1)', ''], ['cmd $x.y:a$(1)', ''], ['cmd -a`\n', ''], ['cmd :a`\n', ''],
      ['cmd $x.`\ny', ''], ['cmd (1)2>&1', ''], ['cmd ${x}2>&1', ''], ['cmd 2>&1$x.y', ''], ['$x 2>&1', ''], ['1-2', ''], ['1kb.a', ''], ['.5', ''],
      ['if ($a) { 1 } $x', ''], ['while ($a) { 1 } $x', ''], ['function f { 1 } $x', ''], ['break a', ''],
      ['@{ a = $x', '\n}'], ['@{ a = 1; b', ' = 2 }'], ['enum E { A', '\n}'], ['class C { hidden [int]$x', '\n}'],
      ['[P(a = $x', '\n)]$y'],
    ]) {
      const comment = opener === '#' ? `# ; ${remove}\n` : `<# ; ${remove}\n#>`;
      expectSafe(`${before}${comment}${after}`);
    }
  }
});

test('reports no text of a stop-parsing tail or a list next to a comment opener', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const command of [
    `foo --%<#a, \n\n${remove}`, `& 'q'--% -a<# ; ${remove}`, `foo -n: --%<# --% ; ${remove}`,
    `foo a--%<# --% ; ${remove}`, `foo a# --% ; ${remove}`,
  ]) expectSafe(command);
  // The list ends with its last value.
  expectRules(`foo a#,\nb\n${remove}`, [RULES.REMOVE_FORCE]);
  // A subexpression in a word runs.
  expectRules(`foo a--%<#"$(\n${remove})"`, [RULES.REMOVE_FORCE]);
});

test('reads --% after a call that follows a background command', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const before of ['foo a &\n', 'foo a & ', 'foo -n`\n', 'foo a && ']) {
    expectRules(`${before}& git --% <#\n${remove}`, [RULES.REMOVE_FORCE]);
  }
});

test('splits a stop-parsing tail for a child PowerShell as Windows does', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  for (const tail of [
    `-WorkingDirectory "C:\\tmp\\\\" -Command "${remove}"`,
    `-Command "Write-Output \\\\"; ${remove} #"`,
    `-WorkingDirectory "C:\\a b\\\\\\\\" -Command "${remove}"`,
    `-Command "Write-Output \\"a\\"; ${remove}"`,
  ]) {
    const command = `cmd --% /c echo {\npwsh --% ${tail}`;
    assert.ok(classify(command).includes(RULES.REMOVE_FORCE), `missed the deletion in ${JSON.stringify(command)}`);
  }
  expectSafe('pwsh --% -WorkingDirectory "C:\\tmp\\logs" -Command "Get-Date"');
});

test('reads a stop-parsing tail in each way it reaches a child PowerShell', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  const reported = tail => classify(`cmd --% /c echo {\npwsh --% ${tail}`).includes(RULES.REMOVE_FORCE);
  // `""` inside quotes is one quote character, so this is a string to print.
  assert.ok(!reported(`-Command "Write-Output ""; ${remove}"""`));
  // pwsh stays inside the quotes after it, and the second pair ends the string.
  assert.ok(reported(`-Command "Write-Output ""a"" ; ${remove}"`));
  // PowerShell 7.3 and later pass the words as written: `\""` is then a
  // backslash and an empty string, and the statement after it runs.
  assert.ok(reported(`-Command Write-Output \\"" ; ${remove} #\\"`));
  assert.ok(reported(`-Command "Write-Output 1; ${remove}"`));
  assert.ok(!reported(`-Command "Write-Output '; ${remove}'"`));
  expectSafe(Array.from({ length: 40 }, () => 'pwsh --% -Command "Write-Output ""a b"""').join('\n'));
  // A token that only one way shows is read both ways there too: as written
  // this is a string, and as words `$i --% $( )` decrements and divides.
  assert.ok(reported(`-Command \\"" ; $i --% $(${remove}) #\\"`));
  assert.ok(reported(`-Command "$i = 5; $i --% $(${remove})"`));
  // A tab parts words for the child that splits the tail, not for PowerShell 7.3.
  assert.ok(reported(`-CustomPipeName a\t-e -Command ${remove}`));
  // A child may hand its own tail on in another way than it got it, as after it
  // sets $PSNativeCommandArgumentPassing. Where both tails read differently by the
  // way, that is reported and not followed.
  const mixed = `-Command Write-Output \\"" ; $PSNativeCommandArgumentPassing='Legacy'; pwsh --% -Command "${remove}" #\\"`;
  expectRules(`cmd --% /c echo {\npwsh --% ${mixed}`, [RULES.SCAN_DEPTH_EXCEEDED]);
  expectRules('pwsh --% -Command "pwsh --% -Command \\"Get-Date\\""', [RULES.SCAN_DEPTH_EXCEEDED]);
  // So is one in a function or filter that the outer tail defines. Its own tail
  // ends at the pipe, which the quotes of the outer tail hold.
  expectRules('pwsh --% -Command "function f { pwsh --% -Command \\"Get-Date\\" | Out-Null }; f"', [RULES.SCAN_DEPTH_EXCEEDED]);
  expectRules('pwsh --% -Command "filter f { pwsh --% -Command \\"Get-Date\\" | Out-Null }; 1 | f"', [RULES.SCAN_DEPTH_EXCEEDED]);
  expectRules('pwsh --% -Command "function f { function g { pwsh --% -Command \\"Get-Date\\" | Out-Null }; g }; f"', [RULES.SCAN_DEPTH_EXCEEDED]);
  // A child that is handed a file is reported too. In another way of passing, what
  // it gets can be a command: Windows PowerShell knows no `-Login` and no `-File:`,
  // `-File -` reads standard input, and the path may come from a variable.
  for (const inner of [
    '-File \\"C:/tmp/safe.ps1\\"', '-l -File x ; Get-Date \\"\\"', '-File:x ; Get-Date \\"\\"', '-File - \\"a\\"', '-File %X% \\"a\\"',
  ]) {
    expectRules(`pwsh --% -Command "powershell --% ${inner}"`, [RULES.SCAN_DEPTH_EXCEEDED]);
  }
  // A tail that reads the same in every way is followed inside another.
  assert.ok(reported(`-Command "pwsh --% -NoProfile -Command ${remove}"`));
  // Ordinary tails stay quiet.
  for (const tail of [
    '-File %USERPROFILE%\\x.ps1', '-Command "Get-Date -UFormat %Y%m%d"', '-Command "whoami --% /all"',
    '-Command "pwsh --% -Command Get-Date"', "-Command \"pwsh --% -Command 'Get-Date'\"",
  ]) {
    expectSafe(`pwsh --% ${tail}`);
  }
});

test('leaves a word that only looks like a stop-parsing tail name alone', () => {
  const quoted = '"; Remove-Item -Force C:/tmp/demo"';
  for (const name of ['__ecc_stop_parsing_tail_0__', '__ecc_stop_parsing_tail_0_0__', '__ecc_stop_parsing_tail_']) {
    expectSafe(`cmd --% /c echo ${quoted}\npwsh -Command Write-Output ${name}`);
    expectSafe(`cmd --% /c echo ${quoted}\ncmd /c echo ${name}`);
  }
});

test('still scans a stop-parsing tail as PowerShell', () => {
  const remove = 'Remove-Item -Force C:/tmp/demo';
  // The token is only live as a separate argument of a command, and a child
  // PowerShell parses a quoted tail itself.
  for (const command of [
    `$i = 5; $i --% $(${remove})`,
    `Write-Output a, --% ; ${remove}`,
    `Write-Output -InputObject: --% ; ${remove}`,
    `Write-Output \u2013\u2013% ; ${remove}`,
    `powershell --% -Command "${remove}"`,
    `powershell --% -Command "& { ${remove} }"`,
  ]) expectRules(command, [RULES.REMOVE_FORCE]);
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
  expectSafe('Write-Output safe # | Remove-Item -Force C:/tmp/demo');
  // Without a blank `safe#` is one word, and the pipeline goes on.
  expectRules('Write-Output safe# | Remove-Item -Force C:/tmp/demo', [RULES.REMOVE_FORCE]);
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

test('reads long chains of callers for a variable call within the hook time budget', () => {
  const chain = (length, body) => Array.from({ length }, (_, index) => `function f${index} { ${body(index)} }`).join('\n');
  const last = 2999;
  const calledLast = chain(last + 1, index => (index === last ? '& $b' : `f${index + 1}`));
  const calledInEach = chain(last + 1, index => (index === last ? '& $b' : `& $b; f${index + 1}`));
  const started = Date.now();
  for (const functions of [calledLast, calledInEach]) {
    expectSafe(`${functions}\nfunction s { $b = { Get-Date }; f0 }\ns`);
    expectRules(`${functions}\nfunction s { $b = { Remove-Item -Force C:/tmp/demo }; f0 }\ns`, [RULES.REMOVE_FORCE]);
    expectRules(`${functions}\nfunction s { $b = $env:P; f0 }\ns`, [RULES.DYNAMIC_EXECUTION]);
    expectRules(`${functions}\nfunction s { $b = { Get-Date }; f0 }\ns; f${last}`, [RULES.DYNAMIC_EXECUTION]);
  }
  assert.ok(Date.now() - started < 8000, 'caller chains should remain bounded');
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

test('flags bounded Get-Command version probes as dynamic execution by default (#4551)', () => {
  assert.deepStrictEqual(
    classify('$p = (Get-Command python).Source; & $p --version', { env: {} }),
    [RULES.DYNAMIC_EXECUTION],
  );
  assert.deepStrictEqual(
    classify('$exe = (Get-Command node).Source; & $exe --version', { env: {} }),
    [RULES.DYNAMIC_EXECUTION],
  );
});

test('clears bounded Get-Command probes under GATEGUARD_ALLOW_COMMAND_PROBES (#4551)', () => {
  const env = { GATEGUARD_ALLOW_COMMAND_PROBES: '1' };
  const classifyProbes = command => classify(command, { env });

  assert.deepStrictEqual(
    classifyProbes('$p = (Get-Command python).Source; & $p --version'),
    [],
  );
  assert.deepStrictEqual(
    classifyProbes('$exe = (Get-Command node).Source; & $exe --version'),
    [],
  );
  // The allowance keeps every control flagged, including both Remove-Item findings.
  assert.deepStrictEqual(
    classifyProbes('$p = Get-Content cmd.txt; & $p --version'),
    [RULES.DYNAMIC_EXECUTION],
  );
  assert.deepStrictEqual(
    classifyProbes('$p = (Get-Command python).Source; & $other --version'),
    [RULES.DYNAMIC_EXECUTION],
  );
  assert.deepStrictEqual(
    classifyProbes('$p = (Get-Command python).Source; & $p --version; Remove-Item -Recurse -Force data'),
    [RULES.DYNAMIC_EXECUTION, RULES.REMOVE_RECURSE, RULES.REMOVE_FORCE],
  );
  // Only a literal version or help flag: shell syntax in the argument keeps it flagged.
  for (const command of [
    '$p = (Get-Command python).Source; & $p --version>victim',
    '$p = (Get-Command python).Source; & $p --version|&$other',
    '$p = (Get-Command python).Source; & $p -c"open(\'victim\',\'w\').close()"',
    '$p = (Get-Command python).Source; & $p --version --help',
    '$p = (Get-Command python).Source; & $p "$flag"',
    '$p = (Get-Command python).Source; & $p -H',
    '$p = (Get-Command python).Source; & $p --HELP',
    '$p = (Get-Command python).Source; & $p --VERSION',
  ]) {
    assert.deepStrictEqual(
      classifyProbes(command),
      [RULES.DYNAMIC_EXECUTION],
      `probe allowance must not clear ${command}`,
    );
  }
  assert.deepStrictEqual(
    classifyProbes('$p = (Get-Command python).Source; & $p -v'),
    [],
  );
  assert.deepStrictEqual(
    classifyProbes('$p = (Get-Command python).Source; & $p --help'),
    [],
  );
});

test('the probe allowance does not clear a call that a later value would explain', () => {
  const env = { GATEGUARD_ALLOW_COMMAND_PROBES: '1' };
  const probe = '$p = (Get-Command python).Source; & $p --version';
  assert.deepStrictEqual(classify(probe, { env }), []);

  for (const command of [
    lines('$p = $env:P', '& $p --version', AFTER[1], '$p = (Get-Command python).Source'),
    lines('$p = $env:P', '& $p --version', '$p = { Get-Date }'),
    lines('& $p --version', probe),
    lines(probe, '$p = { Get-Date }'),
    lines(probe, AFTER[1], '$p = { Get-Date }'),
    lines(AFTER[1], probe),
    `& { ${probe} }`,
  ]) {
    assert.deepStrictEqual(classify(command, { env }), [RULES.DYNAMIC_EXECUTION], command);
  }
  assert.deepStrictEqual(
    classify(lines(DEMO_BLOCK, '& { $b = { Get-Date } }', '& $b'), { env }),
    [RULES.REMOVE_FORCE],
  );
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) {
  process.exit(1);
}
