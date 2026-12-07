'use strict';

const id = value => typeof value === 'string' && /^[a-zA-Z0-9_.:@-]{1,128}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validFile(file) {
  if (!record(file) || typeof file.path !== 'string' || file.path.length > 512) return false;
  const parts = file.path.split('/');
  if (/[\\\x00-\x1f]/.test(file.path) || parts.some(part =>
    !part || part === '.' || part === '..' || part in Object.prototype)) return false;
  if (file.weight !== undefined && !(typeof file.weight === 'number' && file.weight > 0 && file.weight <= 1)) return false;
  return file.lines === undefined || (Array.isArray(file.lines) && file.lines.length <= 128 &&
    file.lines.every(r => Array.isArray(r) && r.length === 2 && positive(r[0]) && positive(r[1]) && r[1] >= r[0]));
}

function validAgents(agents) {
  return Array.isArray(agents) && agents.length <= 32 &&
    agents.every(a => record(a) && id(a.agentId) && Array.isArray(a.files) && a.files.length <= 128 &&
      a.files.every(validFile) && (a.startedAt == null ||
      (typeof a.startedAt === 'string' && Number.isFinite(Date.parse(a.startedAt))))) &&
    new Set(agents.map(a => a.agentId)).size === agents.length;
}

module.exports = { id, positive, record, validAgents };
