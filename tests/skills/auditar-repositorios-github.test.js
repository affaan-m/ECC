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

const github = require(path.join(libDir, 'github'));
const clone = require(path.join(libDir, 'clone'));

console.log('\n=== Auditoria de repositórios ECC - testes GitHub ===\n');

function fakeExec(respostas) {
  return (comando) => {
    for (const [padrao, resultado] of respostas) {
      if (comando.includes(padrao)) {
        return resultado;
      }
    }
    throw new Error(`comando não simulado: ${comando}`);
  };
}

// --- listarRemotos ---

test('lista repositórios de um usuário via gh api', () => {
  const respostas = [
    ['user/repos', JSON.stringify([
      { name: 'repo-a', private: false, default_branch: 'main' },
      { name: 'repo-b', private: true, default_branch: 'master' }
    ])]
  ];
  const remotos = github.listarRemotos(['wfjajara'], { exec: fakeExec(respostas) });
  const nomes = remotos.map(r => r.nome).sort();
  assert.deepStrictEqual(nomes, ['repo-a', 'repo-b']);
  assert.deepStrictEqual(remotos.find(r => r.nome === 'repo-a'), {
    nome: 'repo-a', dono: 'wfjajara', privado: false, branchPadrao: 'main', url: 'https://github.com/wfjajara/repo-a.git'
  });
});

test('lista repositórios de uma organização via gh api orgs', () => {
  const respostas = [
    ['orgs/aio.io/repos', JSON.stringify([
      { name: 'org-repo-1', private: false, default_branch: 'main' }
    ])]
  ];
  const remotos = github.listarRemotos(['aio.io'], { exec: fakeExec(respostas) });
  assert.strictEqual(remotos.length, 1);
  assert.strictEqual(remotos[0].dono, 'aio.io');
  assert.strictEqual(remotos[0].nome, 'org-repo-1');
});

test('deduplica repositórios com mesmo nome entre usuário e org', () => {
  const respostas = [
    ['user/repos', JSON.stringify([{ name: 'comum', private: false, default_branch: 'main' }])],
    ['orgs/aio.io/repos', JSON.stringify([{ name: 'comum', private: true, default_branch: 'main' }])]
  ];
  const remotos = github.listarRemotos(['wfjajara', 'aio.io'], { exec: fakeExec(respostas) });
  assert.strictEqual(remotos.length, 1);
  assert.strictEqual(remotos[0].nome, 'comum');
});

test('retorna lista vazia quando não há repositórios', () => {
  const respostas = [['user/repos', JSON.stringify([])]];
  const remotos = github.listarRemotos(['wfjajara'], { exec: fakeExec(respostas) });
  assert.deepStrictEqual(remotos, []);
});

// --- clonarRemoto ---

test('clona repositório remoto para destino informado', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-clone-'));
  try {
    const respostas = [['git clone', 'Cloning into...']];
    clone.clonarRemoto({
      nome: 'repo-a',
      url: 'https://github.com/wfjajara/repo-a.git'
    }, path.join(tmp, 'repo-a'), { exec: fakeExec(respostas) });
    assert.ok(fs.existsSync(path.join(tmp, 'repo-a')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('não clona se destino já existe', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-clone-'));
  try {
    fs.mkdirSync(path.join(tmp, 'existe'), { recursive: true });
    const respostas = [];
    const chamado = [];
    const exec = (cmd) => { chamado.push(cmd); return 'ok'; };
    clone.clonarRemoto({
      nome: 'existe',
      url: 'https://github.com/wfjajara/existe.git'
    }, path.join(tmp, 'existe'), { exec });
    assert.deepStrictEqual(chamado, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\nResultados: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
