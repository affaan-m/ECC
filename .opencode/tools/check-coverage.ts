/**
 * Check Coverage Tool
 *
 * Custom OpenCode tool to analyze test coverage and report on gaps.
 * Supports common coverage report formats.
 */

import { tool, type ToolDefinition } from "./tool.ts"
import * as path from "path"
import * as fs from "fs"

const checkCoverageTool: ToolDefinition = tool({
  description:
    "Check test coverage against a threshold and identify files with low coverage. Reads coverage reports from common locations.",
  args: {
    threshold: tool.schema
      .number()
      .optional()
      .describe("Minimum coverage percentage required (default: 80)"),
    showUncovered: tool.schema
      .boolean()
      .optional()
      .describe("Show list of uncovered files (default: true)"),
    format: tool.schema
      .enum(["summary", "detailed", "json"])
      .optional()
      .describe("Output format (default: summary)"),
  },
  async execute(args, context) {
    const threshold = args.threshold ?? 80
    const showUncovered = args.showUncovered ?? true
    const format = args.format ?? "summary"
    const cwd = context.worktree || context.directory

    // Look for coverage reports
    const coveragePaths = [
      "coverage/coverage-summary.json",
      "coverage/lcov-report/index.html",
      "coverage/coverage-final.json",
      ".nyc_output/coverage.json",
    ]

    let coverageData: CoverageSummary | null = null
    let coverageFile: string | null = null

    for (const coveragePath of coveragePaths) {
      const fullPath = path.join(cwd, coveragePath)
      if (fs.existsSync(fullPath) && coveragePath.endsWith(".json")) {
        try {
          const content = JSON.parse(fs.readFileSync(fullPath, "utf-8"))
          coverageData = parseCoverageData(content)
          if (coverageData) {
            coverageFile = coveragePath
            break
          }
        } catch {
          // Continue to next file
        }
      }
    }

    if (!coverageData) {
      return JSON.stringify({
        success: false,
        error: "No coverage report found",
        suggestion:
          "Run tests with coverage first: npm test -- --coverage",
        searchedPaths: coveragePaths,
      })
    }

    const passed = coverageData.total.percentage >= threshold
    const uncoveredFiles = coverageData.files.filter(
      (f) => f.percentage < threshold
    )

    const result: CoverageResult = {
      success: passed,
      threshold,
      coverageFile,
      total: coverageData.total,
      passed,
    }

    if (format === "detailed" || (showUncovered && uncoveredFiles.length > 0)) {
      result.uncoveredFiles = uncoveredFiles.slice(0, 20) // Limit to 20 files
      result.uncoveredCount = uncoveredFiles.length
    }

    if (format === "json") {
      result.rawData = coverageData
    }

    if (!passed) {
      result.suggestion = `Coverage is ${coverageData.total.percentage.toFixed(1)}% which is below the ${threshold}% threshold. Focus on these files:\n${uncoveredFiles
        .slice(0, 5)
        .map((f) => `- ${f.file}: ${f.percentage.toFixed(1)}%`)
        .join("\n")}`
    }

    return JSON.stringify(result)
  },
})

export default checkCoverageTool

interface CoverageSummary {
  total: {
    lines: number
    covered: number
    percentage: number
  }
  files: Array<{
    file: string
    lines: number
    covered: number
    percentage: number
  }>
}

interface CoverageResult {
  success: boolean
  threshold: number
  coverageFile: string | null
  total: CoverageSummary["total"]
  passed: boolean
  uncoveredFiles?: CoverageSummary["files"]
  uncoveredCount?: number
  rawData?: CoverageSummary
  suggestion?: string
}

interface IstanbulFileCoverage {
  statementMap: Record<string, { start: { line: number } }>
  s: Record<string, number>
}

function parseCoverageData(data: unknown): CoverageSummary | null {
  if (typeof data !== "object" || data === null) return null

  // Handle the summary format (coverage-summary.json)
  if ("total" in data) {
    const istanbulData = data as Record<string, unknown>
    const total = istanbulData.total as Record<string, { total: number; covered: number }>

    const files: CoverageSummary["files"] = []

    for (const [key, value] of Object.entries(istanbulData)) {
      if (key !== "total" && typeof value === "object" && value !== null) {
        const fileData = value as Record<string, { total: number; covered: number }>
        if (fileData.lines) {
          files.push({
            file: key,
            lines: fileData.lines.total,
            covered: fileData.lines.covered,
            percentage: fileData.lines.total > 0
              ? (fileData.lines.covered / fileData.lines.total) * 100
              : 100,
          })
        }
      }
    }

    return {
      total: {
        lines: total.lines?.total || 0,
        covered: total.lines?.covered || 0,
        percentage: total.lines?.total
          ? (total.lines.covered / total.lines.total) * 100
          : 0,
      },
      files,
    }
  }

  // Handle the per-file format (coverage-final.json), which has no totals
  const files = Object.entries(data)
    .filter(([, value]) => isIstanbulFileCoverage(value))
    .map(([file, value]) => ({ file, ...countLines(value) }))
  if (files.length === 0) return null

  const lines = files.reduce((sum, f) => sum + f.lines, 0)
  const covered = files.reduce((sum, f) => sum + f.covered, 0)
  // As for the summary format, nothing measured is 0%, not a pass
  return { total: { lines, covered, percentage: lines > 0 ? toPercentage(covered, lines) : 0 }, files }
}

function isIstanbulFileCoverage(value: unknown): value is IstanbulFileCoverage {
  if (!isRecord(value) || !isRecord(value.statementMap) || !isRecord(value.s)) return false
  const counts = value.s
  return Object.entries(value.statementMap).every(([id, location]) =>
    isRecord(location) && isRecord(location.start) &&
    typeof location.start.line === "number" && typeof counts[id] === "number"
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Istanbul's line coverage: a line counts when a statement starts on it, and is
// covered when any of those statements ran.
function countLines(coverage: IstanbulFileCoverage) {
  const lineCovered = new Map<number, boolean>()
  for (const [id, { start }] of Object.entries(coverage.statementMap)) {
    lineCovered.set(start.line, lineCovered.get(start.line) || coverage.s[id] > 0)
  }
  const lines = lineCovered.size
  const covered = [...lineCovered.values()].filter(Boolean).length
  return { lines, covered, percentage: toPercentage(covered, lines) }
}

function toPercentage(covered: number, lines: number): number {
  return lines > 0 ? (covered / lines) * 100 : 100
}
