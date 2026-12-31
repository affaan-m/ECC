/**
 * Tests for OpenCode custom tools
 * 
 * Tests the 7 custom tools: run-tests, check-coverage, security-audit, 
 * format-code, lint-check, git-summary, changed-files
 */

const assert = require("node:assert")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")
const { pathToFileURL } = require("node:url")

function runTest(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  ✓ ${name}`)
      return { passed: 1, failed: 0 }
    })
    .catch((error) => {
      console.log(`  ✗ ${name}`)
      console.error(`    ${error.stack || error.message}`)
      return { passed: 0, failed: 1 }
    })
}

async function loadTools() {
  const repoRoot = path.join(__dirname, "..")
  const buildResult = spawnSync("node", [path.join(repoRoot, "scripts", "build-opencode.js")], {
    cwd: repoRoot,
    encoding: "utf8",
  })
  assert.strictEqual(buildResult.status, 0, buildResult.stderr || buildResult.stdout)
  
  const toolsDir = path.join(repoRoot, ".opencode", "dist", "tools")
  const tools = {}
  
  // Load each tool
  const toolFiles = [
    "format-code.js",
    "lint-check.js",
    "git-summary.js",
    "changed-files.js",
    "run-tests.js",
    "check-coverage.js",
    "security-audit.js",
  ]
  
  for (const toolFile of toolFiles) {
    const toolPath = path.join(toolsDir, toolFile)
    if (fs.existsSync(toolPath)) {
      const toolUrl = pathToFileURL(toolPath).href
      const toolModule = await import(toolUrl)
      const toolName = toolFile.replace(".js", "").replace("-", "")
      tools[toolName] = toolModule.default || toolModule
    }
  }
  
  return tools
}

function createMockContext(projectDir) {
  return {
    worktree: projectDir,
    directory: projectDir,
  }
}

async function withTempProject(files, fn) {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ecc-opencode-tools-"))
  try {
    for (const file of files) {
      const filePath = path.join(projectDir, file)
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, "")
    }
    return await fn(projectDir)
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true })
  }
}

async function main() {
  console.log("\n=== Testing OpenCode custom tools ===\n")

  const tools = await loadTools()
  const tests = []

  // Test format-code tool
  if (tools.formatcode) {
    tests.push([
      "format-code: detects TypeScript formatter",
      async () => withTempProject(
        ["tsconfig.json", "src/index.ts"],
        async (projectDir) => {
          const context = createMockContext(projectDir)
          const result = await tools.formatcode.execute(
            { filePath: "src/index.ts" },
            context
          )
          const parsed = JSON.parse(result)
          assert.strictEqual(parsed.success, true)
          assert.ok(["biome", "prettier"].includes(parsed.formatter))
          assert.ok(parsed.command.includes("src/index.ts"))
        }
      ),
    ])

    tests.push([
      "format-code: normalizes Windows backslash paths to forward slashes",
      async () => withTempProject(
        ["tsconfig.json", "src/index.ts"],
        async (projectDir) => {
          const context = createMockContext(projectDir)
          const result = await tools.formatcode.execute(
            { filePath: "src\\index.ts" },
            context
          )
          const parsed = JSON.parse(result)
          assert.strictEqual(parsed.success, true)
          assert.ok(parsed.command.includes("src/index.ts"), `expected forward slashes in command: ${parsed.command}`)
          assert.ok(!parsed.command.includes("src\\index.ts"), `unexpected backslashes in command: ${parsed.command}`)
        }
      ),
    ])

    tests.push([
      "format-code: detects Python formatter",
      async () => withTempProject(
        ["pyproject.toml", "src/main.py"],
        async (projectDir) => {
          const context = createMockContext(projectDir)
          const result = await tools.formatcode.execute(
            { filePath: "src/main.py" },
            context
          )
          const parsed = JSON.parse(result)
          assert.strictEqual(parsed.success, true)
          assert.strictEqual(parsed.formatter, "black")
          assert.ok(parsed.command.includes("src/main.py"))
        }
      ),
    ])

    tests.push([
      "format-code: handles unsupported file types",
      async () => withTempProject(
        ["README.md"],
        async (projectDir) => {
          const context = createMockContext(projectDir)
          const result = await tools.formatcode.execute(
            { filePath: "README.md" },
            context
          )
          const parsed = JSON.parse(result)
          // .md files are supported by prettier, so this should succeed
          assert.strictEqual(parsed.success, true)
          assert.strictEqual(parsed.formatter, "prettier")
          assert.ok(parsed.command.includes("README.md"))
        }
      ),
    ])
  }

  // Test lint-check tool
  if (tools.lintcheck) {
    tests.push([
      "lint-check: detects ESLint",
      async () => withTempProject(
        [".eslintrc.json", "src/index.ts"],
        async (projectDir) => {
          const context = createMockContext(projectDir)
          const result = await tools.lintcheck.execute(
            { target: "src" },
            context
          )
          const parsed = JSON.parse(result)
          assert.strictEqual(parsed.success, true)
          assert.strictEqual(parsed.linter, "eslint")
          assert.ok(parsed.command.includes("src"))
        }
      ),
    ])

    tests.push([
      "lint-check: detects Biome",
      async () => withTempProject(
        ["biome.json", "src/index.ts"],
        async (projectDir) => {
          const context = createMockContext(projectDir)
          const result = await tools.lintcheck.execute(
            { target: "src" },
            context
          )
          const parsed = JSON.parse(result)
          assert.strictEqual(parsed.success, true)
          assert.strictEqual(parsed.linter, "biome")
          assert.ok(parsed.command.includes("src"))
        }
      ),
    ])
  }

  // Test git-summary tool
  if (tools.gitsummary) {
    tests.push([
      "git-summary: returns git information",
      async () => withTempProject(
        [],
        async (projectDir) => {
          // Initialize git repo
          spawnSync("git", ["init"], { cwd: projectDir })
          spawnSync("git", ["config", "user.email", "test@test.com"], { cwd: projectDir })
          spawnSync("git", ["config", "user.name", "Test"], { cwd: projectDir })
          
          // Create a file and commit
          fs.writeFileSync(path.join(projectDir, "test.txt"), "test")
          spawnSync("git", ["add", "test.txt"], { cwd: projectDir })
          spawnSync("git", ["commit", "-m", "test commit"], { cwd: projectDir })
          
          const context = createMockContext(projectDir)
          const result = await tools.gitsummary.execute(
            { depth: 1, includeDiff: false },
            context
          )
          const parsed = JSON.parse(result)
          assert.ok(parsed.branch)
          assert.ok(parsed.log)
          assert.ok(parsed.log.includes("test commit"))
        }
      ),
    ])
  }

  // Test changed-files tool
  if (tools.changedfiles) {
    tests.push([
      "changed-files: reports an actionable, scrubbed error when plugins/lib is missing",
      async () => withTempProject([], async (projectDir) => {
        const repoRoot = path.join(__dirname, "..")
        const libDir = path.join(repoRoot, ".opencode", "dist", "plugins", "lib")
        const backupDir = path.join(
          repoRoot,
          ".opencode",
          "dist",
          "plugins",
          "lib.missing-store-test-backup"
        )
        fs.renameSync(libDir, backupDir)
        try {
          const context = createMockContext(projectDir)
          await assert.rejects(
            () => tools.changedfiles.execute({}, context),
            (error) => {
              assert.ok(error instanceof Error)
              assert.ok(
                error.message.includes("ecc repair --target opencode"),
                "Expected the error to point at the repair command"
              )
              assert.ok(
                !error.message.includes(repoRoot),
                "Error message must not leak the local filesystem path"
              )
              assert.ok(
                !error.message.includes("Original error"),
                "Error message must not include the raw underlying loader error"
              )
              return true
            }
          )
        } finally {
          fs.renameSync(backupDir, libDir)
        }
      }),
    ])

    tests.push([
      "changed-files: renders tracked changes once plugins/lib is present",
      async () => withTempProject([], async (projectDir) => {
        const repoRoot = path.join(__dirname, "..")
        const storeUrl = pathToFileURL(
          path.join(repoRoot, ".opencode", "dist", "plugins", "lib", "changed-files-store.js")
        ).href
        const store = await import(storeUrl)
        store.initStore(projectDir)
        store.clearChanges()
        store.recordChange("src/example.ts", "modified")
        store.recordChange("src/new-file.ts", "added")

        try {
          const context = createMockContext(projectDir)
          const result = await tools.changedfiles.execute({ format: "json" }, context)
          const parsed = JSON.parse(result)
          assert.strictEqual(parsed.changed, true)
          assert.ok(
            parsed.files.some(
              (f) =>
                f.path === path.normalize("src/example.ts") && f.changeType === "modified"
            )
          )
          assert.ok(
            parsed.files.some(
              (f) => f.path === path.normalize("src/new-file.ts") && f.changeType === "added"
            )
          )
        } finally {
          store.clearChanges()
        }
      }),
    ])
  }

  for (const [lockFile, packageManager, prefix] of [
    ["package-lock.json", "npm", "npm run test --"],
    ["pnpm-lock.yaml", "pnpm", "pnpm test"],
    ["yarn.lock", "yarn", "yarn test"],
    ["bun.lockb", "bun", "bun test"],
  ]) {
    tests.push([
      `run-tests: ${packageManager} forwards Vitest file filters without Jest options`,
      async () => withTempProject([lockFile], async (projectDir) => {
        fs.writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({
          scripts: { test: "vitest run" }, devDependencies: { vitest: "^3.0.0" },
        }))
        const result = JSON.parse(await tools.runtests.execute(
          { pattern: "src/math.test.ts", coverage: true, updateSnapshots: true },
          createMockContext(projectDir)
        ))
        assert.strictEqual(result.testFramework, "vitest")
        assert.strictEqual(result.packageManager, packageManager)
        assert.strictEqual(result.command, `${prefix} --coverage -u src/math.test.ts`)
      }),
    ])
  }

  tests.push([
    "run-tests: retains Jest filtering and unfiltered Vitest commands",
    async () => withTempProject(["package-lock.json"], async (projectDir) => {
      const packagePath = path.join(projectDir, "package.json")
      fs.writeFileSync(packagePath, JSON.stringify({ devDependencies: { jest: "^29.0.0" } }))
      const jest = JSON.parse(await tools.runtests.execute(
        { pattern: "math.test.ts" }, createMockContext(projectDir)
      ))
      assert.strictEqual(jest.command, "npm run test -- --testPathPattern math.test.ts")
      fs.writeFileSync(packagePath, JSON.stringify({ devDependencies: { vitest: "^3.0.0" } }))
      const vitest = JSON.parse(await tools.runtests.execute({}, createMockContext(projectDir)))
      assert.strictEqual(vitest.command, "npm run test")
    }),
  ])

  for (const [installed, option] of [
    ["29.7.0", "--testPathPattern"],
    ["30.0.0", "--testPathPatterns"],
  ]) {
    tests.push([
      `run-tests: uses the pattern option of the installed Jest ${installed}`,
      async () => withTempProject(["package-lock.json"], async (projectDir) => {
        fs.writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ devDependencies: { jest: "*" } }))
        const jestDir = path.join(projectDir, "node_modules", "jest")
        fs.mkdirSync(jestDir, { recursive: true })
        fs.writeFileSync(path.join(jestDir, "package.json"), JSON.stringify({ name: "jest", version: installed }))
        const result = JSON.parse(await tools.runtests.execute(
          { pattern: "math.test.ts" }, createMockContext(projectDir)
        ))
        assert.strictEqual(result.command, `npm run test -- ${option} math.test.ts`)
      }),
    ])
  }

  // Jest's default reporters and Vitest's write coverage-final.json, not coverage-summary.json
  tests.push([
    "check-coverage: reads line coverage from coverage-final.json",
    async () => withTempProject(["coverage/coverage-final.json"], async (projectDir) => {
      const at = line => ({ start: { line, column: 0 }, end: { line, column: 9 } })
      fs.writeFileSync(path.join(projectDir, "coverage/coverage-final.json"), JSON.stringify({
        "/app/a.js": { path: "/app/a.js", statementMap: { 0: at(1), 1: at(1), 2: at(2), 3: at(3) }, s: { 0: 0, 1: 4, 2: 1, 3: 1 } },
        "/app/b.js": { path: "/app/b.js", statementMap: { 0: at(1), 1: at(2) }, s: { 0: 1, 1: 0 } },
        "/app/types.js": { path: "/app/types.js", statementMap: {}, s: {} },
      }))
      const result = JSON.parse(await tools.checkcoverage.execute({ threshold: 75 }, createMockContext(projectDir)))
      assert.strictEqual(result.coverageFile, "coverage/coverage-final.json")
      assert.deepStrictEqual(result.total, { lines: 5, covered: 4, percentage: 80 })
      assert.strictEqual(result.passed, true)
      assert.deepStrictEqual(result.uncoveredFiles, [{ file: "/app/b.js", lines: 2, covered: 1, percentage: 50 }])
    }),
  ])

  tests.push([
    "check-coverage: does not report 0% for a file in an unknown format",
    async () => withTempProject(["coverage/coverage-final.json"], async (projectDir) => {
      fs.writeFileSync(path.join(projectDir, "coverage/coverage-final.json"), "{}")
      const result = JSON.parse(await tools.checkcoverage.execute({}, createMockContext(projectDir)))
      assert.strictEqual(result.success, false)
      assert.strictEqual(result.error, "No coverage report found")
    }),
  ])

  tests.push([
    "check-coverage: skips a malformed report and reads the next one",
    async () => withTempProject(["coverage/coverage-summary.json", "coverage/coverage-final.json"], async (projectDir) => {
      const write = (name, data) => fs.writeFileSync(path.join(projectDir, "coverage", name), JSON.stringify(data))
      write("coverage-summary.json", { "/app/a.js": { statementMap: 7, s: null } })
      write("coverage-final.json", { "/app/a.js": { statementMap: { 0: { start: { line: 1 } } }, s: { 0: 1 } } })
      const result = JSON.parse(await tools.checkcoverage.execute({}, createMockContext(projectDir)))
      assert.strictEqual(result.coverageFile, "coverage/coverage-final.json")
      assert.deepStrictEqual(result.total, { lines: 1, covered: 1, percentage: 100 })
    }),
  ])

  tests.push([
    "check-coverage: does not pass when no lines were measured",
    async () => withTempProject(["coverage/coverage-final.json"], async (projectDir) => {
      fs.writeFileSync(path.join(projectDir, "coverage/coverage-final.json"), JSON.stringify({
        "/app/types.js": { statementMap: {}, s: {} },
      }))
      const result = JSON.parse(await tools.checkcoverage.execute({}, createMockContext(projectDir)))
      assert.deepStrictEqual(result.total, { lines: 0, covered: 0, percentage: 0 })
      assert.strictEqual(result.passed, false)
    }),
  ])

  tests.push([
    "run-tests: unknown frameworks keep positional patterns and watch mode",
    async () => withTempProject([], async (projectDir) => {
      const result = JSON.parse(await tools.runtests.execute(
        { pattern: "spec/example.test.js", watch: true }, createMockContext(projectDir)
      ))
      assert.strictEqual(result.packageManager, "npm")
      assert.strictEqual(result.testFramework, "unknown")
      assert.strictEqual(result.command, "npm run test -- --watch spec/example.test.js")
    }),
  ])

  // Run all tests
  let passed = 0
  let failed = 0
  for (const [name, fn] of tests) {
    const result = await runTest(name, fn)
    passed += result.passed
    failed += result.failed
  }

  console.log(`\nPassed: ${passed}`)
  console.log(`Failed: ${failed}`)
  process.exit(failed > 0 ? 1 : 0)
}

main()
