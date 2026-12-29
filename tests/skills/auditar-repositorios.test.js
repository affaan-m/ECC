'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const repoRoot = path.resolve(__dirname, '..', '..');
const libDir = path.join(repoRoot, 'scripts', 'lib', 'auditar-repositorios');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed += 1;
  }
}

function assertArrayContains(array, expected) {
  for (const item of expected) {
    assert.ok(array.includes(item), `array should contain "${item}"`);
  }
}

function assertShape(obj, keys) {
  for (const key of keys) {
    assert.ok(key in obj, `object should have key "${key}"`);
  }
}

// --- Módulo sob teste (ainda não existe) ---
const mod = require(path.join(libDir, 'inventario'));

console.log('\n=== Auditoria de repositórios ECC - testes da biblioteca ===\n');

// --- Funções puras de detecção de estrutura ECC ---

test('detecta pasta agents quando existe', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
    const result = mod.detectarEstruturaECC(tmp);
    assert.ok(result.agents, 'deve detectar agents/');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detecta pasta skills quando existe', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'skills'), { recursive: true });
    const result = mod.detectarEstruturaECC(tmp);
    assert.ok(result.skills, 'deve detectar skills/');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detecta pasta commands quando existe', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'commands'), { recursive: true });
    const result = mod.detectarEstruturaECC(tmp);
    assert.ok(result.commands, 'deve detectar commands/');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detecta pasta hooks quando existe', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'hooks'), { recursive: true });
    const result = mod.detectarEstruturaECC(tmp);
    assert.ok(result.hooks, 'deve detectar hooks/');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detecta CLAUDE.md quando existe', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
  try {
    fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), '# teste');
    const result = mod.detectarEstruturaECC(tmp);
    assert.ok(result.claudeMd, 'deve detectar CLAUDE.md');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('retorna falso para estruturas ausentes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
  try {
    const result = mod.detectarEstruturaECC(tmp);
    assert.ok(!result.agents, 'não deve ter agents');
    assert.ok(!result.skills, 'não deve ter skills');
    assert.ok(!result.claudeMd, 'não deve ter CLAUDE.md');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- Comparação local vs remoto ---

test('lista repositórios locais como presentes', () => {
  const locais = ['ECC', 'gpt-openbot-bridge', 'worldmonitor'];
  const remotos = ['ECC', 'novo-repo'];
  const comparacao = mod.compararLocaisRemotos(locais, remotos);
  assert.ok(comparacao.somenteLocais.includes('gpt-openbot-bridge'));
  assert.ok(comparacao.somenteLocais.includes('worldmonitor'));
  assert.ok(!comparacao.somenteLocais.includes('ECC'));
  assert.ok(comparacao.somenteRemotos.includes('novo-repo'));
  assert.ok(comparacao.ambos.includes('ECC'));
});

test('retorna arrays vazios quando não há diferença', () => {
  const comparacao = mod.compararLocaisRemotos(['a', 'b'], ['a', 'b']);
  assert.deepStrictEqual(comparacao.somenteLocais, []);
  assert.deepStrictEqual(comparacao.somenteRemotos, []);
  assert.deepStrictEqual(comparacao.ambos, ['a', 'b']);
});

// --- Geração de relatório Markdown ---

test('gera relatório com cabeçalho e tabela resumo', () => {
  const inventario = [
    { nome: 'ECC', caminho: '/x/ECC', tipo: 'local', agents: true, skills: true, commands: true, hooks: true, temClaudeMd: true, divergencias: [] },
    { nome: 'outro', caminho: '/x/outro', tipo: 'remoto', agents: false, skills: false, commands: false, hooks: false, temClaudeMd: false, divergencias: ['sem CLAUDE.md', 'sem skills/'] }
  ];
  const relatorio = mod.gerarRelatorioMarkdown(inventario, { locais: 9, remotos: 2, clonados: 1 });
  assert.ok(relatorio.includes('# Relatório de Auditoria de Repositórios ECC'));
  assert.ok(relatorio.includes('ECC'));
  assert.ok(relatorio.includes('outro'));
  assert.ok(relatorio.includes('| ✓ | ✓ | ✓ | ✓ | ✓ |'));
  assert.ok(relatorio.includes('sem CLAUDE.md'));
});

test('inclui seção de repositórios somente remotos (não clonados)', () => {
  const inventario = [
    { nome: 'ECC', caminho: '/x/ECC', tipo: 'local', agentes: 0, skills: 0, comandos: 0, temClaudeMd: false, divergenças: [] },
    { nome: 'só-no-github', caminho: null, tipo: 'remoto', agentes: 0, skills: 0, comandos: 0, temClaudeMd: false, divergenças: ['não clonado localmente'] }
  ];
  const relatorio = mod.gerarRelatorioMarkdown(inventario, { locais: 1, remotos: 2, clonados: 0 });
  assert.ok(relatorio.includes('só-no-github'));
  assert.ok(relatorio.includes('não clonado localmente'));
});

// --- Divergências contra o padrão ECC ---

test('identifica divergência quando não tem skills/', () => {
  const estrutura = { agents: false, skills: false, commands: false, hooks: false, claudeMd: false };
  const div = mod.detectarDivergencias(estrutura);
  assert.ok(div.includes('sem skills/'));
  assert.ok(div.includes('sem CLAUDE.md'));
});

test('não reporta divergência quando está completo', () => {
  const estrutura = { agents: true, skills: true, commands: true, hooks: true, claudeMd: true };
  const div = mod.detectarDivergencias(estrutura);
  assert.deepStrictEqual(div, []);
});

console.log(`\nResultados: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
