#!/usr/bin/env node
// @ts-check
'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const Ajv = require('ajv').default;

// An edit to the approval manifest must not silently grandfather the PR itself.
const BASELINE = '2cf567c031dc11b42375b90924b6bbeed6bed43e';
const text = z.string().regex(/\S/);
const skillId = z.string().regex(/^skill:[a-z0-9][a-z0-9-]*$/);
const inventorySchema = z.strictObject({
  schemaVersion: z.literal(1),
  source: z.literal('skills/*/SKILL.md'),
  core: z.strictObject({
    disposition: z.literal('retain-in-tree'),
    rationale: text,
    skills: z.array(z.strictObject({ id: skillId, primitive: text })).length(25),
  }),
  registry: z.strictObject({
    disposition: z.literal('on-demand-registry'),
    rationale: text,
    skills: z.array(skillId),
  }),
  deprecation: z.strictObject({
    disposition: z.literal('deprecation-review'),
    rationale: text,
    skills: z.array(z.strictObject({ id: skillId, replacement: skillId })),
  }),
});
const freezeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  baseline: z.string().regex(/^[0-9a-f]{40}$/),
  policy: z.literal('generated-only'),
  rationale: text,
  harnessDirectories: z.array(text).length(22),
  compatibilityDirectories: z.tuple([
    z.literal('legacy-command-shims'), z.literal('pi'), z.literal('plugins'),
  ]),
  generatedFiles: z.array(z.strictObject({
    path: text, generator: text, sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })),
  typedEntries: z.array(z.strictObject({
    path: text, schema: text, spec: z.record(z.string(), z.unknown()),
  })),
});

/** @typedef {z.infer<typeof freezeSchema>} Freeze */
/** @typedef {ReadonlySet<string>} Paths */
/** @typedef {{baseline: Paths, frozen: Paths, generated: Paths, typed: Paths}} Policy */

/** @param {string[]} args */
function gitPaths(args) {
  const bytes = execFileSync('git', args, { stdio: 'pipe', maxBuffer: 16 * 1024 * 1024 });
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0').filter(Boolean);
}

/** @param {string} baseline */
function baselineFiles(baseline) {
  try {
    return new Set(gitPaths(['ls-tree', '-r', '-z', '--name-only', baseline]));
  } catch {
    throw new Error('Cannot read Phase 0 baseline ' + baseline + '. Fetch full Git history.');
  }
}

/** @param {string} file */
function regularFile(file) {
  const full = path.resolve(file);
  if (!fs.lstatSync(full).isFile() || fs.realpathSync(full) !== full) {
    throw new Error(JSON.stringify(file) + ' must be a regular file without symlinks');
  }
  return full;
}

/** @param {string} file @returns {unknown} */
function json(file) {
  const bytes = fs.readFileSync(regularFile(file), 'utf8');
  try {
    return JSON.parse(bytes);
  } catch {
    throw new Error('Invalid JSON in ' + JSON.stringify(file));
  }
}

/** @template {z.ZodType} T @param {string} file @param {T} schema @returns {z.infer<T>} */
function manifest(file, schema) {
  const result = schema.safeParse(json(file));
  if (!result.success) {
    const fields = result.error.issues.map(issue => issue.path.join('.')).sort();
    throw new Error(file + ' has invalid fields: ' + JSON.stringify(fields));
  }
  return result.data;
}

/** @param {string[]} names @param {string} label */
function unique(names, label) {
  const result = new Set(names);
  if (result.size !== names.length) throw new Error('Duplicate ' + label);
  return result;
}

/** @param {string[]} files */
function validateInventory(files) {
  const { core, registry, deprecation } = manifest('manifests/core-25-skills.json', inventorySchema);
  const active = [...core.skills.map(item => item.id), ...registry.skills];
  const ids = unique([...active, ...deprecation.skills.map(item => item.id)], 'skill ID');
  for (const { id, replacement } of deprecation.skills) {
    if (!active.includes(replacement)) throw new Error(id + ' has no active replacement ' + replacement);
  }
  const actual = new Set(files.filter(file => /^skills\/[^/]+\/SKILL\.md$/.test(file))
    .map(file => 'skill:' + file.split('/')[1]));
  for (const id of actual) if (!ids.has(id)) throw new Error('Unclassified skill ' + JSON.stringify(id));
  for (const id of ids) if (!actual.has(id)) throw new Error('Missing skill ' + id);
  return ids.size;
}

/** @param {Freeze} freeze @param {Paths} baseline */
function frozenRoots(freeze, baseline) {
  // .github owns repository automation and .pr stores review evidence.
  const harnesses = new Set([...baseline].filter(file => file.startsWith('.') && file.includes('/'))
    .map(file => file.split('/')[0]).filter(dir => !['.github', '.pr'].includes(dir)));
  const declared = unique(freeze.harnessDirectories, 'harnessDirectories entry');
  if (harnesses.size !== declared.size || [...harnesses].some(dir => !declared.has(dir))) {
    throw new Error('harnessDirectories must cover the baseline harnesses exactly');
  }
  return new Set([...declared, ...freeze.compatibilityDirectories]);
}

/** @param {string} file @param {Paths} frozen */
function category(file, frozen) {
  if (frozen.has(file.split('/')[0].toLowerCase())) return 'adapter';
  if (/^scripts\/.*\.js$/is.test(file)) return 'script';
  if (/^(rules|commands)\/.*\.(md|markdown|mdown|mdwn|mdtext|mdtxt|mkd|mkdn|mkdown|mdx)$/is.test(file)) return 'prose';
  return 'other';
}

/** Only validated, exact-path evidence can satisfy a gate.
 * @param {string} file @param {Policy} policy */
function gate(file, { baseline, frozen, generated, typed }) {
  if (baseline.has(file)) return 'allow';
  const kind = category(file, frozen);
  if (kind === 'prose') return typed.has(file) ? 'allow' : 'schema';
  if (kind === 'other' || generated.has(file)) return 'allow';
  return kind === 'script' ? 'typecheck' : 'generated';
}

/** @param {Freeze} freeze @param {Paths} files @param {Paths} baseline @param {Paths} frozen */
function generatedOutputs(freeze, files, baseline, frozen) {
  const outputs = unique(freeze.generatedFiles.map(entry => entry.path), 'generated path');
  for (const { path: file, generator, sha256 } of freeze.generatedFiles) {
    if (!files.has(file) || baseline.has(file) || !['script', 'adapter'].includes(category(file, frozen))) {
      throw new Error('Expected a new adapter or script at ' + JSON.stringify(file));
    }
    if (!files.has(generator) || outputs.has(generator) ||
        !/^(scripts|ecc2)\/.+\.(js|cjs|mjs|ts|rs|py|sh)$/.test(generator)) {
      throw new Error('Invalid generator for ' + JSON.stringify(file));
    }
    regularFile(generator);
    const digest = createHash('sha256').update(fs.readFileSync(regularFile(file))).digest('hex');
    if (digest !== sha256) throw new Error(JSON.stringify(file) + ' differs from its approved sha256');
  }
  return outputs;
}

/** @param {Freeze} freeze @param {Paths} files @param {Paths} baseline @param {Paths} frozen */
function typedProse(freeze, files, baseline, frozen) {
  const entries = unique(freeze.typedEntries.map(entry => entry.path), 'typed entry path');
  for (const { path: file, schema, spec } of freeze.typedEntries) {
    if (!files.has(file) || baseline.has(file) || category(file, frozen) !== 'prose') {
      throw new Error('Expected new rule or command at ' + JSON.stringify(file));
    }
    regularFile(file);
    const prefix = 'schemas/' + file.split('/')[0] + '/';
    if (!files.has(schema) || !schema.startsWith(prefix) || !schema.endsWith('.schema.json')) {
      throw new Error('Missing or mismatched schema for ' + JSON.stringify(file));
    }
    const definition = json(schema);
    const shape = z.object({
      type: z.literal('object'), required: z.array(text).min(1),
      properties: z.record(z.string(), z.unknown()),
    }).safeParse(definition);
    if (!shape.success || !shape.data.required.some(key =>
      z.object({ type: text }).safeParse(shape.data.properties[key]).success)) {
      throw new Error(JSON.stringify(schema) + ' needs a required, typed property');
    }
    const validate = new Ajv({ strict: true, ownProperties: true }).compile(/** @type {object} */ (definition));
    if ('$async' in validate) throw new Error(JSON.stringify(schema) + ' must be synchronous');
    if (!validate(spec)) throw new Error(JSON.stringify(file) + ' spec violates ' + JSON.stringify(schema));
  }
  return entries;
}

/** Inspect comment text between tokens so examples in strings remain valid.
 * @param {import('typescript').SourceFile} source */
function hasSuppression(source) {
  const directive = /(?:^|[/*])\s*@ts-(?:nocheck|ignore|expect-error)/im;
  /** @param {import('typescript').Node} node @returns {boolean} */
  function visit(node) {
    const leading = source.text.slice(node.getFullStart(), node.getStart(source));
    return directive.test(leading) || node.getChildren(source).some(visit);
  }
  return directive.test(source.text) && visit(source);
}

/** Type-check only new entry points, leaving their legacy imports alone.
 * @param {string[]} scripts */
function checkScripts(scripts) {
  /** @type {string[]} */
  const errors = [];
  const checked = scripts.filter(file => {
    const source = fs.readFileSync(regularFile(file), 'utf8');
    if (/^(?:#![^\n]*\n)?\s*\/\/\s*@ts-check[ \t]*\r?\n/.test(source)) return true;
    errors.push(JSON.stringify(file) + ' requires // @ts-check and strict JSDoc types, or a generatedFiles entry');
    return false;
  });
  if (!checked.length) return errors;
  const ts = require('typescript');
  const program = ts.createProgram(checked, {
    noEmit: true, allowJs: true, checkJs: true, strict: true, skipLibCheck: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.Node16, types: ['node'],
    typeRoots: [path.resolve(__dirname, '../../node_modules/@types')],
  });
  const diagnostics = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()];
  for (const file of checked) {
    const source = program.getSourceFile(file);
    if (!source) throw new Error('Cannot type-check ' + JSON.stringify(file));
    if (hasSuppression(source)) errors.push(JSON.stringify(file) + ' contains a TypeScript suppression');
    diagnostics.push(...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source));
  }
  for (const { file, start, code, messageText } of diagnostics) {
    const line = file && start !== undefined ? file.getLineAndCharacterOfPosition(start).line + 1 : 0;
    errors.push(JSON.stringify(file?.fileName ?? 'typescript') + ':' + line + ' TS' + code + ' ' +
      ts.flattenDiagnosticMessageText(messageText, ' '));
  }
  return errors;
}

/** @param {string[]} files @param {Policy} policy */
function checkAdditions(files, policy) {
  /** @type {string[]} */
  const scripts = [];
  /** @type {string[]} */
  const errors = [];
  for (const file of files) {
    switch (gate(file, policy)) {
      case 'typecheck': scripts.push(file); break;
      case 'schema': errors.push(JSON.stringify(file) + ' requires a schema and spec in typedEntries'); break;
      case 'generated': errors.push(JSON.stringify(file) + ' is generated-only. Register it in generatedFiles'); break;
    }
  }
  return [...errors, ...checkScripts(scripts)].sort();
}

function main(expectedBaseline = BASELINE) {
  try {
    const freeze = manifest('manifests/adapter-freeze.json', freezeSchema);
    if (freeze.baseline !== expectedBaseline) throw new Error('Unexpected Phase 0 baseline');
    const baseline = baselineFiles(freeze.baseline);
    const frozen = frozenRoots(freeze, baseline);
    const deleted = new Set(gitPaths(['ls-files', '-z', '--deleted']));
    const files = new Set(gitPaths(['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
      .filter(file => !deleted.has(file)));
    const sorted = [...files].sort();
    const skills = validateInventory(sorted);
    const generated = generatedOutputs(freeze, files, baseline, frozen);
    const typed = typedProse(freeze, files, baseline, frozen);
    const errors = checkAdditions(sorted, { baseline, frozen, generated, typed });
    if (errors.length) throw new Error(errors.join('\n'));
    process.stdout.write('Phase 0 freeze passed: ' + skills + ' skills, ' + frozen.size + ' generated-only surfaces\n');
    return 0;
  } catch (error) {
    process.stderr.write('Phase 0 freeze failed: ' + (error instanceof Error ? error.message : 'unknown error') + '\n');
    return 1;
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { gate, main };
