'use strict';

const { execSync } = require('child_process');

/**
 * Lista repositórios remotos do GitHub para uma lista de donos (usuários ou
 * organizações). Usa `gh api` para consultar a API do GitHub.
 *
 * Apenas leitura; não clona, não escreve nada.
 *
 * @param {string[]} donos - Lista de usuários ou organizações do GitHub
 * @param {object} opts - { exec } onde exec(comando) retorna stdout do comando
 * @returns {Array<{nome: string, dono: string, privado: boolean, branchPadrao: string, url: string}>}
 */
function listarRemotos(donos, opts = {}) {
  const execRaw = opts.exec || ((cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
  const exec = (cmd) => {
    const resultado = execRaw(cmd);
    return typeof resultado === 'string' ? resultado : (resultado.stdout || '');
  };

  const vistos = new Set();
  const resultados = [];

  const processarPayload = (dono, payload) => {
    try {
      const repos = JSON.parse(payload);
      for (const repo of repos) {
        if (vistos.has(repo.name)) continue;
        vistos.add(repo.name);
        resultados.push({
          nome: repo.name,
          dono,
          privado: Boolean(repo.private),
          branchPadrao: repo.default_branch || 'main',
          url: repo.html_url ? repo.html_url.replace(/\/$/, '') + '.git' : `https://github.com/${dono}/${repo.name}.git`
        });
      }
    } catch {
      // payload inválido: ignora este dono/endpoint
    }
  };

  for (const dono of donos) {
    // Para cada dono, tenta como usuário e como organização.
    // Um deles vai retornar dados; o outro falhará silenciosamente.
    for (const endpoint of [`user/repos`, `orgs/${dono}/repos`]) {
      try {
        const payload = exec(`gh api "${endpoint}" --paginate`);
        processarPayload(dono, payload);
      } catch {
        // endpoint não existe, sem permissão ou dono não é desse tipo: ignora
      }
    }
  }

  return resultados;
}

module.exports = {
  listarRemotos
};
