// Data models and type definitions for Fixooly.
// Defines shared interfaces for configuration, parsed Cursor Bugbot
// bug reports, fix results, and PR metadata.
// Limitations: BugbotBug fields depend on the Cursor Bugbot comment
//   format which may change without notice.

// ============================================================
// Configuration
// ============================================================

export interface Config {
  appId: number;
  privateKey: string;
  pushToken: string | null;
  pollInterval: number;
  workDir: string;
  dbPath: string;
  claudeModel: string | null;
  claudeEffort: ClaudeEffort | null;
  claudeTimeoutMs: number;
  concurrency: number;
  logLevel: LogLevel;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

// Effort levels accepted by `claude --effort`. `max` is the deepest level
// and is session-scoped unless also passed as CLAUDE_CODE_EFFORT_LEVEL.
export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

// ============================================================
// GitHub PR Data
// ============================================================

export interface PullRequest {
  owner: string;
  repo: string;
  number: number;
  title: string;
  headRef: string;
  baseRef: string;
  headSha: string;
  htmlUrl: string;
}

// ============================================================
// Cursor Bugbot Bug Report
// ============================================================

export type BugSeverity = "low" | "medium" | "high" | "critical";

export interface BugbotBug {
  bugId: string;
  title: string;
  severity: BugSeverity;
  description: string;
  filePath: string;
  startLine: number | null;
  endLine: number | null;
  commitId: string;
  reviewCommentId: number;
}

// Represents a set of unprocessed bugs for a single PR
export interface PrBugReport {
  pr: PullRequest;
  bugs: BugbotBug[];
}

// ============================================================
// Fix Generation
// ============================================================

export interface FixResult {
  commitSha: string;
  fixedBugs: Array<{
    bugId: string;
    title: string;
    description: string;
    fixDescription: string | null;
  }>;
}

// ============================================================
// State (DB Records)
// ============================================================

export interface ProcessedBugRecord {
  bugId: string;
  repo: string;
  prNumber: number;
  processedAt: string;
  fixCommitSha: string | null;
}
