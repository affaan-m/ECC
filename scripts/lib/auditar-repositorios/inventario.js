'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Detecta a estrutura ECC (agents, skills, commands, hooks, CLAUDE.md)
 * em um repositório local. Apenas leitura; não escreve nada.
 *
 * @param {string} repoPath - Caminho do repositório
 * @returns {object} { agents, skills, commands, hooks, claudeMd }
 */
function detectarEstruturaECC(repoPath) {
  const verificaPasta = nome => {
    try {
      return fs.statSync(path.join(repoPath, nome)).isDirectory();
    } catch {
      return false;
    }
  };

  const verificaArquivo = nome => {
    try {
      return fs.statSync(path.join(repoPath, nome)).isFile();
    } catch {
      return false;
    }
  };

  return {
    agents: verificaPasta('agents'),
    skills: verificaPasta('skills'),
    commands: verificaPasta('commands'),
    hooks: verificaPasta('hooks'),
    claudeMd: verificaArquivo('CLAUDE.md')
  };
}

/**
 * Compara listas de nomes de repositórios locais e remotos.
 *
 * @param {string[]} locais - Nomes de repositórios locais
 * @param {string[]} remotos - Nomes de repositórios remotos (GitHub)
 * @returns {object} { somenteLocais, somenteRemotos, ambos }
 */
function compararLocaisRemotos(locais, remotos) {
  const setLocais = new Set(locais);
  const setRemotos = new Set(remotos);

  const somenteLocais = locais.filter(nome => !setRemotos.has(nome));
  const somenteRemotos = remotos.filter(nome => !setLocais.has(nome));
  const ambos = locais.filter(nome => setRemotos.has(nome));

  return { somenteLocais, somenteRemotos, ambos };
}

/**
 * Detecta divergências da estrutura de um repositório contra o padrão ECC.
 *
 * @param {object} estrutura - { agents, skills, commands, hooks, claudeMd }
 * @returns {string[]} Lista de mensagens de divergência
 */
function detectarDivergencias(estrutura) {
  const divergencias = [];

  if (!estrutura.agents) divergencias.push('sem agents/');
  if (!estrutura.skills) divergencias.push('sem skills/');
  if (!estrutura.commands) divergencias.push('sem commands/');
  if (!estrutura.hooks) divergencias.push('sem hooks/');
  if (!estrutura.claudeMd) divergencias.push('sem CLAUDE.md');

  return divergencias;
}

/**
 * Gera um relatório Markdown consolidado do inventário de repositórios.
 *
 * @param {Array<object>} inventario - Lista de { nome, caminho, tipo, agents, skills, commands, hooks, temClaudeMd, divergencias }
 * @param {object} resumo - { locais, remotos, clonados }
 * @returns {string} Conteúdo Markdown do relatório
 */
function gerarRelatorioMarkdown(inventario, resumo = {}) {
  const { locais = 0, remotos = 0, clonados = 0 } = resumo;
  const check = v => (v ? '✓' : '✗');

  const total = inventario.length;
  const locaisCount = inventario.filter(i => i.tipo === 'local').length;
  const remotosCount = inventario.filter(i => i.tipo === 'remoto').length;
  const semClaudeMd = inventario.filter(i => !i.temClaudeMd).length;
  const semSkills = inventario.filter(i => !i.skills).length;

  const linhas = [];

  linhas.push('# Relatório de Auditoria de Repositórios ECC');
  linhas.push('');
  linhas.push('Gerado automaticamente pelo script de auditoria de repositórios.');
  linhas.push(`- Total de repositórios: ${total}`);
  linhas.push(`- Locais: ${locaisCount}`);
  linhas.push(`- Remotos (GitHub): ${remotosCount}`);
  linhas.push(`- Clonados durante esta execução: ${clonados}`);
  linhas.push(`- Sem CLAUDE.md: ${semClaudeMd}`);
  linhas.push(`- Sem skills/: ${semSkills}`);
  linhas.push('');
  linhas.push('## Tabela resumo');
  linhas.push('');
  linhas.push('| Repositório | Tipo | agents/ | skills/ | commands/ | hooks/ | CLAUDE.md | Divergências |');
  linhas.push('|---|---|---|---|---|---|---|---|');

  for (const item of inventario) {
    const check = v => (v ? '✓' : '✗');
    const div = item.divergencias && item.divergencias.length > 0
      ? item.divergencias.join('; ')
      : '—';
    linhas.push(
      `| ${item.nome} | ${item.tipo} | ${check(item.agents)} | ${check(item.skills)} | ${check(item.commands)} | ${check(item.hooks)} | ${check(item.temClaudeMd)} | ${div} |`
    );
  }

  linhas.push('');
  linhas.push('## Detalhes por repositório');
  linhas.push('');

  for (const item of inventario) {
    linhas.push(`### ${item.nome}`);
    linhas.push('');
    linhas.push(`- Caminho: ${item.caminho || 'não clonado localmente'}`);
    linhas.push(`- Tipo: ${item.tipo}`);
    linhas.push(`- agents/: ${check(item.agents)}`);
    linhas.push(`- skills/: ${check(item.skills)}`);
    linhas.push(`- commands/: ${check(item.commands)}`);
    linhas.push(`- hooks/: ${check(item.hooks)}`);
    linhas.push(`- CLAUDE.md: ${check(item.temClaudeMd)}`);
    if (item.divergencias && item.divergencias.length > 0) {
      linhas.push('- Divergências:');
      for (const d of item.divergencias) {
        linhas.push(`  - ${d}`);
      }
    } else {
      linhas.push('- Divergências: nenhuma');
    }
    linhas.push('');
  }

  return linhas.join('\n');
}

module.exports = {
  detectarEstruturaECC,
  compararLocaisRemotos,
  detectarDivergencias,
  gerarRelatorioMarkdown
};
