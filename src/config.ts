// Configuration loader for Fixooly.
// Reads AUTOFIX_* environment variables (with dotenv support) and validates
// required settings. Uses GitHub App authentication (App ID + Private Key).
// Monitored repositories are auto-discovered from App installations.
// Limitations: Only supports environment variable configuration,
//   no config file support.

import { readFileSync } from "fs";

import { config as dotenvConfig } from "dotenv";
import { homedir } from "os";
import { join, resolve } from "path";

import type { ClaudeEffort, Config, LogLevel } from "./types.js";

const VALID_LOG_LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];
const VALID_CLAUDE_EFFORTS: ClaudeEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const DEFAULT_CLAUDE_TIMEOUT_SECONDS = 600;

export function loadConfig(): Config {
  dotenvConfig();

  const appIdStr = process.env.AUTOFIX_APP_ID?.trim();
  if (!appIdStr) {
    throw new Error(
      "Configuration error: AUTOFIX_APP_ID is required."
    );
  }
  const appId = parseInt(appIdStr, 10);
  if (isNaN(appId) || appId <= 0) {
    throw new Error(
      `Configuration error: AUTOFIX_APP_ID must be a positive integer, got "${appIdStr}".`
    );
  }

  const privateKey = loadPrivateKey();

  const pollInterval = parsePositiveInt(
    process.env.AUTOFIX_POLL_INTERVAL,
    120
  );

  const defaultWorkDir = join(homedir(), ".fixooly", "repos");
  // Resolve to absolute path so git worktree paths are unambiguous
  // regardless of process cwd. A relative AUTOFIX_WORK_DIR would otherwise
  // cause worktree add (which runs from the clone dir) and other code
  // (which uses the path from process cwd) to disagree on the location.
  const workDir = resolve(process.env.AUTOFIX_WORK_DIR?.trim() || defaultWorkDir);

  const defaultDbPath = join(homedir(), ".fixooly", "state.db");
  const dbPath = process.env.AUTOFIX_DB_PATH?.trim() || defaultDbPath;

  const pushToken = process.env.AUTOFIX_PUSH_TOKEN?.trim() || null;
  const claudeModel = process.env.AUTOFIX_CLAUDE_MODEL?.trim() || null;
  const claudeEffort = parseClaudeEffort(process.env.AUTOFIX_CLAUDE_EFFORT);
  const claudeTimeoutMs =
    parsePositiveInt(
      process.env.AUTOFIX_CLAUDE_TIMEOUT_SECONDS,
      DEFAULT_CLAUDE_TIMEOUT_SECONDS
    ) * 1000;
  const concurrency = parsePositiveInt(
    process.env.AUTOFIX_CONCURRENCY,
    1
  );
  const logLevel = parseLogLevel(process.env.AUTOFIX_LOG_LEVEL);

  return {
    appId,
    privateKey,
    pushToken,
    pollInterval,
    workDir,
    dbPath,
    claudeModel,
    claudeEffort,
    claudeTimeoutMs,
    concurrency,
    logLevel,
  };
}

function loadPrivateKey(): string {
  const privateKeyPath = process.env.AUTOFIX_PRIVATE_KEY_PATH?.trim();
  const privateKeyEnv = process.env.AUTOFIX_PRIVATE_KEY?.trim();

  if (privateKeyPath) {
    try {
      return readFileSync(privateKeyPath, "utf-8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Configuration error: Failed to read private key from AUTOFIX_PRIVATE_KEY_PATH="${privateKeyPath}": ${message}`
      );
    }
  }

  if (privateKeyEnv) {
    return privateKeyEnv;
  }

  throw new Error(
    "Configuration error: Either AUTOFIX_PRIVATE_KEY_PATH or AUTOFIX_PRIVATE_KEY must be set."
  );
}

function parsePositiveInt(
  value: string | undefined,
  defaultValue: number
): number {
  if (!value || value.trim() === "") {
    return defaultValue;
  }
  const parsed = parseInt(value, 10);
  if (isNaN(parsed) || parsed <= 0) {
    throw new Error(
      `Configuration error: Expected a positive integer but got "${value}".`
    );
  }
  return parsed;
}

function parseClaudeEffort(value: string | undefined): ClaudeEffort | null {
  if (!value || value.trim() === "") {
    return null;
  }
  const effort = value.trim().toLowerCase();
  if (!VALID_CLAUDE_EFFORTS.includes(effort as ClaudeEffort)) {
    throw new Error(
      `Configuration error in parseClaudeEffort: AUTOFIX_CLAUDE_EFFORT must be one of ${VALID_CLAUDE_EFFORTS.join(", ")}, got "${value}".`
    );
  }
  return effort as ClaudeEffort;
}

function parseLogLevel(value: string | undefined): LogLevel {
  const level = (value?.trim().toLowerCase() || "info") as LogLevel;
  if (!VALID_LOG_LEVELS.includes(level)) {
    throw new Error(
      `Configuration error: Invalid log level "${value}". Valid levels: ${VALID_LOG_LEVELS.join(", ")}`
    );
  }
  return level;
}
