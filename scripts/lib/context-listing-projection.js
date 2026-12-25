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
const RECEIPT_KEYS = ['carrierDigest', 'createdClaudeDir', 'createdOverrides', 'createdSettingsFile', 'keys', 'profileId', 'schemaVersion', 'settingsPath'];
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
  if (fs.lstatSync(claudeDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to change settings behind a symlink: ${claudeDir}`);
  }
  const settingsPath = path.join(claudeDir, 'settings.local.json');
  if (fs.lstatSync(settingsPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to change symlinked settings: ${settingsPath}`);
  }
  return { project, settingsPath };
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

// `ecc profile set` takes the store's lock, not the settings one, so the profile
// can move, or be caught halfway, at any point of an apply.
function assertProfileUnchanged(stateRoot, selection) {
  const status = getStoreStatus({ stateRoot });
  if (status.recoveryRequired || status.carrierDigest !== selection.carrierDigest) {
    throw new Error('Stored profile changed while applying the listing; run it again');
  }
}

function currentOverrides(settings, settingsPath) {
  if (!Object.hasOwn(settings, 'skillOverrides')) return {};
  const overrides = settings.skillOverrides;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error(`Nothing changed: "skillOverrides" is not a JSON object in ${settingsPath}`);
  }
  return overrides;
}

// Claude Code merges the settings files key by key and the local one wins, so a
// name-only entry there would list a skill the user turned off in another file.
function overriddenElsewhere(claudeRoot, project) {
  return new Set([claudeRoot, path.join(project, '.claude')].flatMap(folder => {
    const file = path.join(folder, 'settings.json');
    return Object.keys(currentOverrides(readSettings(file), file));
  }));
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
    || ['createdClaudeDir', 'createdOverrides', 'createdSettingsFile'].some(key => typeof receipt[key] !== 'boolean')
    || typeof receipt.profileId !== 'string' || typeof receipt.carrierDigest !== 'string' || !DIGEST.test(receipt.carrierDigest)) throw invalid();
  return receipt;
}

function writeReceipt(receiptPath, receipt) {
  io.mkdir(path.dirname(receiptPath));
  io.atomicJson(receiptPath, receipt);
}

function restoreReceipt(receiptPath, previous) {
  if (previous) return writeReceipt(receiptPath, previous);
  fs.unlinkSync(receiptPath);
  io.syncDirectory(path.dirname(receiptPath));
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

// An empty `skillOverrides` stays only when it was there before ECC and still is.
function withOverrides(settings, outcome, createdOverrides) {
  const next = { ...settings, skillOverrides: outcome.next };
  const keepEmpty = !createdOverrides && Object.hasOwn(settings, 'skillOverrides');
  if (!keepEmpty && !Object.keys(outcome.next).length) delete next.skillOverrides;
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

function removeEmptyFolder(folder) {
  // Tidying only: a folder that is in use, not empty or already gone stays as it is.
  try { fs.rmdirSync(folder); } catch { /* left in place */ }
}

// Taking the lock creates `.claude`; one that ends up unused must not stay.
function withLock({ settingsPath, checkpoint }, callback) {
  const claudeDir = path.dirname(settingsPath);
  const createdClaudeDir = !fs.existsSync(claudeDir);
  checkpoint('planned');
  try { return runWithSettingsLock(settingsPath, () => callback(createdClaudeDir)); }
  finally { if (createdClaudeDir) removeEmptyFolder(claudeDir); }
}

// Order matters for crashes: the intent receipt names every key that may be in
// the settings before they are written, and the final one narrows it afterwards.
// `evaluate` reads the skills and the other settings files each time it runs.
function applyListing(target, { evaluate, selection }) {
  const { projectDir, settingsPath, receiptPath, stateRoot, checkpoint } = target;
  const changes = (receipt, outcome) => outcome.add.length > 0 || outcome.remove.length > 0
    || stableStringify(receipt?.keys || []) !== stableStringify(outcome.keys);
  const receipt = readReceipt(receiptPath, settingsPath);
  const planned = evaluate(receipt, readSettings(settingsPath));
  if (!changes(receipt, planned)) return planned;
  return withLock(target, createdFolder => {
    settingsTarget(projectDir);
    assertProfileUnchanged(stateRoot, selection);
    const current = readReceipt(receiptPath, settingsPath);
    let outcome = evaluate(current, readSettings(settingsPath));
    if (!changes(current, outcome)) return outcome;
    let createdSettingsFile = current?.createdSettingsFile || false;
    let createdOverrides = current?.createdOverrides || false;
    const createdClaudeDir = current?.createdClaudeDir || createdFolder;
    const record = keys => ({ schemaVersion: SCHEMA, settingsPath, keys, createdSettingsFile, createdOverrides, createdClaudeDir,
      carrierDigest: selection.carrierDigest, profileId: selection.profileId });
    if (outcome.add.length || outcome.remove.length) {
      // May be retried on a concurrent edit, so always start from `current`.
      updateSettingsAtomic(settingsPath, settings => {
        createdSettingsFile = Boolean(current?.createdSettingsFile) || !fs.existsSync(settingsPath);
        createdOverrides = Boolean(current?.createdOverrides) || !Object.hasOwn(settings, 'skillOverrides');
        outcome = evaluate(current, settings);
        return { settings: withOverrides(settings, outcome, createdOverrides) };
      }, { lockHeld: true, beforeCommit() {
        writeReceipt(receiptPath, record([...new Set([...(current?.keys || []), ...outcome.add])].sort()));
        checkpoint('intent-written');
        // Last look before the write. A profile set after this needs another apply, as always.
        try { assertProfileUnchanged(stateRoot, selection); }
        catch (error) {
          // Nothing was written, so the intent receipt would claim too much.
          restoreReceipt(receiptPath, current);
          throw error;
        }
      } });
      checkpoint('settings-written');
    }
    writeReceipt(receiptPath, record(outcome.keys));
    return outcome;
  });
}

// Needs only the receipt, so a stale or broken profile can still be undone.
function removeListing(target, dryRun) {
  const { projectDir, settingsPath, receiptPath, checkpoint } = target;
  const evaluate = (receipt, settings) => reconcile(receipt.keys, [], currentOverrides(settings, settingsPath));
  // Without a receipt nothing proves whose the name-only keys are: a moved
  // project, another state root, or the user's own. Leave them, but say so.
  const withoutReceipt = () => {
    const overrides = currentOverrides(readSettings(settingsPath), settingsPath);
    const kept = Object.keys(overrides).filter(key => overrides[key] === NAME_ONLY).sort();
    const status = dryRun ? 'proposed' : 'unchanged';
    return { status: kept.length ? 'no-receipt' : status, add: [], remove: [], kept };
  };
  const receipt = readReceipt(receiptPath, settingsPath);
  if (!receipt) return withoutReceipt();
  const planned = evaluate(receipt, readSettings(settingsPath));
  if (dryRun) return { status: 'proposed', ...planned };
  let createdClaudeDir = false;
  const outcome = withLock(target, () => {
    settingsTarget(projectDir);
    const current = readReceipt(receiptPath, settingsPath);
    if (!current) return withoutReceipt();
    let outcome = evaluate(current, readSettings(settingsPath));
    if (outcome.remove.length) {
      updateSettingsAtomic(settingsPath, settings => {
        outcome = evaluate(current, settings);
        return { settings: withOverrides(settings, outcome, current.createdOverrides) };
      }, { lockHeld: true });
      checkpoint('settings-written');
    }
    if (current.createdSettingsFile) removeEmptySettings(settingsPath);
    fs.unlinkSync(receiptPath);
    io.syncDirectory(path.dirname(receiptPath));
    createdClaudeDir = current.createdClaudeDir;
    return { status: 'removed', ...outcome };
  });
  // Only now: the lock lives in that folder.
  if (createdClaudeDir) removeEmptyFolder(path.dirname(settingsPath));
  return outcome;
}

function requireEccCopies(found, registry, folders, hasReceipt) {
  if (found.some(skill => skill.kind === 'ecc')) return;
  const names = new Set(registry.entries.map(entry => entry.name));
  const differing = new Set(found.flatMap(skill => [skill.folder, skill.declaredName]).filter(name => names.has(name)));
  throw new Error(`No ECC skill copy found in ${folders.join(' or ')}. `
    + (differing.size
      ? `Skills with an ECC name but another description: ${differing.size}, so they were edited or come from another ECC version. `
        + 'Install the skills from this ECC version, or run the command from the version they came from.'
      : 'Claude Code ignores skillOverrides for plugin skills, so a plugin install cannot be narrowed this way.')
    + (hasReceipt ? ' Run again with --remove to drop the keys ECC wrote earlier.' : ''));
}

/** Apply the stored profile to a project's skill listing, or take it back.
 * `dryRun` reports what would change and writes nothing. */
function projectListing({ stateRoot, projectDir, remove = false, dryRun = false, repoRoot = DEFAULT_REPO_ROOT,
  env = process.env, homeDir = os.homedir(), onCheckpoint = () => {} } = {}) {
  const { project, settingsPath } = settingsTarget(projectDir);
  const receiptPath = path.join(stateRoot, 'listing-projections', `${io.hash(settingsPath)}.json`);
  const target = { projectDir, settingsPath, receiptPath, stateRoot, checkpoint: onCheckpoint };
  const report = ({ status, add, remove: removed, kept }, counts, stale) => ({ status, settingsPath, receiptPath,
    add, remove: removed, kept, ...counts, stale, limitations: [...LIMITATIONS] });
  if (remove) {
    if (!path.isAbsolute(stateRoot) || !ownership(stateRoot)) throw new Error(`Not an ECC managed store: ${stateRoot}`);
    return report(removeListing(target, dryRun), { conflict: 0, descriptionDiffers: 0, absent: 0 }, false);
  }
  const selection = storedSelection(stateRoot, repoRoot);
  if (selection.stale && !dryRun) {
    throw new Error('Stored profile source is stale; set the current generation before applying the listing');
  }
  const claudeRoot = claudeHome.resolveRoot({ env, homeDir });
  const folders = [...new Set([claudeRoot, path.join(project, '.claude')].map(root => path.join(root, 'skills')))];
  const eccCopies = eccCopyKeys(selection.registry);
  const evaluate = (receipt, settings) => {
    const found = folders.flatMap(folder => installedSkills(folder, eccCopies));
    requireEccCopies(found, selection.registry, folders, Boolean(receipt));
    const { keys, counts } = ownedKeys(selection.entries, found);
    const elsewhere = overriddenElsewhere(claudeRoot, project);
    const outcome = reconcile(receipt?.keys || [], keys.filter(key => !elsewhere.has(key)), currentOverrides(settings, settingsPath));
    // A key on its way out of the local file is reported as removed, not as kept too.
    const left = keys.filter(key => elsewhere.has(key) && !outcome.remove.includes(key));
    return { ...outcome, kept: [...new Set([...outcome.kept, ...left])].sort(), counts };
  };
  const finish = (outcome, status) => report({ ...outcome, status }, outcome.counts, selection.stale);
  if (dryRun) return finish(evaluate(readReceipt(receiptPath, settingsPath), readSettings(settingsPath)), 'proposed');
  const outcome = applyListing(target, { evaluate, selection });
  return finish(outcome, outcome.add.length || outcome.remove.length ? 'applied' : 'unchanged');
}

module.exports = { projectListing };
