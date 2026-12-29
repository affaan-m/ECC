#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const { detectarEstruturaECC, compararLocaisRemotos, detectarDivergencias, gerarRelatorioMarkdown } = require('./lib/auditar-repositorios/inventario');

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
          return; // não precisa descer dentro de .git
        }
        varrer(full);
      }
    }
  }

  varrer(raiz);
  return encontrados;
}

/**
 * Monta o inventário completo combinando locais e remotos, detectando estrutura ECC e divergências.
 *
 * @param {Array<{nome: string, caminho: string, tipo: string}>} locais
 * @param {Array<{nome: string, caminho: string | null, tipo: string}>} remotos
 * @param {string} baseLocal - pasta base onde os locais residem (para montar caminhos completos)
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

  // Repositórios locais (encontrados no disco)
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

  // Repositórios somente remotos (não clonados localmente)
  for (const remoto of comparacao.somenteRemotos) {
    inventario.push({
      nome: remoto,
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
  const saida = process.argv[3] || path.join(repoRoot(), 'auditoria-relatorio.md');

  const locais = descobrirLocais(raiz);
  // remotos viria de uma integração futura com GitHub API; por enquanto vazio
  const remotos = [];
  const inventario = montarInventario(locais, remotos, raiz);

  const resumo = {
    locais: locais.length,
    remotos: remotos.length,
    clonados: 0
  };

  const conteudo = gerarRelatorio(inventario, resumo, saida);
  console.log(conteudo);
}

function repoRoot() {
  return path.resolve(__dirname);
}

module.exports = {
  descobrirLocais,
  montarInventario,
  gerarRelatorio
};
