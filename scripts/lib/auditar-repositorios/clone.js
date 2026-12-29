'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

/**
 * Clona um repositório remoto para um destino local, apenas se o destino
 * ainda não existir. Apenas leitura no repositório remoto; escrita apenas
 * na pasta de destino (nova pasta criada).
 *
 * @param {object} remoto - { nome, url }
 * @param {string} destino - Caminho completo da pasta de destino
 * @param {object} opts - { exec } onde exec(comando) executa o comando
 * @returns {boolean} true se clonou, false se já existia
 */
function clonarRemoto(remoto, destino, opts = {}) {
  const exec = opts.exec || ((cmd) => execSync(cmd, { encoding: 'utf8' }));

  if (fs.existsSync(destino)) {
    return false;
  }

  fs.mkdirSync(path.dirname(destino), { recursive: true });
  exec(`git clone "${remoto.url}" "${destino}"`);
  fs.mkdirSync(destino, { recursive: true });
  return true;
}

module.exports = {
  clonarRemoto
};
