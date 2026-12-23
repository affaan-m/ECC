'use strict';

const fs = require('fs');
const path = require('path');

const MATRIX_BLOCK_START = '<!-- harness-adapter-compliance:matrix-start -->';
const MATRIX_BLOCK_END = '<!-- harness-adapter-compliance:matrix-end -->';

const COMPLIANCE_STATES = Object.freeze({
  Native: 'ECC can install or verify the surface directly for this harness.',
  'Adapter-backed': 'ECC has a thin adapter, plugin, or package surface, but parity differs by harness.',
  'Instruction-backed': 'ECC can provide the guidance and files, but the harness does not expose the runtime hook/session surface ECC needs for enforcement.',
  'Reference-only': 'The tool is useful as a design pressure or external runtime, but ECC does not yet ship a direct installer or adapter for it.',
});

const REQUIRED_FIELDS = Object.freeze([
  'id',
  'harness',
  'state',
  'supported_assets',
  'unsupported_surfaces',
  'install_or_onramp',
  'verification_commands',
  'risk_notes',
  'last_verified_at',
  'owner',
  'source_docs',
]);

function freezeRecord(record) {
  return Object.freeze({
    ...record,
    supported_assets: Object.freeze(record.supported_assets.slice()),
    unsupported_surfaces: Object.freeze(record.unsupported_surfaces.slice()),
    install_or_onramp: Object.freeze(record.install_or_onramp.slice()),
    verification_commands: Object.freeze(record.verification_commands.slice()),
    risk_notes: Object.freeze(record.risk_notes.slice()),
    source_docs: Object.freeze(record.source_docs.slice()),
  });
}

const ADAPTER_RECORDS = Object.freeze([
  {
    id: 'claude-code',
    harness: 'Claude Code',
    state: 'Native',
    supported_assets: [
      'Claude plugin assets',
      'skills',
      'commands',
      'hooks',
      'MCP config',
      'local rules',
      'statusline-oriented workflows',
    ],
    unsupported_surfaces: ['Claude-native hooks do not imply parity in other harnesses'],
    install_or_onramp: [
      '`./install.sh --profile minimal --target claude`',
      'Claude plugin install',
    ],
    verification_commands: [
      '`npm run harness:audit -- --format json`',
      '`node scripts/session-inspect.js --list-adapters`',
    ],
    risk_notes: ['Avoid loading every skill by default; keep hooks opt-in and inspectable.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: [
      '.claude-plugin/plugin.json',
      'docs/architecture/cross-harness.md',
      'scripts/lib/install-targets/claude-home.js',
    ],
  },
  {
    id: 'codex',
    harness: 'Codex',
    state: 'Instruction-backed',
    supported_assets: [
      '`AGENTS.md`',
      'Codex plugin metadata',
      'skills',
      'MCP reference config',
      'command patterns',
    ],
    unsupported_surfaces: ['Native hook enforcement and Claude slash-command semantics are not equivalent'],
    install_or_onramp: [
      '`./install.sh --profile minimal --target codex`',
      'repo-local `AGENTS.md` review',
    ],
    verification_commands: ['`npm run harness:audit -- --format json`'],
    risk_notes: ['Treat hooks as policy text unless a native Codex hook surface exists.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: [
      '.codex-plugin/plugin.json',
      'AGENTS.md',
      'scripts/lib/install-targets/codex-home.js',
    ],
  },
  {
    id: 'grok-build',
    harness: 'Grok Build',
    state: 'Adapter-backed',
    supported_assets: [
      'Grok plugin and marketplace manifests',
      'shared skills',
      'commands',
      'hooks only after adapter hook consent',
      'MCP opted out on the native plugin surface (`mcpServers: ""` and `hooks: ""`)',
    ],
    unsupported_surfaces: [
      'Claude userConfig hook profiles are ignored; use ECC_HOOK_PROFILE',
      'ECC agent tool allowlists use Claude names and are not mapped in Grok agent frontmatter',
      'No plugin rules/ surface',
    ],
    install_or_onramp: [
      '`node scripts/grok-install.js --dry-run` / `node scripts/grok-install.js` (canonical `grok` install-state under ~/.grok/ecc/)',
      '`grok plugin marketplace add affaan-m/ECC && grok plugin install ecc && grok plugin enable ecc` (discovery only; not ECC consent)',
    ],
    verification_commands: [
      '`grok plugin validate .`',
      '`node tests/lib/grok-harness-adapter.test.js`',
      '`node tests/plugin-manifest.test.js`',
    ],
    risk_notes: [
      'Grok rejects Claude marketplace source "./"; pin a url+sha catalog in .grok-plugin/marketplace.json to a commit that contains the Grok adapter',
      'ECC consent is the canonical install-apply receipt path; native Grok CLI discovery opts hooks and MCP out via empty plugin.json fields; the full skill catalog is large',
    ],
    last_verified_at: '2026-09-03',
    owner: 'ECC maintainers',
    source_docs: [
      '.grok-plugin/plugin.json',
      '.grok-plugin/marketplace.json',
      '.grok-plugin/README.md',
      'scripts/lib/grok-harness-adapter.js',
      'scripts/lib/install-targets/grok-home.js',
    ],
  },
  {
    id: 'opencode',
    harness: 'OpenCode',
    state: 'Adapter-backed',
    supported_assets: [
      'OpenCode package/plugin metadata',
      'shared skills',
      'MCP config',
      'event adapter patterns',
    ],
    unsupported_surfaces: ['Event names, plugin packaging, and command dispatch differ from Claude Code'],
    install_or_onramp: ['OpenCode package or plugin surface from this repo'],
    verification_commands: [
      '`node tests/scripts/build-opencode.test.js`',
      '`npm run harness:audit -- --format json`',
    ],
    risk_notes: ['Keep hook logic in shared scripts and adapt only event shape at the edge.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: [
      '.opencode/package.json',
      '.opencode/plugins/ecc-hooks.ts',
      'scripts/build-opencode.js',
    ],
  },
  {
    id: 'pi',
    harness: 'Pi',
    state: 'Adapter-backed',
    supported_assets: [
      'Pi package manifest',
      'canonical ECC skills (skills/)',
      'canonical ECC commands as prompt templates (commands/)',
      'canonical ECC engineering rules (rules/common/) injected into the system prompt',
      'session lifecycle hook adapter',
      '/ecc-doctor diagnostics command',
      'canonical ECC agents (agents/) portable via scripts/agent-convert.js (claude -> pi)',
    ],
    unsupported_surfaces: [
      'Agent chains, approval prompts, and persistent todos require companion Pi packages and are not part of this adapter (individual agent definitions are portable via scripts/agent-convert.js)',
      'Pi core has no MCP surface, though ECC MCP configs load verbatim through the community pi-mcp-adapter package, which ECC neither installs nor depends on',
    ],
    install_or_onramp: ['`pi install git:github.com/affaan-m/ECC`', '`pi install /path/to/ECC` from a local checkout'],
    verification_commands: [
      '`node tests/pi/pi-package-manifest.test.js`',
      '`node tests/pi/pi-extension-adapter.test.js`',
      '`node tests/pi/agent-convert.test.js`',
      '`npm run harness:adapters -- --check`',
    ],
    risk_notes: [
      'Pi extensions execute with full user permissions, and hooks run without a shell and resolve from the installed package rather than the user project',
      'Keep canonical skills and commands as the single source of truth, and never generate copies under .pi/',
    ],
    last_verified_at: '2026-09-08',
    owner: 'ECC maintainers',
    source_docs: [
      '.pi/extensions/index.ts',
      '.pi/README.md',
      'package.json',
      'schemas/agent.schema.json',
      'scripts/agent-convert.js',
    ],
  },
  {
    id: 'cursor',
    harness: 'Cursor',
    state: 'Adapter-backed',
    supported_assets: [
      'Cursor rules',
      'project-local skills',
      'hook adapter',
      'shared scripts',
    ],
    unsupported_surfaces: ['Cursor hook events and rule loading differ from Claude Code'],
    install_or_onramp: ['`./install.sh --profile minimal --target cursor`'],
    verification_commands: [
      '`node tests/lib/install-targets.test.js`',
      '`npm run harness:audit -- --format json`',
    ],
    risk_notes: ['Cursor adapters must preserve existing project rules and avoid silent overwrite.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: [
      '.cursor/',
      'scripts/lib/install-targets/cursor-project.js',
      'tests/lib/install-targets.test.js',
    ],
  },
  {
    id: 'gemini',
    harness: 'Gemini',
    state: 'Instruction-backed',
    supported_assets: [
      'Gemini project-local instructions',
      'shared skills',
      'rules',
      'compatibility docs',
    ],
    unsupported_surfaces: ['No full ECC hook parity; ecosystem ports must document drift from upstream ECC'],
    install_or_onramp: ['`./install.sh --profile minimal --target gemini`'],
    verification_commands: ['`node tests/lib/install-targets.test.js`'],
    risk_notes: ['Treat Gemini ports as ecosystem adapters until validated end to end inside Gemini CLI.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: [
      '.gemini/',
      'scripts/lib/install-targets/gemini-project.js',
      'tests/lib/install-targets.test.js',
    ],
  },
  {
    id: 'zed',
    harness: 'Zed',
    state: 'Adapter-backed',
    supported_assets: [
      'Zed project settings',
      'flattened project rules',
      'shared skills',
      'commands',
      'agents',
    ],
    unsupported_surfaces: ['Zed external agents and native Agent Panel permissions are not Claude hooks'],
    install_or_onramp: ['`./install.sh --profile minimal --target zed`'],
    verification_commands: [
      '`node tests/lib/install-targets.test.js`',
      '`npm run harness:audit -- --format json`',
    ],
    risk_notes: ['Keep project settings conservative and do not copy BYOK/OpenRouter secrets into `.zed/`.'],
    last_verified_at: '2026-05-17',
    owner: 'ECC maintainers',
    source_docs: [
      '.zed/settings.json',
      'scripts/lib/install-targets/zed-project.js',
      'docs/architecture/cross-harness.md',
      'tests/lib/install-targets.test.js',
    ],
  },
  {
    id: 'dmux',
    harness: 'dmux',
    state: 'Adapter-backed',
    supported_assets: [
      'session snapshots',
      'tmux/worktree orchestration status',
      'handoff exports',
    ],
    unsupported_surfaces: ['dmux is an orchestration runtime, not an install target for skills/rules'],
    install_or_onramp: [
      '`node scripts/session-inspect.js --list-adapters`',
      'dmux session target inspection',
    ],
    verification_commands: ['`node tests/lib/session-adapters.test.js`'],
    risk_notes: ['Treat dmux events as session/runtime signals, not as a replacement for repo validation.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: [
      'scripts/lib/session-adapters/dmux-tmux.js',
      'scripts/orchestration-status.js',
      'tests/lib/session-adapters.test.js',
    ],
  },
  {
    id: 'deepseek-harness',
    harness: 'DeepSeek Harness',
    state: 'Adapter-backed',
    supported_assets: [
      'canonical ECC skills (skills/) via native DSH skill roots',
      'command hooks through the first-party @deepseek-ai/dsh-hooks-claude-code bridge (23 commands on 5 of 7 bridged events)',
      'hooks config generator (scripts/dsh/generate-hooks-config.js)',
      'profile patch mounting with compose-time validation',
    ],
    unsupported_surfaces: [
      'Claude slash commands and ECC subagent surfaces have no DSH equivalent; workflows are covered by skills',
      'PreCompact, PostToolUseFailure, and SessionEnd hook events have no bridge counterpart',
      'no dedicated installer target; setup is documented manual configuration',
    ],
    install_or_onramp: [
      'link the curated catalog: ln -s /path/to/ECC/skills/<skill> ~/.dsh/skills/<skill>',
      'generate the hooks config: node scripts/dsh/generate-hooks-config.js --ecc-root /path/to/ECC --out ~/.dsh/ecc/hooks-dsh.json',
      'mount a bare - insert: entry for @deepseek-ai/dsh-hooks-claude-code in ~/.dsh/profiles/<profile>/cordis.patch.yml',
    ],
    verification_commands: [
      '`node tests/scripts/dsh-generate-hooks-config.test.js`',
      '`node scripts/ci/validate-skills.js`',
      '`dsh --profile <profile> --dump-config` (compose-time validation)',
    ],
    risk_notes: [
      'Hook commands embed the ECC checkout path; regenerate the hooks config after moving the repo',
      'Keep the tool-name matcher mapping (Bash to bash, Edit/MultiEdit to edit) in sync with DSH tool names',
      'A plain top-level patch entry is silently dropped; additions require a bare insert entry',
    ],
    last_verified_at: '2026-10-01',
    owner: 'ECC maintainers',
    source_docs: [
      'docs/DEEPSEEK-HARNESS-GUIDE.md',
      'skills/deepseek-harness-setup/SKILL.md',
      'scripts/dsh/generate-hooks-config.js',
      'tests/scripts/dsh-generate-hooks-config.test.js',
    ],
  },
  {
    id: 'antigravity',
    harness: 'Antigravity',
    state: 'Adapter-backed',
    supported_assets: [
      'flattened workspace rules (.agents/rules/) with always_on and glob activation frontmatter',
      'slash workflows (.agents/workflows/) projected from commands/',
      'canonical ECC skills (.agents/skills/<name>/SKILL.md)',
      'custom agents (.agents/agents/) with adapted flash/pro models and tool allowlists',
      'experimental external-root CLI bridge and plugin metadata (native acceptance pending)',
    ],
    unsupported_surfaces: [
      'Authenticated native tool and lifecycle acceptance remains unverified; transform fixtures do not establish native compatibility',
      'Unsupported Claude tool names are omitted from custom agents because unmapped tool identifiers can stall execution',
    ],
    install_or_onramp: [
      '`./install.sh --profile minimal --target antigravity`',
      '`npx ecc-universal install --profile minimal --target antigravity`',
    ],
    verification_commands: [
      '`node tests/lib/antigravity-install-target.test.js`',
      '`node tests/lib/antigravity-hook-bridge.test.js`',
      '`node tests/lib/antigravity-rule.test.js`',
      '`node scripts/doctor.js --target antigravity`',
    ],
    risk_notes: [
      'Do not copy the repository .agents/ Codex packaging tree wholesale or rename legacy .agent/ directories manually because ecc-install-state.json records absolute managed paths.',
      'Default project tools remain unchanged; CLI transforms require explicit ANTIGRAVITY_RUNTIME=cli and unsupported editor tools remain omitted.',
    ],
    last_verified_at: '2026-10-30',
    owner: 'ECC maintainers',
    source_docs: [
      'docs/ANTIGRAVITY-GUIDE.md',
      'scripts/lib/install-targets/antigravity-project.js',
      'scripts/lib/install/antigravity-agent.js',
      'scripts/lib/install/antigravity-rule.js',
      'tests/lib/antigravity-install-target.test.js',
    ],
  },
  {
    id: 'qwen',
    harness: 'Qwen Code',
    state: 'Adapter-backed',
    supported_assets: [
      'Qwen home instructions (~/.qwen/QWEN.md)',
      'canonical ECC skills, commands, rules, and MCP configs under ~/.qwen/',
      'managed custom agents (~/.qwen/agents/) with Qwen tool IDs, palette colors, and model: inherit',
    ],
    unsupported_surfaces: [
      'Claude hook runtime parity is not claimed or installed',
      'Empty or null agent tools lists are rejected because Qwen Code treats an empty list in named-agent files as inheriting all parent tools rather than deny-all',
    ],
    install_or_onramp: [
      '`./install.sh --target qwen --profile minimal`',
      '`qwen extensions install https://github.com/affaan-m/ECC:ecc` (extension path; conditional rules only)',
    ],
    verification_commands: [
      '`node tests/scripts/qwen-adapt-agents.test.js`',
      '`node tests/lib/install-targets.test.js`',
    ],
    risk_notes: [
      'Do not layer a full managed ~/.qwen install over an active Qwen extension install unintentionally, and do not add artificial paths: ["**/*"] globs to common rules.',
    ],
    last_verified_at: '2026-10-30',
    owner: 'ECC maintainers',
    source_docs: [
      'docs/QWEN-GUIDE.md',
      'scripts/lib/install-targets/qwen-home.js',
      'scripts/qwen-adapt-agents.js',
      'tests/scripts/qwen-adapt-agents.test.js',
    ],
  },
  {
    id: 'copilot',
    harness: 'GitHub Copilot',
    state: 'Adapter-backed',
    supported_assets: [
      'project-local skills (.github/skills/) with projected helper paths',
      'custom agents (.github/agents/) restricted to name and description frontmatter',
      'path-scoped instructions (.github/instructions/ecc/**/*.instructions.md) with applyTo glob mapping',
      'managed package-manager detection helpers under .github/ecc/scripts/',
    ],
    unsupported_surfaces: [
      'Claude runtime hooks and slash commands are not installed because Copilot CLI governs tool permissions at the session level and lacks slash-command argument substitution',
      'Agent model, tools, and color fields are omitted from Copilot custom agent frontmatter',
    ],
    install_or_onramp: [
      '`./install.sh --profile minimal --target copilot`',
    ],
    verification_commands: [
      '`node tests/lib/copilot-install-target.test.js`',
      '`node tests/lib/install-targets.test.js`',
    ],
    risk_notes: [
      'Copilot CLI governs tool permissions via session --allow-tool and --deny-tool flags rather than per-agent frontmatter allowlists.',
    ],
    last_verified_at: '2026-10-30',
    owner: 'ECC maintainers',
    source_docs: [
      'scripts/lib/install-targets/copilot-project.js',
      'scripts/lib/install/copilot-agent.js',
      'scripts/lib/install/copilot-rule.js',
      'tests/lib/copilot-install-target.test.js',
    ],
  },
  {
    id: 'hermes',
    harness: 'Hermes',
    state: 'Adapter-backed',
    supported_assets: [
      'managed home rules, skills, commands, and MCP configs under ~/.hermes/',
      'opt-in self-contained Python hooks (config-protection.py and check-console-log.py) via --modules hermes-hooks --enable-hooks',
    ],
    unsupported_surfaces: [
      'Full 24-command Claude hook runtime is not installed; Hermes uses its own ~/.hermes/config.yaml event mapping and consent allowlist',
      'Installer never mutates ~/.hermes/config.yaml automatically',
    ],
    install_or_onramp: [
      '`./install.sh --profile minimal --target hermes`',
      '`./install.sh --target hermes --modules hermes-hooks --enable-hooks`',
    ],
    verification_commands: [
      '`node tests/hermes-hooks.test.js`',
      '`node tests/lib/install-targets.test.js`',
    ],
    risk_notes: [
      'Register hooks manually in ~/.hermes/config.yaml using expanded paths because Hermes resolves hook commands verbatim without ~ expansion, and never commit raw ~/.hermes exports.',
    ],
    last_verified_at: '2026-10-30',
    owner: 'ECC maintainers',
    source_docs: [
      'docs/HERMES-HOOKS.md',
      'docs/architecture/cross-harness.md',
      'scripts/lib/install-targets/hermes-home.js',
      'tests/hermes-hooks.test.js',
    ],
  },
  {
    id: 'atomcode',
    harness: 'AtomCode',
    state: 'Adapter-backed',
    supported_assets: [
      'explicitly selected skills installed under ~/.atomcode/skills/',
    ],
    unsupported_surfaces: [
      'Claude agents are not converted: AtomCode role files require permission/difficulty fields that ECC agents lack, and unparseable role files are skipped, so agents-core is not installed',
      'commands, rules, hooks, platform configs, and MCP configs are not installed for this target',
      'installer never mutates ~/.atomcode/config.toml or .mcp.json automatically',
    ],
    install_or_onramp: [
      '`./install.sh --target atomcode --skills accessibility`',
    ],
    verification_commands: [
      '`node tests/lib/atomcode-install-target.test.js`',
      '`node tests/lib/install-targets.test.js`',
    ],
    risk_notes: [
      'AtomCode skips role files that do not parse; ECC Claude agents are intentionally not copied into ~/.atomcode/agents/. Keep this target skills-only until a reviewed agent-to-role conversion with loader fixtures exists.',
    ],
    last_verified_at: '2026-12-15',
    owner: 'ECC maintainers',
    source_docs: [
      'scripts/lib/install-targets/atomcode-home.js',
      'tests/lib/atomcode-install-target.test.js',
    ],
  },
  {
    id: 'orca',
    harness: 'Orca',
    state: 'Reference-only',
    supported_assets: [
      'worktree lifecycle',
      'review state',
      'notification',
      'provider-identity design pressure',
    ],
    unsupported_surfaces: ['No ECC installer or direct adapter today'],
    install_or_onramp: ['Use as a comparison target for worktree/session state requirements'],
    verification_commands: ['`npm run observability:ready`'],
    risk_notes: ['Do not import product-specific assumptions; convert lessons into ECC event fields.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: ['docs/architecture/cross-harness.md'],
  },
  {
    id: 'superset',
    harness: 'Superset',
    state: 'Reference-only',
    supported_assets: [
      'workspace presets',
      'parallel-agent review loops',
      'worktree isolation design pressure',
    ],
    unsupported_surfaces: ['No ECC installer or direct adapter today'],
    install_or_onramp: ['Use as a comparison target for workspace preset taxonomy'],
    verification_commands: ['`npm run observability:ready`'],
    risk_notes: ['Keep ECC portable; do not require a desktop workspace to get basic value.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: ['docs/architecture/cross-harness.md'],
  },
  {
    id: 'ghast',
    harness: 'Ghast',
    state: 'Reference-only',
    supported_assets: [
      'terminal-native pane grouping',
      'cwd grouping',
      'search',
      'notifications',
    ],
    unsupported_surfaces: ['No ECC installer or direct adapter today'],
    install_or_onramp: ['Use as a comparison target for terminal-first session grouping'],
    verification_commands: ['`node scripts/session-inspect.js --list-adapters`'],
    risk_notes: ['Preserve terminal ergonomics before adding visual UI assumptions.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: ['docs/architecture/cross-harness.md'],
  },
  {
    id: 'dsh',
    harness: 'DeepSeek Harness',
    state: 'Adapter-backed',
    supported_assets: [
      'skills (linked into $DSH_HOME/skills, scanned live by the harness)',
      'hooks (all seven events ECC uses, through the cc-hooks bridge in .dsh/plugin)',
      'rules and instructions (pasted into $DSH_HOME/AGENTS.md or a project AGENTS.md)',
    ],
    unsupported_surfaces: [
      'Claude Code slash commands and .md subagent definitions have no DSH equivalent',
      'PreToolUse additionalContext arrives with the tool result, not before dispatch',
      'transcript_path is synthesized from the session log rather than a native artifact',
      'MCP config is mountable but not wired by this adapter',
    ],
    install_or_onramp: [
      '`./.dsh/install.sh` (add `--skills` to link the skill catalog)',
      '`./.dsh/install.sh --dry-run` to review the plan before writing',
    ],
    verification_commands: [
      '`node .dsh/plugin/test.mjs`',
      '`tail -3 ${DSH_HOME:-$HOME/.dsh}/cc-hooks/cc-hooks.log` after a session starts',
    ],
    risk_notes: [
      'The bridge runs ECC hooks on every tool call; measure before enabling the standard or strict hook profile.',
      'ECC hooks keep writing their own state under ~/.claude and ~/.local/share/ecc-homunculus.',
      'Linking the whole catalog puts every skill into every request; a curated subset is usually better.',
      'PreCompact hooks cannot delay the summary (no awaited point), but they receive a frozen pre-compaction transcript and the next step waits for them.',
    ],
    last_verified_at: '2026-09-24',
    owner: 'ECC maintainers',
    source_docs: [
      '.dsh/README.md',
      '.dsh/plugin/index.js',
      'docs/architecture/cross-harness.md',
    ],
  },
  {
    id: 'terminal-only',
    harness: 'Terminal-only',
    state: 'Native',
    supported_assets: [
      'skills',
      'rules',
      'commands',
      'scripts',
      'harness audit',
      'observability readiness',
      'handoffs',
    ],
    unsupported_surfaces: ['No external UI, no automatic session control unless scripts are run explicitly'],
    install_or_onramp: [
      'Clone repo',
      'run commands directly',
      'use minimal profile for project installs',
    ],
    verification_commands: [
      '`npm run harness:audit -- --format json`',
      '`npm run observability:ready`',
    ],
    risk_notes: ['This is the fallback contract; every higher-level adapter should degrade to it.'],
    last_verified_at: '2026-05-12',
    owner: 'ECC maintainers',
    source_docs: [
      'scripts/harness-audit.js',
      'scripts/observability-readiness.js',
      'docs/architecture/observability-readiness.md',
    ],
  },
].map(freezeRecord));

function toTextList(value) {
  return Array.isArray(value) ? value.join('; ') : String(value || '');
}

function escapeMarkdownCell(value) {
  return toTextList(value).replace(/\|/g, '\\|').trim();
}

function renderMarkdownTable(records = ADAPTER_RECORDS) {
  const lines = [
    '| Harness or runtime | State | Supported assets | Unsupported or different surfaces | Install or onramp | Verification command | Risk notes |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const record of records) {
    lines.push([
      record.harness,
      record.state,
      record.supported_assets,
      record.unsupported_surfaces,
      record.install_or_onramp,
      record.verification_commands,
      record.risk_notes,
    ].map(escapeMarkdownCell).join(' | ').replace(/^/, '| ').replace(/$/, ' |'));
  }

  return lines.join('\n');
}

function renderStateTable() {
  const lines = [
    '| State | Meaning |',
    '| --- | --- |',
  ];

  for (const [state, meaning] of Object.entries(COMPLIANCE_STATES)) {
    lines.push(`| ${escapeMarkdownCell(state)} | ${escapeMarkdownCell(meaning)} |`);
  }

  return lines.join('\n');
}

function validateAdapterRecords(records = ADAPTER_RECORDS) {
  const errors = [];
  const ids = new Set();

  records.forEach((record, index) => {
    const label = record?.id || `record[${index}]`;

    for (const field of REQUIRED_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(record, field)) {
        errors.push(`${label}: missing required field ${field}`);
      }
    }

    if (typeof record.id !== 'string' || !/^[a-z0-9-]+$/.test(record.id)) {
      errors.push(`${label}: id must be a lowercase slug`);
    } else if (ids.has(record.id)) {
      errors.push(`${label}: duplicate id`);
    } else {
      ids.add(record.id);
    }

    if (!Object.prototype.hasOwnProperty.call(COMPLIANCE_STATES, record.state)) {
      errors.push(`${label}: unknown state ${record.state}`);
    }

    for (const field of [
      'supported_assets',
      'unsupported_surfaces',
      'install_or_onramp',
      'verification_commands',
      'risk_notes',
      'source_docs',
    ]) {
      if (!Array.isArray(record[field]) || record[field].length === 0) {
        errors.push(`${label}: ${field} must be a non-empty array`);
        continue;
      }

      record[field].forEach((value, valueIndex) => {
        if (typeof value !== 'string' || !value.trim()) {
          errors.push(`${label}: ${field}[${valueIndex}] must be a non-empty string`);
        }
      });
    }

    if (typeof record.harness !== 'string' || !record.harness.trim()) {
      errors.push(`${label}: harness must be a non-empty string`);
    }

    if (typeof record.owner !== 'string' || !record.owner.trim()) {
      errors.push(`${label}: owner must be a non-empty string`);
    }

    if (typeof record.last_verified_at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(record.last_verified_at)) {
      errors.push(`${label}: last_verified_at must be YYYY-MM-DD`);
    }
  });

  return errors;
}

function extractMatrixBlock(markdown) {
  const normalized = String(markdown).replace(/\r\n/g, '\n');
  const start = normalized.indexOf(MATRIX_BLOCK_START);
  const end = normalized.indexOf(MATRIX_BLOCK_END);

  if (start < 0 || end < 0 || end <= start) {
    return null;
  }

  return normalized.slice(start + MATRIX_BLOCK_START.length, end).trim();
}

function isWithinRootPath(rootPath, candidatePath) {
  const relative = path.relative(rootPath, candidatePath);
  return Boolean(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function isSafeRelativeSourceDocPath(trimmedEntry, normalizedEntry) {
  const segments = normalizedEntry.split('/');
  return !path.isAbsolute(trimmedEntry)
    && !/^[A-Za-z]:/.test(normalizedEntry)
    && !segments.includes('..')
    && !segments.includes('.');
}

// Canonicalize both sides of the containment check the same way. The native
// realpath also expands Windows 8.3 short names (e.g. RUNNER~1), which the JS
// realpath leaves as-is.
function nativeRealpath(value) {
  return (fs.realpathSync.native || fs.realpathSync)(value);
}

function validateSingleSourceDoc(label, docEntry, repoRoot, canonicalRepoRoot) {
  if (typeof docEntry !== 'string' || !docEntry.trim()) {
    return null;
  }

  const trimmedEntry = docEntry.trim();
  const normalizedEntry = trimmedEntry.replace(/\\/g, '/');
  if (!isSafeRelativeSourceDocPath(trimmedEntry, normalizedEntry)) {
    return `${label}: source_doc ${trimmedEntry} must be a repo-relative path without '..'`;
  }

  const resolved = path.resolve(repoRoot, normalizedEntry);
  if (!isWithinRootPath(repoRoot, resolved)) {
    return `${label}: source_doc ${trimmedEntry} resolves outside repository root`;
  }

  let canonicalResolved;
  try {
    canonicalResolved = nativeRealpath(resolved);
  } catch (_error) {
    return `${label}: missing source_doc ${trimmedEntry}`;
  }

  if (!isWithinRootPath(canonicalRepoRoot, canonicalResolved)) {
    return `${label}: source_doc ${trimmedEntry} resolves outside repository root`;
  }

  return null;
}

function validateSourceDocs(records = ADAPTER_RECORDS, options = {}) {
  const repoRoot = path.resolve(options.repoRoot || path.resolve(__dirname, '..', '..'));
  const canonicalRepoRoot = fs.existsSync(repoRoot) ? nativeRealpath(repoRoot) : repoRoot;
  const errors = [];

  for (const record of records) {
    const label = record?.id || 'unknown';
    const sourceDocs = Array.isArray(record?.source_docs) ? record.source_docs : [];

    for (const docEntry of sourceDocs) {
      const error = validateSingleSourceDoc(label, docEntry, repoRoot, canonicalRepoRoot);
      if (error) {
        errors.push(error);
      }
    }
  }

  return errors;
}

function validateDocumentation(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || path.resolve(__dirname, '..', '..'));
  const docPath = options.docPath || path.join(repoRoot, 'docs', 'architecture', 'harness-adapter-compliance.md');
  const records = options.records || ADAPTER_RECORDS;
  const checkSourceDocs = options.checkSourceDocs !== undefined
    ? Boolean(options.checkSourceDocs)
    : !options.docPath;
  const errors = [];
  // Callers may supply an already bounded snapshot, so validation and hashing
  // inspect the same bytes without reopening a mutable artifact.
  const source = options.source === undefined ? fs.readFileSync(docPath, 'utf8') : options.source;
  const actual = extractMatrixBlock(source);
  const expected = renderMarkdownTable(records);

  if (actual === null) {
    errors.push(`missing matrix block markers in ${path.relative(repoRoot, docPath)}`);
  } else if (actual !== expected) {
    errors.push(`matrix block in ${path.relative(repoRoot, docPath)} is not generated from adapter records`);
  }

  if (checkSourceDocs) {
    errors.push(...validateSourceDocs(records, { repoRoot }));
  }

  return errors;
}

module.exports = {
  ADAPTER_RECORDS,
  COMPLIANCE_STATES,
  MATRIX_BLOCK_END,
  MATRIX_BLOCK_START,
  REQUIRED_FIELDS,
  extractMatrixBlock,
  renderMarkdownTable,
  renderStateTable,
  validateAdapterRecords,
  validateDocumentation,
  validateSourceDocs,
};
