'use strict';

// Neighbor skills: skills the host has installed from somewhere other than ECC.
// ECC never loads their bodies as context or interprets their instructions.
// Discovery reads bounded files to extract frontmatter. Their names and
// descriptions are matched against the task so the ones that also fit can be
// listed as companions next to ECC's own selection, which they never change.
// The host can then use ECC's skill and the user's other skills together. The
// list is an explicit, digest-bound input: resolution never scans the machine,
// so the same input gives the same result everywhere. Discovery is a separate,
// read-only step that writes a snapshot.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('js-yaml');
const { scoreExternal, tokenize } = require('./context-retrieval');
const { DEFAULT_REPO_ROOT, digestObject } = require('./context-profile-support');
const { sameFileIdentity } = require('./path-safety');

const SCHEMA = 'ecc.context-neighbors.v1';
// The envelope `ecc profile <command> --json` prints around a successful result.
const OPERATION_SCHEMA = 'ecc.profile-operation.v1';
const MAX_NEIGHBORS = 1024;
const MAX_NAME_BYTES = 128;
const MAX_SOURCE_BYTES = 256;
const MAX_DESCRIPTION_BYTES = 4096;
// Discovery keeps the routing-relevant start of long descriptions.
const DISCOVERED_DESCRIPTION_CHARS = 1024;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
const MAX_FRONTMATTER_CHARS = 16 * 1024;
// Claude Code lists account-synced skills under this prefix.
const SYNCED_PREFIX = 'anthropic-skills:';
// Claude Code skillOverrides values that keep a skill away from the model.
const HIDDEN_OVERRIDES = new Set(['off', 'user-invocable-only']);
// Values Claude Code reads as a set frontmatter flag, quoted or not.
const FLAG_ON = new Set(['1', 'true', 'yes', 'on']);
const MAX_JSON_BYTES = 1024 * 1024;
// Claude Code's global config also holds history, so it can grow much larger.
const MAX_GLOBAL_CONFIG_BYTES = 16 * 1024 * 1024;
const NEIGHBOR_KEYS = new Set(['source', 'name', 'description']);
const SNAPSHOT_KEYS = new Set(['schemaVersion', 'target', 'neighbors', 'neighborsDigest', 'excludedEccCopies',
  'excludedEccPlugins', 'skipped']);
const TARGETS = ['claude', 'codex'];
// C0/C1 controls (tab and line breaks are collapsed instead) and invisible format characters
// (zero-width, bidi, tag characters) and unpaired surrogates are rejected: this text is shown to models.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\p{Cf}|\p{Cs}/u;

function boundedString(value, label, maxBytes, index) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > maxBytes || CONTROL.test(value)) {
    throw new Error(`Neighbor ${index} ${label} must be a non-empty string of at most ${maxBytes} bytes`);
  }
  return value.trim().replace(/\s+/g, ' ');
}

function compareNeighbors(left, right) {
  for (const key of ['source', 'name', 'description']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return 0;
}

/** Validate a neighbor list (an array, or an ecc.context-neighbors.v1 snapshot)
 * and return it canonically ordered and deduplicated with its digest. */
function normalizeNeighbors(value) {
  const snapshot = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (snapshot && (snapshot.schemaVersion !== SCHEMA || !Array.isArray(snapshot.neighbors)
    || Object.keys(snapshot).some(key => !SNAPSHOT_KEYS.has(key)))) {
    throw new Error(`Neighbor skills must be an array or an ${SCHEMA} snapshot`);
  }
  const list = Array.isArray(value) ? value : snapshot ? snapshot.neighbors : null;
  if (!list) throw new Error(`Neighbor skills must be an array or an ${SCHEMA} snapshot`);
  if (list.length > MAX_NEIGHBORS) throw new Error(`Neighbor skills must list at most ${MAX_NEIGHBORS} entries`);
  const normalized = list.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`Neighbor ${index} must be an object`);
    for (const key of Object.keys(item)) if (!NEIGHBOR_KEYS.has(key)) throw new Error(`Unknown neighbor field: ${key}`);
    return { source: item.source === undefined ? 'unspecified' : boundedString(item.source, 'source', MAX_SOURCE_BYTES, index),
      name: boundedString(item.name, 'name', MAX_NAME_BYTES, index),
      description: boundedString(item.description, 'description', MAX_DESCRIPTION_BYTES, index) };
  }).sort(compareNeighbors);
  const neighbors = normalized.filter((item, index) => !index || compareNeighbors(item, normalized[index - 1]) !== 0);
  const neighborsDigest = digestObject(neighbors);
  if (snapshot && snapshot.neighborsDigest !== undefined && snapshot.neighborsDigest !== neighborsDigest) {
    throw new Error('Neighbor snapshot digest does not match its neighbors');
  }
  return { neighbors, neighborsDigest };
}

// Provider skill directories may legitimately be symlinks. Resolve that
// mapping once, then bind type/size checks and all reads to one open file.
// A raced FIFO must not block opening, and a newly substituted final symlink
// must not be followed where the platform supports O_NOFOLLOW.
function readBoundedBytes(file, maxBytes) {
  const canonical = fs.realpathSync(file);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const writeFlags = fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND
    | fs.constants.O_WRONLY | fs.constants.O_RDWR;
  if (flags & writeFlags) throw new Error('Neighbor files require a non-creating, read-only descriptor');
  // Mode does not change existing files. Keep an explicit least-privilege
  // fallback as well as the non-creating flag contract above.
  const fd = fs.openSync(canonical, flags, 0o400);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes)) {
      throw new Error(`Neighbor file must be a regular file of at most ${maxBytes} bytes`);
    }
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, Math.min(64 * 1024, bytes.length - length), null);
      if (count === 0) break;
      length += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const sameFile = stat => stat.isFile() && sameFileIdentity(stat, before)
      && stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
    if (length > maxBytes || BigInt(length) !== before.size || !sameFile(after)
      || fs.realpathSync(file) !== canonical || !sameFile(fs.statSync(canonical, { bigint: true }))) {
      throw new Error('Neighbor file changed while reading');
    }
    return bytes.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

// Decode strictly so malformed metadata cannot turn into replacement text.
// TextDecoder consumes a single leading UTF-8 BOM.
function readBoundedText(file, maxBytes) {
  const bytes = readBoundedBytes(file, maxBytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('Neighbor file must be UTF-8'); }
}

/** Read and validate a neighbor snapshot file written by discovery or by hand. */
function readNeighborSnapshot(file) {
  const absolute = path.resolve(file);
  const text = readBoundedText(absolute, MAX_SNAPSHOT_BYTES);
  if (text.includes('\0')) throw new Error('Neighbor snapshot must be UTF-8 JSON without NUL');
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('Neighbor snapshot must be valid JSON'); }
  // `ecc profile neighbors --json` wraps the snapshot in the CLI's operation
  // envelope; saving that output and passing it back must work as-is.
  if (value && value.schemaVersion === OPERATION_SCHEMA && value.status === 'success' && value.neighbors
    && typeof value.neighbors === 'object' && value.neighbors.schemaVersion === SCHEMA) value = value.neighbors;
  return { schemaVersion: SCHEMA, ...normalizeNeighbors(value) };
}

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'skill';
}

const COMPANION_LIMITATION = 'Companion skills are installed non-ECC skills matched by name and description only, '
  + "scored with ECC's word statistics: a word no ECC skill uses weighs more, so a companion can be listed on vocabulary "
  + 'alone. ECC does not load, read or vouch for them; the host decides whether to use them.';

/** A validated, non-empty neighbor set, or null. No list and an empty list are
 * both null, so the resolver result is unchanged without neighbors. */
function companionInput(neighbors) {
  if (neighbors === null || neighbors === undefined) return null;
  const set = normalizeNeighbors(neighbors);
  return set.neighbors.length ? set : null;
}

// One skill per name and description: copies installed from several sources
// collapse into the first source in canonical order; the rest are alsoIn.
function distinctSkills(neighbors) {
  const bySkill = new Map();
  for (const item of neighbors) {
    const key = `${item.name}\n${item.description}`;
    if (bySkill.has(key)) bySkill.get(key).alsoIn.push(item.source);
    else bySkill.set(key, { ...item, alsoIn: [] });
  }
  return [...bySkill.values()];
}

/** Installed neighbors that also match the query, strongest first, to list
 * beside ECC's own selection. Each neighbor is scored with the ECC index's own
 * statistics, shaped like an ECC entry whose id slug is its name. It is listed
 * when it clears the caller's evidence bar and a matched term is in its name.
 * A companion is marked sameTopicAs ECC's top candidate when one of its
 * matched terms is an anchor term (name or trigger) of that candidate. */
// A companion clears the score and term bar and either shares a word with the
// prompt in its name (anchored), or is the single best-scoring neighbor and
// leads the next one by the auto-admission margin. Specialized skills often
// have names a prompt never uses; the margin keeps that route to one clear
// winner instead of every neighbor with matching description words.
function rankCompanions(index, query, neighbors, { minBm25, minTerms, minAnchorTerms, margin, limit, top = null }) {
  if (!index || !neighbors || !neighbors.length) return [];
  const topAnchors = new Set(top && Array.isArray(top.anchorTerms) ? top.anchorTerms : []);
  const entries = distinctSkills(neighbors).map(skill => ({ id: `skill:${slug(skill.name)}`, name: skill.name,
    description: skill.description, skill, nameTerms: new Set(tokenize(skill.name)) }));
  const scored = scoreExternal(index, query, entries);
  const onBar = candidate => candidate.bm25 >= minBm25 && candidate.matchedTerms.length >= minTerms;
  const anchored = candidate => candidate.matchedTerms.filter(term => candidate.entry.nameTerms.has(term)).length >= minAnchorTerms;
  const clearLead = (candidate, position) => position === 0 && (!scored[1] || candidate.bm25 >= margin * scored[1].bm25);
  return scored
    .filter((candidate, position) => onBar(candidate) && (anchored(candidate) || clearLead(candidate, position)))
    .slice(0, limit)
    .map(({ entry, bm25, matchedTerms }) => ({ name: entry.skill.name, source: entry.skill.source,
      ...(entry.skill.alsoIn.length ? { alsoIn: entry.skill.alsoIn } : {}),
      description: entry.skill.description, bm25, matchedTerms,
      ...(top && matchedTerms.some(term => topAnchors.has(term)) ? { sameTopicAs: top.id } : {}) }));
}

function readBoundedJson(file, maxBytes = MAX_JSON_BYTES) {
  try {
    return JSON.parse(readBoundedText(file, maxBytes));
  } catch {
    return null;
  }
}

function frontmatter(file) {
  const text = readBoundedText(file, MAX_SKILL_FILE_BYTES);
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  // Only name and description are needed; a frontmatter block this large is
  // not a skill header, so it is skipped before YAML parsing.
  if (!match || match[1].length > MAX_FRONTMATTER_CHARS) return null;
  const value = yaml.load(match[1], { schema: yaml.CORE_SCHEMA });
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function skillDirectories(root) {
  try {
    return fs.readdirSync(path.join(root, 'skills'), { withFileTypes: true })
      .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith('.'))
      .map(entry => path.join(root, 'skills', entry.name))
      .sort();
  } catch {
    return [];
  }
}

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// A settings file: empty when missing or blank, null when it cannot be used.
function readSettings(file) {
  try {
    const text = readBoundedText(file, MAX_JSON_BYTES);
    if (!text.trim()) return {};
    const value = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code) ? {} : null;
  }
}

// Claude Code reads project settings from the folder a session starts in, not
// from its parents or the Git root. Each key of a later file wins. Settings an
// organization manages or a session gets as flags are not read.
function claudeSettings(configDir, projectRoot) {
  const user = readSettings(path.join(configDir, 'settings.json'));
  const shared = projectRoot ? readSettings(path.join(projectRoot, 'settings.json')) : {};
  const local = projectRoot ? readSettings(path.join(projectRoot, 'settings.local.json')) : {};
  const values = [user, shared, local];
  const merged = key => values.map(value => value && value[key]).filter(isRecord)
    .reduce((all, value) => ({ ...all, ...value }), {});
  // Only false counts, and Claude Code ignores these keys in shared project settings.
  const syncOff = key => [user, local].some(value => value !== null && value[key] === false);
  return { enabledPlugins: merged('enabledPlugins'), skillOverrides: merged('skillOverrides'),
    syncOff: { skills: syncOff('syncClaudeAiSkills'), plugins: syncOff('syncClaudeAiPlugins') },
    complete: !values.includes(null) };
}

// The folder name Claude Code gives the signed-in account in its synced trees,
// or null when that account is not known. Only the two ids are used.
function claudeAccountFolder(env, home) {
  const config = readBoundedJson(path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'), MAX_GLOBAL_CONFIG_BYTES);
  const account = isRecord(config) && isRecord(config.oauthAccount) ? config.oauthAccount : {};
  const ids = [env.CLAUDE_CODE_ORGANIZATION_UUID ?? account.organizationUuid, account.accountUuid];
  return ids.every(id => typeof id === 'string' && id) ? ids.join('_').toLowerCase() : null;
}

function visibleDirectories(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => entry.name);
  } catch {
    return [];
  }
}

// The live folders of one synced tree, from the manifest beside them. Manifest
// names are only compared with real directory entries, never joined into a path
// themselves. A list or entry that cannot be used is counted as skipped.
function syncedFolders(accountRoot, listKey) {
  const manifest = readBoundedJson(path.join(accountRoot, 'manifest.json'));
  if (!isRecord(manifest) || !Array.isArray(manifest[listKey])) return { folders: [], skipped: 1 };
  const present = new Set(visibleDirectories(accountRoot));
  const wanted = manifest[listKey].map(entry => {
    if (!isRecord(entry) || typeof entry.name !== 'string') return null;
    if (entry.generation === undefined) return entry.name;
    return Number.isSafeInteger(entry.generation) && entry.generation > 0 ? `${entry.name}~g${entry.generation}` : null;
  });
  const folders = [...new Set(wanted.filter(name => present.has(name)))].sort();
  return { folders: folders.map(name => path.join(accountRoot, name)), skipped: wanted.filter(name => !present.has(name)).length };
}

// Skills and plugins Claude Code syncs from the user's account. Folders of other
// accounts can stay behind, and one account's skills must not appear in
// another's snapshot, so only the signed-in account's folder is read. Without
// one (null), nothing is read and each account folder counts as skipped.
function claudeSyncedRoots(configDir, { enabledPlugins, syncOff }, eccPluginName, accountFolder) {
  const found = { roots: [], excludedEccPlugins: 0, skipped: 0 };
  const trees = { skills: path.join(configDir, 'skills', 'synced'), plugins: path.join(configDir, 'plugins', 'synced') };
  const accounts = { skills: syncOff.skills ? [] : visibleDirectories(trees.skills),
    plugins: syncOff.plugins ? [] : visibleDirectories(trees.plugins) };
  if (accountFolder === null) return { ...found, skipped: new Set([...accounts.skills, ...accounts.plugins]).size };
  for (const account of accounts.skills.filter(name => name === accountFolder)) {
    const { folders, skipped } = syncedFolders(path.join(trees.skills, account), 'skills');
    // An override of the full name, as Claude Code's skills menu saves it, comes first.
    found.roots.push({ source: 'claude:anthropic-skills', directories: folders, overridePrefixes: [SYNCED_PREFIX, ''] });
    found.skipped += skipped;
  }
  for (const account of accounts.plugins.filter(name => name === accountFolder)) {
    const { folders, skipped } = syncedFolders(path.join(trees.plugins, account), 'plugins');
    found.skipped += skipped;
    for (const root of folders) {
      const plugin = readBoundedJson(path.join(root, '.claude-plugin', 'plugin.json'));
      const name = plugin && typeof plugin.name === 'string' ? plugin.name : '';
      const source = `claude:plugin:${name}@synced`;
      if (!name || Buffer.byteLength(source) > MAX_SOURCE_BYTES || CONTROL.test(source)) {
        found.skipped += 1;
        continue;
      }
      // Unlike installed plugins, synced ones are on without a settings entry.
      const setting = enabledPlugins[`${name}@synced`];
      if (setting === undefined ? plugin.defaultEnabled === false : setting === false) continue;
      if (eccPluginName && name === eccPluginName) found.excludedEccPlugins += 1;
      else found.roots.push({ source, root });
    }
  }
  return found;
}

function claudeSkillRoots(configDir, settings, eccPluginName, accountFolder) {
  const enabled = settings.enabledPlugins;
  const roots = [{ source: 'claude:user', root: configDir, overridePrefixes: [''] }];
  let excludedEccPlugins = 0;
  const installed = readBoundedJson(path.join(configDir, 'plugins', 'installed_plugins.json'));
  const plugins = installed && typeof installed.plugins === 'object' && installed.plugins ? installed.plugins : {};
  for (const key of Object.keys(plugins).sort()) {
    if (enabled[key] !== true || !Array.isArray(plugins[key])) continue;
    const record = plugins[key].find(item => item && (item.scope === undefined || item.scope === 'user')
      && typeof item.installPath === 'string' && path.isAbsolute(item.installPath));
    if (!record) continue;
    const manifest = readBoundedJson(path.join(record.installPath, '.claude-plugin', 'plugin.json'));
    if (eccPluginName && manifest && manifest.name === eccPluginName) {
      excludedEccPlugins += 1;
      continue;
    }
    const source = `claude:plugin:${key}`;
    // A plugin key that cannot be a valid source label is skipped, not fatal.
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES || CONTROL.test(source)) continue;
    roots.push({ source, root: record.installPath });
  }
  const synced = claudeSyncedRoots(configDir, settings, eccPluginName, accountFolder);
  return { roots: [...roots, ...synced.roots], excludedEccPlugins: excludedEccPlugins + synced.excludedEccPlugins, skipped: synced.skipped };
}

const comparable = text => String(text || '').trim().replace(/\s+/g, ' ');

// A skill without a name is listed by its folder's. When that is blank too, its
// frontmatter is unusable (null): one blank name would get the whole list rejected.
const withVisibleName = (meta, directory) =>
  ((typeof meta?.name === 'string' && meta.name.trim()) || path.basename(directory).trim() ? meta : null);

// One skill directory: a neighbor summary, an installed ECC copy, a skipped
// (unreadable or incomplete) skill, or no SKILL.md at all. With modelInvocable,
// also a hidden skill: one its author reserves for the user.
function readSkillSummary(directory, eccCopies, { modelInvocable = false } = {}) {
  const file = path.join(directory, 'SKILL.md');
  let meta;
  try {
    meta = frontmatter(file);
    const flag = modelInvocable && meta ? meta['disable-model-invocation'] : undefined;
    // A list or map never sets the flag, and text built from nested YAML aliases can exhaust memory.
    if (typeof flag !== 'object' && FLAG_ON.has(String(flag).trim().toLowerCase())) return { kind: 'hidden' };
    meta = withVisibleName(meta, directory);
  } catch (error) {
    if (error.code === 'ENOENT') return { kind: 'missing' };
    meta = null;
  }
  const declaredName = meta && typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : null;
  if (!meta || typeof meta.description !== 'string' || CONTROL.test(meta.description)
    || (typeof meta.name === 'string' && CONTROL.test(meta.name))) return { kind: 'skipped', declaredName };
  const name = declaredName || path.basename(directory);
  const description = comparable(meta.description);
  if (!description || Buffer.byteLength(name) > MAX_NAME_BYTES || CONTROL.test(name)) return { kind: 'skipped', declaredName };
  if (eccCopies.has(`${comparable(name)}\n${description}`)) return { kind: 'ecc', declaredName };
  // Keep the existing UTF-16 budget, backing up when the cut bisects a pair.
  const preview = description.slice(0, DISCOVERED_DESCRIPTION_CHARS).replace(/[\uD800-\uDBFF]$/, '');
  return { kind: 'neighbor', declaredName, skill: { name, description: preview } };
}

// Callers that must attribute a skill need its folder and frontmatter name too.
function classifySkillDirectory(directory, eccCopies) {
  const { declaredName = null, ...found } = readSkillSummary(directory, eccCopies);
  return { ...found, folder: path.basename(directory), declaredName };
}

// A copy of an ECC skill is recognised by its registry name and description.
function eccCopyKeys(registry) {
  return new Set(registry.entries.map(entry => `${comparable(entry.name)}\n${comparable(entry.description)}`));
}

function sameSkillsDirectory(left, right) {
  if (path.resolve(left) === path.resolve(right)) return true;
  try {
    return fs.realpathSync(path.join(left, 'skills')) === fs.realpathSync(path.join(right, 'skills'));
  } catch {
    // Either root may be absent. Discovery still visits the available one.
    return false;
  }
}

// Skill roots to read for one target, in source order.
function discoveryRoots({ target, env, home, projectDir, eccPluginName }) {
  if (target !== 'claude') {
    return { roots: [{ source: 'codex:user', root: env.CODEX_HOME || path.join(home, '.codex') }],
      excludedEccPlugins: 0, skipped: 0, skillOverrides: {} };
  }
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const projectRoot = projectDir && path.join(projectDir, '.claude');
  const settings = claudeSettings(configDir, projectRoot);
  // Synced skills and plugins are on by default, and a settings file that cannot
  // be used may turn some off, so then none is read.
  const accountFolder = settings.complete ? claudeAccountFolder(env, home) : null;
  const discovery = { ...claudeSkillRoots(configDir, settings, eccPluginName, accountFolder), skillOverrides: settings.skillOverrides };
  // Run from the home directory, the project folder is the user folder: read it once.
  if (projectRoot && !sameSkillsDirectory(projectRoot, configDir)) {
    return { ...discovery, roots: [...discovery.roots, { source: 'claude:project', root: projectRoot, overridePrefixes: [''] }] };
  }
  return discovery;
}

// The skill directories of one root, without those an override hides. Claude Code
// matches overrides by folder name and ignores them for plugins.
function listedDirectories({ root, directories = skillDirectories(root), overridePrefixes = [] }, skillOverrides) {
  return directories.filter(directory => {
    const key = overridePrefixes.map(prefix => prefix + path.basename(directory)).find(name => Object.hasOwn(skillOverrides, name));
    return key === undefined || !HIDDEN_OVERRIDES.has(skillOverrides[key]);
  });
}

/** Read-only discovery of the skills a provider home exposes besides ECC.
 * Claude: user skills, skills of enabled user-scope plugins, skills and plugins
 * synced from the signed-in account, and, with projectDir, the project's own
 * `.claude/skills` (where teams keep skills specific to their codebase). The
 * project's settings then also decide which plugins and skills are on, and
 * skills hidden from the model are left out; settings managed by an
 * organization are not read. Codex: the Codex home's skills.
 * ECC's own plugin and installed copies of ECC skills (same name and
 * description as the registry) are excluded. */
function discoverNeighborSkills({ repoRoot = DEFAULT_REPO_ROOT, target = 'codex', env = process.env,
  home = os.homedir(), projectDir = null } = {}) {
  if (!TARGETS.includes(target)) throw new Error(`Unsupported neighbor target: ${target}`);
  if (projectDir !== null && (target !== 'claude' || typeof projectDir !== 'string' || !path.isAbsolute(projectDir))) {
    throw new Error('A project directory must be an absolute path and applies to the claude target only');
  }
  const { loadContextRegistry } = require('./context-pack-registry');
  const registry = loadContextRegistry({ repoRoot });
  const eccCopies = eccCopyKeys(registry);
  const eccPlugin = readBoundedJson(path.join(repoRoot, '.claude-plugin', 'plugin.json'));
  const discovery = discoveryRoots({ target, env, home, projectDir, eccPluginName: eccPlugin && eccPlugin.name });
  const neighbors = [];
  const counts = { missing: 0, skipped: discovery.skipped, ecc: 0, hidden: 0 };
  for (const root of discovery.roots) {
    for (const directory of listedDirectories(root, discovery.skillOverrides)) {
      const found = readSkillSummary(directory, eccCopies, { modelInvocable: target === 'claude' });
      if (found.kind !== 'neighbor') {
        counts[found.kind] += 1;
        continue;
      }
      neighbors.push({ source: root.source, ...found.skill });
      if (neighbors.length > MAX_NEIGHBORS) throw new Error(`Discovered more than ${MAX_NEIGHBORS} neighbor skills`);
    }
  }
  const excludedEccCopies = counts.ecc;
  const skipped = counts.skipped;
  const normalized = normalizeNeighbors(neighbors);
  return { schemaVersion: SCHEMA, target, neighbors: normalized.neighbors, neighborsDigest: normalized.neighborsDigest,
    excludedEccCopies, excludedEccPlugins: discovery.excludedEccPlugins, skipped };
}

module.exports = { COMPANION_LIMITATION, SCHEMA, classifySkillDirectory, companionInput, discoverNeighborSkills, eccCopyKeys,
  normalizeNeighbors, rankCompanions, readNeighborSnapshot };
