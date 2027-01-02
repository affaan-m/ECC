'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const repoRoot = path.resolve(__dirname, '..', '..');
const cliPath = path.join(repoRoot, 'scripts', 'auditar-repositorios.js');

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

// --- Módulo sob teste (ainda não existe) ---
const cli = require(cliPath);

console.log('\n=== Auditoria de repositórios ECC - testes do CLI ===\n');

function criarEstruturaRepo(tmp, nome, estrutura = {}) {
  const dir = path.join(tmp, nome);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  if (estrutura.agents) fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  if (estrutura.skills) fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
  if (estrutura.commands) fs.mkdirSync(path.join(dir, 'commands'), { recursive: true });
  if (estrutura.hooks) fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  if (estrutura.claudeMd) fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# teste');
  return dir;
}

test('descobrirLocais encontra pastas com .git recursivamente', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-cli-'));
  try {
    criarEstruturaRepo(tmp, 'repo-a', { skills: true, claudeMd: true });
    criarEstruturaRepo(tmp, 'repo-b', { agents: true });
    const sub = path.join(tmp, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    criarEstruturaRepo(sub, 'repo-c', { hooks: true });

    const encontrados = cli.descobrirLocais(tmp);
    const nomes = encontrados.map(e => e.nome).sort();
    assert.ok(nomes.includes('repo-a'), 'deve encontrar repo-a');
    assert.ok(nomes.includes('repo-b'), 'deve encontrar repo-b');
    assert.ok(nomes.includes('repo-c'), 'deve encontrar repo-c em subpasta');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('descobrirLocais ignora pastas sem .git', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-cli-'));
  try {
    fs.mkdirSync(path.join(tmp, 'nao-e-repo'), { recursive: true });
    const encontrados = cli.descobrirLocais(tmp);
    assert.deepStrictEqual(encontrados, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('montarInventario combina locais e remotos com divergências', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-cli-'));
  try {
    const localDir = criarEstruturaRepo(tmp, 'ECC', { skills: true, claudeMd: true });
    const locais = [{ nome: 'ECC', caminho: localDir, tipo: 'local' }];
    const remotos = [{ nome: 'ECC', caminho: null, tipo: 'remoto' }, { nome: 'só-remoto', caminho: null, tipo: 'remoto' }];

    const inventario = cli.montarInventario(locais, remotos, tmp);
    const nomes = inventario.map(i => i.nome).sort();
    assert.ok(nomes.includes('ECC'));
    assert.ok(nomes.includes('só-remoto'));

    const ecc = inventario.find(i => i.nome === 'ECC');
    assert.ok(ecc.skills, 'ECC local deve ter skills');
    assert.ok(ecc.temClaudeMd, 'ECC local deve ter CLAUDE.md');
    assert.ok(ecc.divergencias.includes('sem agents/'), 'deve reportar sem agents/');
    assert.ok(ecc.divergencias.includes('sem commands/'), 'deve reportar sem commands/');
    assert.ok(ecc.divergencias.includes('sem hooks/'), 'deve reportar sem hooks/');

    const soRemoto = inventario.find(i => i.nome === 'só-remoto');
    assert.ok(soRemoto.divergencias.includes('não clonado localmente'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\nResultados: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
