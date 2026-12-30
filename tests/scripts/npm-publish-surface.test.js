/**
 * Tests for the npm publish surface contract.
 */

const assert = require("assert")
const fs = require("fs")
const path = require("path")
const os = require("os")
const { runNpm } = require("../lib/eval-harness/helpers")
const { getNpmPackEntry } = require("../lib/npm-pack-output")

function runTest(name, fn) {
  try {
    fn()
    console.log(`  ✓ ${name}`)
    return true
  } catch (error) {
    console.log(`  ✗ ${name}`)
    console.error(`    ${error.message}`)
    return false
  }
}

function normalizePublishPath(value) {
  return String(value).replace(/\\/g, "/").replace(/\/$/, "")
}

function isCoveredByAncestor(target, roots) {
  const parts = target.split("/")
  for (let index = 1; index < parts.length; index += 1) {
    const ancestor = parts.slice(0, index).join("/")
    if (roots.has(ancestor)) {
      return true
    }
  }
  return false
}

// `node scripts/<name>.js`, tolerating quoted ECC_ROOT or SKILL_DIR prefixes.
const SCRIPT_INVOCATION_RE =
  /node\s+["']?(?:\$\{?(?:ECC_ROOT|SKILL_DIR)\}?\/)?scripts\/([A-Za-z0-9._/-]+\.js)["']?/g

function collectCommandScriptReferences(repoRoot) {
  const commandsDir = path.join(repoRoot, "commands")
  if (!fs.existsSync(commandsDir)) {
    return []
  }

  const references = []
  for (const file of fs.readdirSync(commandsDir).filter((name) => name.endsWith(".md"))) {
    const content = fs.readFileSync(path.join(commandsDir, file), "utf8")
    for (const match of content.matchAll(SCRIPT_INVOCATION_RE)) {
      references.push({ script: `scripts/${match[1]}`, command: file })
    }
  }
  return references
}

function buildExpectedPublishPaths(repoRoot) {
  const modules = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "manifests", "install-modules.json"), "utf8")
  ).modules

  const extraPaths = [
    "manifests",
    "scripts/ecc.js",
    "scripts/eval-harness.js",
    "examples/eval-harness",
    "scripts/feedback.js",
    "scripts/agent-convert.js",
    "scripts/catalog.js",
    "scripts/copilot-quality.cjs",
    "scripts/ci/scan-supply-chain-iocs.js",
    "scripts/ci/supply-chain-advisory-sources.js",
    "scripts/ci/validate-skill-host-compat.js",
    "scripts/ci/validate-skills.js",
    "scripts/ci/validate-grok-pin.js",
    "scripts/consult.js",
    "scripts/astra-review.js",
    "scripts/dsh/generate-hooks-config.js",
    "scripts/profile.js",
    "scripts/control-pane.js",
    "scripts/dashboard-web.js",
    "scripts/discussion-audit.js",
    "scripts/doctor.js",
    "scripts/status.js",
    "scripts/sessions-cli.js",
    "scripts/work-items.js",
    "scripts/install-apply.js",
    "scripts/install-guided.js",
    "scripts/install-plan.js",
    "scripts/ito.js",
    "scripts/list-installed.js",
    "scripts/loop-status.js",
    "scripts/memory.js",
    "scripts/memory-mcp.mjs",
    "scripts/mcp-inventory.js",
    "scripts/nasiko.js",
    "scripts/observability-readiness.js",
    "scripts/plan-canvas.js",
    "scripts/ui-canvas.js",
    "scripts/operator-readiness-dashboard.js",
    "scripts/platform-audit.js",
    "scripts/preview-pack-smoke.js",
    "scripts/release-approval-gate.js",
    "scripts/release-video-suite.js",
    "scripts/skill-create-output.js",
    "scripts/repair.js",
    "scripts/harness-adapter-compliance.js",
    "scripts/lib/grok-harness-adapter.js",
    "scripts/lib/grok-source-identity.js",
    "scripts/grok-install.js",
    "scripts/lib/install-targets/grok-home.js",
    ".grok-plugin",
    "scripts/session-inspect.js",
    "scripts/setup.js",
    "scripts/github-coordination.js",
    "scripts/uninstall.js",
    "scripts/welcome.js",
    "scripts/gemini-adapt-agents.js",
    "scripts/qwen-adapt-agents.js",
    "scripts/gateguard-report.js",
    "scripts/sync-ecc-to-codex.sh",
    "scripts/codex/legacy-sync-state.js",
    "scripts/codex/install-global-git-hooks.sh",
    "scripts/codex/check-codex-global-state.sh",
    "scripts/codex-git-hooks",
    "scripts/codex/check-plugin-cache.js",
    "scripts/codex/merge-codex-config.js",
    "scripts/codex/merge-mcp-config.js",
    ".codex-plugin",
    ".antigravity-plugin",
    ".qoder-plugin",
    "plugins/ecc",
    "scripts/antigravity",
    ".mcp.json",
    "install.sh",
    "install.ps1",
    "schemas",
    "agent.yaml",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "COMMANDS-QUICK-REF.md",
    "CONTRIBUTING.md",
    "VERSION",
    "assets/ecc-icon.svg",
    "assets/hero.png",
    "assets/images/community",
    "docs/CODEX-NAVIGATION-GUIDE.md",
    "docs/COMMAND-AGENT-MAP.md",
    "docs/ROADMAP.md",
    "docs/MISTRAL-VIBE-GUIDE.md",
    "docs/CONTINUE-CLI-GUIDE.md",
    "docs/design/ecc-memory-vault.md",
    "docs/design/context-profiles.md",
    "docs/design/context-carriers.md",
    "docs/design/context-profile-delivery.md",
    "assets/images/sponsors",
  ]
  const exclusionPaths = [
    "!**/__pycache__/**",
    "!**/*.pyc",
    "!**/*.pyo",
    "!**/*.pyd",
    "!**/.pytest_cache/**",
  ]

  const combined = new Set(
    [...modules.flatMap((module) => module.paths || []), ...extraPaths, ...exclusionPaths].map(normalizePublishPath)
  )

  // npm needs an explicit entry to include this gitignored build output.
  const requiredBuildPaths = [".opencode/dist"]

  return [...combined]
    .filter((publishPath) => !isCoveredByAncestor(publishPath, combined))
    .concat(requiredBuildPaths)
    .sort()
}

function main() {
  console.log("\n=== Testing npm publish surface ===\n")

  let passed = 0
  let failed = 0

  const repoRoot = path.join(__dirname, "..", "..")
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")
  )

  const expectedPublishPaths = buildExpectedPublishPaths(repoRoot)
  const actualPublishPaths = packageJson.files.map(normalizePublishPath).sort()

  const tests = [
    ["package.json files align to the module graph and explicit runtime allowlist", () => {
      assert.deepStrictEqual(actualPublishPaths, expectedPublishPaths)
    }],
    ["every scripts/*.js a published command invokes is on the publish surface", () => {
      // commands/ ships in full, so a command that tells an agent to run a script
      // that npm never packages breaks only after install. See issue #3270.
      const publishRoots = new Set(actualPublishPaths)
      const unpublished = collectCommandScriptReferences(repoRoot)
        .filter(({ script }) => !publishRoots.has(script) && !isCoveredByAncestor(script, publishRoots))
        .map(({ script, command }) => `${script} (invoked by commands/${command})`)

      assert.deepStrictEqual(
        [...new Set(unpublished)].sort(),
        [],
        `published commands invoke unpublished scripts: ${[...new Set(unpublished)].join(", ")}`
      )
    }],
    ["npm pack --ignore-scripts publishes the reduced runtime surface (prepack not tested)", () => {
      const cache = fs.mkdtempSync(path.join(os.tmpdir(), "ecc-pack-surface-"))
      let result
      try {
        result = runNpm(["pack", "--dry-run", "--json", "--ignore-scripts", "--offline", "--cache", cache], {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: 60000,
          maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" },
        })
      } finally {
        fs.rmSync(cache, { recursive: true, force: true })
      }
      assert.strictEqual(result.status, 0, result.error?.message || result.stderr)

      const packOutput = JSON.parse(result.stdout)
      const packEntry = getNpmPackEntry(packOutput, packageJson.name)
      const packagedPaths = new Set(packEntry?.files?.map((file) => file.path) ?? [])

      for (const requiredPath of [
        "skills/frontend-design-direction/scripts/check-evidence.js",
        "scripts/eval-harness.js",
        "scripts/lib/eval-harness/index.js",
        "examples/eval-harness/run-example.js",
        "examples/eval-harness/gate.config.json",
        "examples/eval-harness/taskset.json",
        "examples/eval-harness/variants/baseline/run.js",
        "examples/eval-harness/variants/baseline/variant.json",
        "examples/eval-harness/variants/candidate/run.js",
        "examples/eval-harness/variants/candidate/variant.json",
        "examples/eval-harness/variants/reward-hack/run.js",
        "examples/eval-harness/variants/reward-hack/variant.json",
        "scripts/catalog.js",
        "scripts/ci/scan-supply-chain-iocs.js",
        "scripts/ci/supply-chain-advisory-sources.js",
        "scripts/ci/validate-skill-host-compat.js",
        "scripts/ci/validate-skills.js",
        "scripts/ci/validate-grok-pin.js",
        "scripts/consult.js",
    "scripts/astra-review.js",
    "scripts/dsh/generate-hooks-config.js",
        "scripts/profile.js",
        "scripts/lib/context-profiles.js",
        "scripts/lib/context-pack-registry.js",
        "scripts/lib/context-profile-support.js",
        "scripts/lib/context-carriers.js",
        "scripts/lib/context-selection.js",
        "scripts/lib/context-neighbors.js",
        "scripts/lib/context-profile-commands.js",
        "scripts/lib/context-profile-launch.js",
        "scripts/lib/context-profile-proposal.js",
        "scripts/lib/context-profile-native.js",
        "scripts/lib/context-profile-native-discovery.js",
        "scripts/lib/context-profile-native-executable.js",
        "scripts/lib/context-profile-store.js",
        "scripts/lib/context-profile-store-fs.js",
        "schemas/context-profile.schema.json",
        "schemas/context-pack-registry.schema.json",
        "schemas/context-carrier.schema.json",
        "manifests/context-profiles/lean@1.json",
        "manifests/context-profiles/full@1.json",
        "manifests/context-packs/skill-registry@1.json",
        "docs/design/context-profiles.md",
        "docs/design/context-carriers.md",
        "docs/design/context-profile-delivery.md",
        "scripts/control-pane.js",
        "scripts/lib/control-pane/action-output.js",
        "scripts/lib/control-pane/work-item-runner.js",
        "scripts/lib/control-pane/work-item-worker.js",
        "scripts/lib/state-store/file-lock.js",
        "scripts/antigravity/hook-bridge.js",
        "scripts/hooks/antigravity-hook-bridge.js",
        "scripts/hooks/skill-run-tracker.js",
        "scripts/hooks/plan-canvas-pending.js",
        "scripts/lib/antigravity-hook-groups.js",
        "scripts/lib/antigravity-dedupe.js",
        "scripts/lib/antigravity-mcp-identity.js",
        "skills/continuous-learning-v2/agents/observer-lease-expiry.cjs",
        "scripts/feedback.js",
        "scripts/ito.js",
        "scripts/memory.js",
        "scripts/memory-mcp.mjs",
        "scripts/nasiko.js",
        "scripts/lib/nasiko-release.js",
        "scripts/lib/memory-vault-format.js",
        "scripts/lib/memory-vault.js",
        "scripts/lib/hook-session.js",
        "scripts/discussion-audit.js",
        "scripts/operator-readiness-dashboard.js",
        "scripts/preview-pack-smoke.js",
        "scripts/release-approval-gate.js",
        "scripts/release-video-suite.js",
        "scripts/work-items.js",
        "scripts/platform-audit.js",
        "scripts/sync-ecc-to-codex.sh",
        "scripts/codex/legacy-sync-state.js",
        "scripts/codex/install-global-git-hooks.sh",
        "scripts/codex/check-codex-global-state.sh",
        "scripts/codex-git-hooks/pre-commit",
        "scripts/codex-git-hooks/pre-push",
        "scripts/setup.js",
        "scripts/github-coordination.js",
        "scripts/codex/check-plugin-cache.js",
        ".gemini/GEMINI.md",
        ".qwen/QWEN.md",
        ".claude-plugin/plugin.json",
        ".github/PULL_REQUEST_TEMPLATE.md",
        ".codex-plugin/plugin.json",
        ".qoder-plugin/plugin.json",
        ".grok-plugin/plugin.json",
        ".grok-plugin/marketplace.json",
        ".agents/skills/unified-memory/SKILL.md",
        ".agents/skills/unified-memory/agents/openai.yaml",
        ".cursor/skills/unified-memory/SKILL.md",
        "COMMANDS-QUICK-REF.md",
        "CONTRIBUTING.md",
        "plugins/ecc/.codex-plugin/plugin.json",
        "assets/ecc-icon.svg",
        "assets/hero.png",
        "assets/images/community/discord.svg",
        "assets/images/community/heart.svg",
        "docs/CODEX-NAVIGATION-GUIDE.md",
        "docs/COMMAND-AGENT-MAP.md",
        "docs/ROADMAP.md",
        "docs/MISTRAL-VIBE-GUIDE.md",
        "docs/CONTINUE-CLI-GUIDE.md",
        "docs/design/ecc-memory-vault.md",
        "schemas/install-state.schema.json",
        "schemas/memory.schema.json",
        "skills/backend-patterns/SKILL.md",
        "skills/skill-comply/SKILL.md",
        "skills/skill-host-compat/SKILL.md",
        "skills/unified-memory/SKILL.md",
        "scripts/agent-convert.js",
        "scripts/lib/agent-ir.js",
        "scripts/lib/agent-tool-map.js",
        "scripts/lib/agent-emit-pi.js",
        "schemas/agent.schema.json",
      ]) {
        assert.ok(
          packagedPaths.has(requiredPath),
          `npm pack should include ${requiredPath}`
        )
      }

      for (const excludedPath of [
        "contexts/dev.md",
        "examples/CLAUDE.md",
        "plugins/README.md",
        "scripts/ci/catalog.js",
      ]) {
        assert.ok(
          !packagedPaths.has(excludedPath),
          `npm pack should not include ${excludedPath}`
        )
      }

      for (const packagedPath of packagedPaths) {
        assert.ok(
          !packagedPath.includes("__pycache__/"),
          `npm pack should not include Python bytecode cache path ${packagedPath}`
        )
        assert.ok(
          !/\.py[cod]$/.test(packagedPath),
          `npm pack should not include Python bytecode file ${packagedPath}`
        )
        assert.ok(
          !packagedPath.includes(".pytest_cache/"),
          `npm pack should not include pytest cache path ${packagedPath}`
        )
      }
    }],
  ]

  for (const [name, fn] of tests) {
    if (runTest(name, fn)) {
      passed += 1
    } else {
      failed += 1
    }
  }

  console.log(`\nPassed: ${passed}`)
  console.log(`Failed: ${failed}`)
  process.exit(failed > 0 ? 1 : 0)
}

main()
