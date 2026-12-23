'use strict';

// Projects the stored ECC context profile into Claude Code's per-project
// `skillOverrides`: routed and excluded ECC skills installed in a skills folder
// are listed by name only, so they stay invocable without costing description
// tokens. A key is only ever written for skills that are provably ECC's.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const io = require('./context-profile-store-fs');
const { planContextCarrier } = require('./context-carriers');
const { classifySkillDirectory, eccCopyKeys } = require('./context-neighbors');
const { loadContextRegistry } = require('./context-pack-registry');
const { getStoreStatus } = require('./context-profile-store');
const { DEFAULT_REPO_ROOT } = require('./context-profile-support');
const claudeHome = require('./install-targets/claude-home');
const { readSettings } = require('./install/claude-settings');
const { assertWithinTrustedRoot } = require('./path-safety');

const KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LIMITATIONS = Object.freeze([
  'Plugin skills are unaffected: Claude Code applies skillOverrides only to skills in a skills folder.',
  'Claude Code reads the change when a new session starts.',
  'Remove restores the settings content ECC changed, not the original file formatting.',
]);

function settingsTarget(projectDir) {
  // The native form also settles the drive-letter case on Windows, so one
  // project has one receipt however its path was typed.
  const project = fs.realpathSync.native(projectDir);
  if (!fs.statSync(project).isDirectory()) throw new Error(`Project is not a directory: ${projectDir}`);
  const claudeDir = path.join(project, '.claude');
  assertWithinTrustedRoot(claudeDir, project, 'write settings');
  const settingsPath = path.join(claudeDir, 'settings.local.json');
  if (fs.lstatSync(settingsPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to change symlinked settings: ${settingsPath}`);
  }
  return { project, settingsPath };
}

function folderIdentity(folder) {
  try { return fs.realpathSync.native(folder); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.resolve(folder);
  }
}

// The user folder and the project's own. In the home directory they are one.
function skillFolders(project, env, homeDir) {
  const user = path.join(claudeHome.resolveRoot({ env, homeDir }), 'skills');
  const local = path.join(project, '.claude', 'skills');
  return folderIdentity(user) === folderIdentity(local) ? [user] : [user, local];
}

function installedSkills(folder, eccCopies) {
  let entries;
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith('.'))
    .map(entry => classifySkillDirectory(path.join(folder, entry.name), eccCopies))
    .filter(skill => skill.kind !== 'missing');
}

// An override key is a name, so it reaches every skill of that name. A skill is
// "same-named" when its folder or declared name matches (an unreadable one is
// known by its folder), and an ECC copy only when it keeps the registry
// description under a folder and frontmatter name equal to the registry name.
// Per routed or excluded entry, the first match wins:
//   conflict            an ECC copy and another same-named skill both exist
//   descriptionDiffers  same-named skills exist, none of them an ECC copy
//   absent              nothing of that name is installed
function ownedKeys(entries, found) {
  const keys = [];
  const counts = { conflict: 0, descriptionDiffers: 0, absent: 0 };
  for (const { name } of entries) {
    const same = found.filter(skill => skill.folder === name || skill.declaredName === name);
    const copies = same.filter(skill => skill.kind === 'ecc' && skill.folder === name && skill.declaredName === name);
    if (!same.length) counts.absent += 1;
    else if (copies.length === same.length && KEY.test(name)) keys.push(name);
    else if (copies.length) counts.conflict += 1;
    else counts.descriptionDiffers += 1;
  }
  return { keys: keys.sort(), counts };
}

// The stored selection, recompiled from current sources as the routing index does.
function storedSelection(stateRoot, repoRoot) {
  const status = getStoreStatus({ stateRoot });
  if (status.recoveryRequired) {
    throw new Error(`The managed store needs recovery; run ecc profile recover --state-root ${stateRoot} first`);
  }
  if (!status.configured || status.target !== 'claude') {
    throw new Error(`Listing needs a stored Claude profile; set one with ecc profile set lean --target claude --state-root ${stateRoot}`);
  }
  const carrier = planContextCarrier({ repoRoot, profileId: status.profileId, target: status.target,
    selectionMode: status.selectionMode, include: status.include, exclude: status.exclude });
  const registry = loadContextRegistry({ repoRoot });
  if (registry.registryDigest !== carrier.registryDigest) throw new Error('Skill sources changed while reading; run it again');
  const unlisted = new Set([...carrier.routedIds, ...carrier.excludedIds]);
  return { registry, profileId: status.profileId, carrierDigest: carrier.carrierDigest,
    stale: carrier.carrierDigest !== status.carrierDigest, entries: registry.entries.filter(entry => unlisted.has(entry.id)) };
}

function currentOverrides(settings, settingsPath) {
  if (!Object.hasOwn(settings, 'skillOverrides')) return {};
  const overrides = settings.skillOverrides;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error(`Refusing to change ${settingsPath}: "skillOverrides" is not a JSON object`);
  }
  return overrides;
}

/** Plan (and, unless `dryRun`, apply or remove) the listing projection. */
function projectListing({ stateRoot, projectDir, dryRun = false, repoRoot = DEFAULT_REPO_ROOT,
  env = process.env, homeDir = os.homedir() } = {}) {
  const { project, settingsPath } = settingsTarget(projectDir);
  const selection = storedSelection(stateRoot, repoRoot);
  if (selection.stale && !dryRun) {
    throw new Error('Stored profile source is stale; set the current generation before applying the listing');
  }
  const folders = skillFolders(project, env, homeDir);
  const eccCopies = eccCopyKeys(selection.registry);
  const found = folders.flatMap(folder => installedSkills(folder, eccCopies));
  if (!found.some(skill => skill.kind === 'ecc')) {
    throw new Error(`No ECC skill copy found in ${folders.join(' or ')}. `
      + 'Claude Code ignores skillOverrides for plugin skills, so a plugin install cannot be narrowed this way.');
  }
  const { keys, counts } = ownedKeys(selection.entries, found);
  const overrides = currentOverrides(readSettings(settingsPath), settingsPath);
  const receiptPath = path.join(stateRoot, 'listing-projections', `${io.hash(settingsPath)}.json`);
  if (!dryRun) throw new Error('Applying the listing is not implemented yet');
  return { status: 'proposed', settingsPath, receiptPath, add: keys.filter(key => !Object.hasOwn(overrides, key)),
    remove: [], kept: keys.filter(key => Object.hasOwn(overrides, key)), ...counts, stale: selection.stale,
    limitations: [...LIMITATIONS] };
}

module.exports = { projectListing };
