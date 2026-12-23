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
const { getStoreStatus, ownership } = require('./context-profile-store');
const { DEFAULT_REPO_ROOT, stableStringify } = require('./context-profile-support');
const claudeHome = require('./install-targets/claude-home');
const { parseSettings, readSettings, runWithSettingsLock, updateSettingsAtomic } = require('./install/claude-settings');
const { assertWithinTrustedRoot } = require('./path-safety');

const SCHEMA = 'ecc.context-listing-projection.v1';
const RECEIPT_KEYS = ['carrierDigest', 'createdSettingsFile', 'keys', 'profileId', 'schemaVersion', 'settingsPath'];
const NAME_ONLY = 'name-only';
const DIGEST = /^[a-f0-9]{64}$/;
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

// The receipt is what lets ECC take a key back, so a damaged one stops the
// command instead of reading as "ECC owns nothing".
function readReceipt(receiptPath, settingsPath) {
  if (!io.inspect(path.dirname(receiptPath), true).stat || !io.inspect(receiptPath, true).stat) return null;
  const invalid = () => new Error(`Listing receipt integrity mismatch: ${receiptPath}`);
  let receipt;
  try { receipt = io.readJson(receiptPath); } catch { throw invalid(); }
  if (!receipt || typeof receipt !== 'object' || stableStringify(Object.keys(receipt).sort()) !== stableStringify(RECEIPT_KEYS)
    || receipt.schemaVersion !== SCHEMA || receipt.settingsPath !== settingsPath
    || !Array.isArray(receipt.keys) || !receipt.keys.every(key => typeof key === 'string' && KEY.test(key))
    || typeof receipt.createdSettingsFile !== 'boolean' || typeof receipt.profileId !== 'string'
    || typeof receipt.carrierDigest !== 'string' || !DIGEST.test(receipt.carrierDigest)) throw invalid();
  return receipt;
}

function writeReceipt(receiptPath, receipt) {
  io.mkdir(path.dirname(receiptPath));
  io.atomicJson(receiptPath, receipt);
}

// Compares the keys ECC owns with the keys it wants. Only a value that is still
// ECC's own `name-only` is ever removed; anything else belongs to the user.
function reconcile(owned, desired, overrides) {
  const next = { ...overrides };
  const add = [];
  const remove = [];
  const kept = [];
  const keys = [];
  for (const key of owned) {
    if (desired.includes(key) || !Object.hasOwn(overrides, key)) continue;
    if (overrides[key] === NAME_ONLY) { delete next[key]; remove.push(key); }
    else kept.push(key);
  }
  for (const key of desired) {
    // A wanted key that is missing is added even when the receipt already lists
    // it: that is how an apply stopped after its intent receipt recovers.
    if (!Object.hasOwn(overrides, key)) { next[key] = NAME_ONLY; add.push(key); keys.push(key); }
    else if (owned.includes(key) && overrides[key] === NAME_ONLY) keys.push(key);
    else kept.push(key);
  }
  return { next, add, remove: remove.sort(), kept: kept.sort(), keys };
}

function withOverrides(settings, outcome) {
  const next = { ...settings };
  if (Object.keys(outcome.next).length) next.skillOverrides = outcome.next;
  else if (outcome.remove.length) delete next.skillOverrides;
  return next;
}

function removeEmptySettings(settingsPath) {
  const contents = () => {
    try { return fs.readFileSync(settingsPath, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  };
  const before = contents();
  if (before === null || Object.keys(parseSettings(before, settingsPath)).length) return;
  // The settings lock only holds off ECC writers, so look again before deleting.
  if (contents() === before) fs.unlinkSync(settingsPath);
}

// Order matters for crashes: the intent receipt names every key that may be in
// the settings before they are written, and the final one narrows it afterwards.
function applyListing({ projectDir, settingsPath, receiptPath, desired, selection, checkpoint }) {
  const evaluate = (receipt, settings) => reconcile(receipt?.keys || [], desired, currentOverrides(settings, settingsPath));
  const changes = (receipt, outcome) => outcome.add.length > 0 || outcome.remove.length > 0
    || stableStringify(receipt?.keys || []) !== stableStringify(outcome.keys);
  const receipt = readReceipt(receiptPath, settingsPath);
  const planned = evaluate(receipt, readSettings(settingsPath));
  // Nothing to change means no lock either: acquiring it creates `.claude`.
  if (!changes(receipt, planned)) return planned;
  return runWithSettingsLock(settingsPath, () => {
    settingsTarget(projectDir);
    const current = readReceipt(receiptPath, settingsPath);
    let outcome = evaluate(current, readSettings(settingsPath));
    if (!changes(current, outcome)) return outcome;
    let createdSettingsFile = current?.createdSettingsFile || false;
    const record = keys => ({ schemaVersion: SCHEMA, settingsPath, keys, createdSettingsFile,
      carrierDigest: selection.carrierDigest, profileId: selection.profileId });
    if (outcome.add.length || outcome.remove.length) {
      // May be retried on a concurrent edit, so always start from `current`.
      updateSettingsAtomic(settingsPath, settings => {
        createdSettingsFile = Boolean(current?.createdSettingsFile) || !fs.existsSync(settingsPath);
        outcome = evaluate(current, settings);
        return { settings: withOverrides(settings, outcome) };
      }, { lockHeld: true, beforeCommit() {
        writeReceipt(receiptPath, record([...new Set([...(current?.keys || []), ...outcome.add])].sort()));
        checkpoint('intent-written');
      } });
      checkpoint('settings-written');
    }
    writeReceipt(receiptPath, record(outcome.keys));
    return outcome;
  });
}

// Needs only the receipt, so a stale or broken profile can still be undone.
function removeListing({ projectDir, settingsPath, receiptPath, dryRun, checkpoint }) {
  const evaluate = (receipt, settings) => reconcile(receipt.keys, [], currentOverrides(settings, settingsPath));
  const nothing = { add: [], remove: [], kept: [] };
  const receipt = readReceipt(receiptPath, settingsPath);
  if (!receipt) return { status: dryRun ? 'proposed' : 'unchanged', ...nothing };
  const planned = evaluate(receipt, readSettings(settingsPath));
  if (dryRun) return { status: 'proposed', ...planned };
  return runWithSettingsLock(settingsPath, () => {
    settingsTarget(projectDir);
    const current = readReceipt(receiptPath, settingsPath);
    if (!current) return { status: 'unchanged', ...nothing };
    let outcome = evaluate(current, readSettings(settingsPath));
    if (outcome.remove.length) {
      updateSettingsAtomic(settingsPath, settings => {
        outcome = evaluate(current, settings);
        return { settings: withOverrides(settings, outcome) };
      }, { lockHeld: true });
      checkpoint('settings-written');
    }
    if (current.createdSettingsFile) removeEmptySettings(settingsPath);
    fs.unlinkSync(receiptPath);
    io.syncDirectory(path.dirname(receiptPath));
    return { status: 'removed', ...outcome };
  });
}

/** Apply the stored profile to a project's skill listing, or take it back.
 * `dryRun` reports what would change and writes nothing. */
function projectListing({ stateRoot, projectDir, remove = false, dryRun = false, repoRoot = DEFAULT_REPO_ROOT,
  env = process.env, homeDir = os.homedir(), onCheckpoint = () => {} } = {}) {
  const { project, settingsPath } = settingsTarget(projectDir);
  const receiptPath = path.join(stateRoot, 'listing-projections', `${io.hash(settingsPath)}.json`);
  const target = { projectDir, settingsPath, receiptPath, checkpoint: onCheckpoint };
  const report = ({ status, add, remove: removed, kept }, counts, stale) => ({ status, settingsPath, receiptPath,
    add, remove: removed, kept, ...counts, stale, limitations: [...LIMITATIONS] });
  if (remove) {
    if (!path.isAbsolute(stateRoot) || !ownership(stateRoot)) throw new Error(`Not an ECC managed store: ${stateRoot}`);
    return report(removeListing({ ...target, dryRun }), { conflict: 0, descriptionDiffers: 0, absent: 0 }, false);
  }
  const selection = storedSelection(stateRoot, repoRoot);
  if (selection.stale && !dryRun) {
    throw new Error('Stored profile source is stale; set the current generation before applying the listing');
  }
  const folders = skillFolders(project, env, homeDir);
  const eccCopies = eccCopyKeys(selection.registry);
  const found = folders.flatMap(folder => installedSkills(folder, eccCopies));
  if (!found.some(skill => skill.kind === 'ecc')) {
    throw new Error(`No ECC skill copy found in ${folders.join(' or ')}. `
      + 'Claude Code ignores skillOverrides for plugin skills, so a plugin install cannot be narrowed this way.'
      + (readReceipt(receiptPath, settingsPath) ? ' Run again with --remove to drop the keys ECC wrote earlier.' : ''));
  }
  const { keys: desired, counts } = ownedKeys(selection.entries, found);
  if (dryRun) {
    const receipt = readReceipt(receiptPath, settingsPath);
    const planned = reconcile(receipt?.keys || [], desired, currentOverrides(readSettings(settingsPath), settingsPath));
    return report({ ...planned, status: 'proposed' }, counts, selection.stale);
  }
  const outcome = applyListing({ ...target, desired, selection });
  const status = outcome.add.length || outcome.remove.length ? 'applied' : 'unchanged';
  return report({ ...outcome, status }, counts, selection.stale);
}

module.exports = { projectListing };
