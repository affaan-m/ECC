#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const { execSync } = require('child_process');

const {
  detectarEstruturaECC,
  compararLocaisRemotos,
  detectarDivergencias,
  gerarRelatorioMarkdown
} = require('./lib/auditar-repositorios/inventario');
const { listarRemotos } = require('./lib/auditar-repositorios/github');
const { clonarRemoto } = require('./lib/auditar-repositorios/clone');

/**
 * Descobre repositórios Git locais (pastas com .git) recursivamente a partir de uma raiz.
 *
 * @param {string} raiz - Pasta raiz para varredura
 * @returns {Array<{nome: string, caminho: string, tipo: string}>}
 */
function descobrirLocais(raiz) {
  const encontrados = [];

  function varrer(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.git') {
          encontrados.push({
            nome: path.basename(dir),
            caminho: dir,
            tipo: 'local'
          });
          return;
        }
        varrer(full);
      }
    }
  }

  varrer(raiz);
  return encontrados;
}

/**
 * Monta o inventário a partir de listas puras de locais e remotos (sem rede).
 * Usado por testes e por fluxos offline.
 *
 * @param {Array<{nome: string, caminho: string, tipo: string}>} locais
 * @param {Array<{nome: string, caminho: string | null, tipo: string}>} remotos
 * @param {string} baseLocal - pasta base onde os locais residem
 * @returns {Array<object>}
 */
function montarInventario(locais, remotos, baseLocal) {
  const mapaLocais = new Map();
  for (const local of locais) {
    mapaLocais.set(local.nome, local);
  }

  const nomesRemotos = remotos.map(r => r.nome);
  const comparacao = compararLocaisRemotos(
    locais.map(l => l.nome),
    nomesRemotos
  );

  const inventario = [];

  for (const local of locais) {
    const estrutura = detectarEstruturaECC(local.caminho);
    const divergencias = detectarDivergencias(estrutura);
    inventario.push({
      nome: local.nome,
      caminho: local.caminho,
      tipo: 'local',
      agents: estrutura.agents,
      skills: estrutura.skills,
      commands: estrutura.commands,
      hooks: estrutura.hooks,
      temClaudeMd: estrutura.claudeMd,
      divergencias
    });
  }

  for (const remotoNome of comparacao.somenteRemotos) {
    inventario.push({
      nome: remotoNome,
      caminho: null,
      tipo: 'remoto',
      agents: false,
      skills: false,
      commands: false,
      hooks: false,
      temClaudeMd: false,
      divergencias: ['não clonado localmente']
    });
  }

  return inventario;
}

/**
 * Monta o inventário completo: lista remotos do GitHub, compara com locais,
 * clona os ausentes e audita tudo.
 *
 * @param {Array<{nome: string, caminho: string, tipo: string}>} locais
 * @param {string} raiz - pasta raiz dos locais (para work-dir de clones)
 * @param {string[]} donosGithub - usuários/orgs do GitHub
 * @param {string} workDir - pasta onde clonar remotos ausentes
 * @returns {object} { inventario, resumo }
 */
function montarInventarioCompleto(locais, raiz, donosGithub = [], workDir) {
  const nomesLocais = locais.map(l => l.nome);

  // 1. Listar remotos do GitHub (apenas leitura da API)
  let remotos = [];
  try {
    remotos = listarRemotos(donosGithub);
  } catch {
    remotos = [];
  }

  // 2. Comparar locais vs remotos
  const comparacao = compararLocaisRemotos(nomesLocais, remotos.map(r => r.nome));

  // 3. Clonar remotos ausentes (apenas escrita na work-dir)
  // comparacao.somenteRemotos é um array de strings (nomes)
  const clonados = [];
  for (const remotoNome of comparacao.somenteRemotos) {
    const remotoInfo = remotos.find(r => r.nome === remotoNome) || { nome: remotoNome, url: `https://github.com/${donosGithub[0] || 'wfjajara'}/${remotoNome}.git` };
    const destino = path.join(workDir, remotoNome);
    try {
      const fezClone = clonarRemoto(remotoInfo, destino);
      if (fezClone) {
        clonados.push(remotoNome);
        locais.push({ nome: remotoNome, caminho: destino, tipo: 'local' });
      }
    } catch {
      // falha ao clonar: mantém como remoto não clonado
    }
  }

  // 4. Auditar todos os locais (incluindo os recém-clonados)
  const inventario = montarInventario(locais, [], raiz);

  // 5. Adicionar remotos que não puderam ser clonados (apenas leitura remota)
  for (const remotoNome of comparacao.somenteRemotos) {
    const jaEsta = inventario.find(i => i.nome === remotoNome);
    if (!jaEsta) {
      inventario.push({
        nome: remotoNome,
        caminho: null,
        tipo: 'remoto',
        agents: false,
        skills: false,
        commands: false,
        hooks: false,
        temClaudeMd: false,
        divergencias: ['não clonado localmente']
      });
    }
  }

  const resumo = {
    locais: locais.length,
    remotos: remotos.length,
    clonados: clonados.length
  };

  return { inventario, resumo };
}

/**
 * Gera o relatório final e grava em um arquivo.
 *
 * @param {Array<object>} inventario
 * @param {object} resumo
 * @param {string} saida - caminho do arquivo de saída
 * @returns {string} conteúdo do relatório
 */
function gerarRelatorio(inventario, resumo, saida) {
  const conteudo = gerarRelatorioMarkdown(inventario, resumo);
  fs.writeFileSync(saida, conteudo, 'utf8');
  return conteudo;
}

// Execução como CLI
if (require.main === module) {
  const raiz = process.argv[2] || 'C:\\Users\\WFJA\\orca\\projects';
  const saida = process.argv[3] || path.join(process.cwd(), 'auditoria-relatorio.md');
  const donosGithub = ['wfjajara', 'aio.io'];
  const workDir = path.join(raiz, 'github-auditoria');

  const locais = descobrirLocais(raiz);
  const { inventario, resumo } = montarInventarioCompleto(locais, raiz, donosGithub, workDir);

  const conteudo = gerarRelatorio(inventario, resumo, saida);
  console.log(conteudo);
}

module.exports = {
  descobrirLocais,
  montarInventario,
  montarInventarioCompleto,
  gerarRelatorio
};
