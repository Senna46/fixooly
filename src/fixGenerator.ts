// Fix generation module for Fixooly.
// Clones the target repository locally, creates an isolated git worktree
// for each PR, runs claude -p with edit and exploration tools to fix
// detected Cursor Bugbot bugs, then commits and pushes the fix directly
// to the PR head branch.
// Uses GitHub App installation tokens for git authentication.
// Includes project structure, documentation, PR diff, changed file contents,
// and related file imports as context for accurate, well-integrated fixes.
// Worktrees allow multiple PRs (even from the same repo) to be fixed in
// parallel without interfering with each other.
// Limitations: Requires git CLI. Claude may not fix all bugs or may
//   introduce new issues.

import { execFile, spawn } from "child_process";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { mkdir, readdir, rm } from "fs/promises";
import { dirname, join, resolve as pathResolve } from "path";
import { promisify } from "util";

import { KeyedMutex } from "./concurrency.js";
import { logger } from "./logger.js";
import type { BugbotBug, Config, FixResult, PullRequest } from "./types.js";

const MAX_DIFF_SIZE = 100_000;
const MAX_FILE_CONTEXT_SIZE = 200_000;
const MAX_RELATED_CONTEXT_SIZE = 100_000;
const MAX_PROJECT_STRUCTURE_SIZE = 5_000;
const MAX_DOC_SIZE = 10_000;

const PROJECT_DOC_FILES = ["CLAUDE.md", "AGENTS.md", "README.md"];

const ALLOWED_TOOLS = [
  "Read",
  "Edit",
  "Bash(git diff *)",
  "Bash(git status *)",
  "Bash(find *)",
  "Bash(grep *)",
  "Bash(rg *)",
  "Bash(ls *)",
  "Bash(cat *)",
  "Bash(head *)",
  "Bash(tail *)",
  "Bash(wc *)",
  "Bash(tree *)",
].join(",");

const COMMIT_MSG_PREFIX = "COMMIT_MSG: ";
const FIX_DETAIL_PREFIX = "FIX_DETAIL: ";

const SIGKILL_GRACE_MS = 5_000;
const MAX_STDOUT_SIZE = 100_000;

// Push race: the head branch can move while claude -p runs (minutes).
// Matches only git's non-fast-forward rejection; permission failures and
// policy rejections ("remote rejected") must not trigger a rebase retry.
const NON_FAST_FORWARD_PATTERN =
  /\[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)|failed to push some refs[\s\S]*fetch first/i;
const MAX_PUSH_REBASE_RETRIES = 2;

const execFileAsync = promisify(execFile);

export class FixGenerator {
  private config: Config;
  private botName: string = "fixooly[bot]";
  private botEmail: string = "fixooly[bot]@users.noreply.github.com";

  // Serializes clone/fetch per repository so concurrent PR fixes on the
  // same repo don't race during the shared-clone setup phase.
  private repoMutex = new KeyedMutex();

  constructor(config: Config) {
    this.config = config;
  }

  setBotIdentity(appSlug: string, botUserId: number): void {
    this.botName = `${appSlug}[bot]`;
    this.botEmail = `${botUserId}+${appSlug}[bot]@users.noreply.github.com`;
  }

  // ============================================================
  // Main: Fix bugs and commit directly to the PR head branch
  // ============================================================

  async fixBugsOnPrBranch(
    pr: PullRequest,
    bugs: BugbotBug[],
    gitToken: string
  ): Promise<FixResult | null> {
    if (bugs.length === 0) {
      logger.info("No bugs to fix.");
      return null;
    }

    let worktreeDir: string | null = null;
    const repoDir = join(this.config.workDir, pr.owner, pr.repo);

    try {
      // Phase 1: Ensure the shared clone exists and is up to date, then
      // create a worktree. Both operations touch the shared .git directory
      // (refs, worktree registry) and are serialized per repo via the mutex.
      worktreeDir = await this.setupRepoAndWorktree(pr, gitToken);

      // Phase 3: Gather context from the worktree
      const prDiff = await this.getPrDiff(worktreeDir, pr);
      const changedFileContents = await this.getChangedFileContents(
        worktreeDir,
        prDiff
      );
      const projectStructure = await this.getProjectStructure(worktreeDir);
      const projectDocs = await this.getProjectDocumentation(worktreeDir);
      const relatedFileContents = await this.getRelatedFileContents(
        worktreeDir,
        bugs,
        new Set(changedFileContents.keys())
      );

      // Phase 4: Generate fix
      const prompt = this.buildFixPrompt(
        bugs,
        prDiff,
        changedFileContents,
        projectStructure,
        projectDocs,
        relatedFileContents
      );

      const claudeOutput = await this.runClaudeFix(
        worktreeDir,
        prompt,
        bugs.length
      );

      // Phase 5: Check for changes and push
      const hasChanges = await this.hasUncommittedChanges(worktreeDir);
      if (!hasChanges) {
        logger.info("Claude did not make any changes. No fix to commit.");
        return null;
      }

      const commitSummary = parseCommitMessage(claudeOutput);
      const commitSha = await this.commitAndPush(
        worktreeDir,
        `${pr.owner}/${pr.repo}`,
        pr.headRef,
        bugs,
        commitSummary,
        gitToken
      );

      const fixDetails = parseFixDetails(claudeOutput);
      const fixedBugs = bugs.map((bug) => ({
        bugId: bug.bugId,
        title: bug.title,
        description: bug.description,
        fixDescription: fixDetails.get(bug.bugId) ?? null,
      }));

      logger.info("Fix generation complete.", {
        branch: pr.headRef,
        commitSha: commitSha.substring(0, 10),
        fixedBugCount: fixedBugs.length,
      });

      return { commitSha, fixedBugs };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Fix generation failed.", {
        owner: pr.owner,
        repo: pr.repo,
        prNumber: pr.number,
        branch: pr.headRef,
        error: sanitizeGitError(message),
      });
      if (error instanceof Error) {
        error.message = sanitizeGitError(error.message);
      }
      throw error;
    } finally {
      if (worktreeDir) {
        await this.cleanupWorktreeWithLock(repoDir, pr, worktreeDir);
      }
    }
  }

  // ============================================================
  // Repository cloning and management (serialized per repo)
  // ============================================================

  // Every git operation that writes the shared clone's refs or worktree
  // registry runs under one per-repo lock: clone/fetch and worktree add
  // here, worktree removal in cleanupWorktreeWithLock, and the push /
  // rebase-retry fetch in commitAndPush. Operations that only touch one
  // worktree (diff, status, add, commit, rebase) run unlocked.
  private async setupRepoAndWorktree(
    pr: PullRequest,
    gitToken: string
  ): Promise<string> {
    const repoKey = `${pr.owner}/${pr.repo}`;
    return this.repoMutex.withLock(repoKey, async () => {
      await this.ensureRepoClone(pr, gitToken);
      const repoDir = join(this.config.workDir, pr.owner, pr.repo);
      return this.prepareWorktree(repoDir, pr);
    });
  }

  // Worktree removal also modifies the shared .git/worktrees registry.
  // Run it under the same per-repo lock.
  private async cleanupWorktreeWithLock(
    repoDir: string,
    pr: PullRequest,
    worktreeDir: string
  ): Promise<void> {
    const repoKey = `${pr.owner}/${pr.repo}`;
    await this.repoMutex.withLock(repoKey, () =>
      this.cleanupWorktree(repoDir, worktreeDir)
    );
  }

  // Remove worktrees left behind when a previous process was stopped
  // mid-fix (launchd restart, crash): its finally block never ran, and a
  // leftover is otherwise only replaced when the same PR is fixed again.
  // Call once at startup, before any fix starts. The single-instance lock
  // guarantees no other daemon is using them, so everything under
  // .worktrees is stale at that point.
  async cleanupStaleWorktrees(): Promise<void> {
    const worktreesRoot = join(this.config.workDir, ".worktrees");
    if (!existsSync(worktreesRoot)) return;

    const staleWorktrees: string[] = [];
    const affectedRepoDirs: string[] = [];
    try {
      for (const owner of await readdir(worktreesRoot, { withFileTypes: true })) {
        if (!owner.isDirectory()) continue;
        const ownerDir = join(worktreesRoot, owner.name);
        for (const repo of await readdir(ownerDir, { withFileTypes: true })) {
          if (!repo.isDirectory()) continue;
          const entries = await readdir(join(ownerDir, repo.name));
          if (entries.length === 0) continue;
          staleWorktrees.push(
            ...entries.map((entry) => `${owner.name}/${repo.name}/${entry}`)
          );
          affectedRepoDirs.push(join(this.config.workDir, owner.name, repo.name));
        }
      }

      await rm(worktreesRoot, { recursive: true, force: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("Failed to remove stale worktrees at startup.", {
        worktreesRoot,
        error: message,
      });
      return;
    }

    // Drop the registrations of the deleted directories from each clone.
    for (const repoDir of affectedRepoDirs) {
      if (!existsSync(join(repoDir, ".git"))) continue;
      try {
        await this.execGit(repoDir, ["worktree", "prune"], null, {
          quiet: true,
        });
      } catch {
        logger.warn("Failed to prune worktree registrations.", { repoDir });
      }
    }

    if (staleWorktrees.length > 0) {
      logger.info(
        `Removed ${staleWorktrees.length} stale worktree(s) left by a previous run.`,
        { worktrees: staleWorktrees }
      );
    }
  }

  private async ensureRepoClone(
    pr: PullRequest,
    gitToken: string
  ): Promise<string> {
    await mkdir(this.config.workDir, { recursive: true });

    const repoDir = join(this.config.workDir, pr.owner, pr.repo);

    if (existsSync(join(repoDir, ".git"))) {
      logger.debug("Fetching latest for existing clone.", { repoDir });
      await this.execGit(repoDir, ["fetch", "--all", "--prune"], gitToken);
    } else {
      logger.info("Cloning repository.", {
        owner: pr.owner,
        repo: pr.repo,
        repoDir,
      });
      await mkdir(join(this.config.workDir, pr.owner), { recursive: true });
      const cloneUrl = `https://github.com/${pr.owner}/${pr.repo}.git`;
      await this.execGit(this.config.workDir, [
        "clone",
        cloneUrl,
        join(pr.owner, pr.repo),
      ], gitToken);
    }

    return repoDir;
  }

  // ============================================================
  // Worktree management
  // ============================================================

  // Create an isolated worktree for the given PR. The worktree starts at
  // the PR's head commit in detached HEAD mode so multiple PRs from the
  // same repo (even the same branch) don't conflict.
  // Caller must hold the repo mutex — this method modifies the shared
  // .git/worktrees registry.
  private async prepareWorktree(
    repoDir: string,
    pr: PullRequest
  ): Promise<string> {
    const worktreeBase = join(
      this.config.workDir,
      ".worktrees",
      pr.owner,
      pr.repo
    );
    await mkdir(worktreeBase, { recursive: true });
    const worktreeDir = join(worktreeBase, `pr-${pr.number}`);

    // Prune stale worktree registrations whose directories no longer
    // exist (e.g. directory deleted manually or by a crashed cleanup
    // that couldn't finish git worktree remove). Without this, a stale
    // registration for the same PR would block worktree add below.
    try {
      await this.execGit(repoDir, ["worktree", "prune"], null, { quiet: true });
    } catch {
      // best-effort; worktree add will fail with a clear message if needed
    }

    // Remove stale worktree from a crashed previous run
    if (existsSync(worktreeDir)) {
      logger.debug("Removing stale worktree from a previous run.", {
        worktreeDir,
      });
      try {
        await this.execGit(repoDir, [
          "worktree",
          "remove",
          "--force",
          worktreeDir,
        ], null, { quiet: true });
      } catch {
        await rm(worktreeDir, { recursive: true, force: true });
        try {
          await this.execGit(repoDir, ["worktree", "prune"], null, { quiet: true });
        } catch {
          // best-effort
        }
      }
    }

    // Create worktree in detached HEAD mode at the PR's head commit.
    // If this fails partway through, clean up immediately so a stale
    // directory or registration doesn't block subsequent attempts.
    try {
      await this.execGit(repoDir, [
        "worktree",
        "add",
        "--detach",
        worktreeDir,
        `origin/${pr.headRef}`,
      ]);
    } catch (error) {
      // Clean up partial state: directory may exist without a valid
      // registration, or the registration may exist without the directory.
      await rm(worktreeDir, { recursive: true, force: true });
      try {
        await this.execGit(repoDir, ["worktree", "prune"], null, { quiet: true });
      } catch {
        // best-effort
      }
      throw error;
    }

    logger.debug("Worktree created.", {
      worktreeDir,
      prNumber: pr.number,
      headRef: pr.headRef,
    });

    return worktreeDir;
  }

  // Remove a worktree after a fix attempt completes (success or failure).
  private async cleanupWorktree(
    repoDir: string,
    worktreeDir: string
  ): Promise<void> {
    try {
      await this.execGit(repoDir, [
        "worktree",
        "remove",
        "--force",
        worktreeDir,
      ], null, { quiet: true });
    } catch {
      // If git worktree remove fails, clean up manually
      try {
        await rm(worktreeDir, { recursive: true, force: true });
        await this.execGit(repoDir, ["worktree", "prune"], null, { quiet: true });
      } catch {
        logger.warn("Failed to clean up worktree.", { worktreeDir });
      }
    }
  }

  // ============================================================
  // Build the fix prompt with all context sections
  // ============================================================

  private buildFixPrompt(
    bugs: BugbotBug[],
    prDiff: string,
    changedFileContents: Map<string, string>,
    projectStructure: string,
    projectDocs: string,
    relatedFileContents: Map<string, string>
  ): string {
    const sections: string[] = [];

    sections.push(
      "You are fixing bugs reported by Cursor Bugbot in this codebase."
    );

    if (projectStructure) {
      sections.push(
        `## Project structure\n\n\`\`\`\n${projectStructure}\n\`\`\``
      );
    }

    if (projectDocs) {
      sections.push(`## Project documentation\n\n${projectDocs}`);
    }

    const bugDescriptions = bugs
      .map(
        (bug, idx) =>
          `${idx + 1}. [${bug.severity.toUpperCase()}] ${bug.title}\n` +
          `   Bug ID: ${bug.bugId}\n` +
          `   File: ${bug.filePath}${
            bug.startLine ? `#L${bug.startLine}` : ""
          }${bug.endLine ? `-L${bug.endLine}` : ""}\n` +
          `   Description: ${bug.description}`
      )
      .join("\n\n");
    sections.push(`## Bugs to fix\n\n${bugDescriptions}`);

    if (prDiff) {
      const truncatedDiff =
        prDiff.length > MAX_DIFF_SIZE
          ? prDiff.substring(0, MAX_DIFF_SIZE) + "\n... (diff truncated)"
          : prDiff;
      sections.push(`## PR diff\n\n\`\`\`diff\n${truncatedDiff}\n\`\`\``);
    }

    if (changedFileContents.size > 0) {
      const entries = [...changedFileContents.entries()]
        .map(([path, content]) => `--- ${path} ---\n${content}`)
        .join("\n\n");
      sections.push(`## Current contents of changed files\n\n${entries}`);
    }

    if (relatedFileContents.size > 0) {
      const entries = [...relatedFileContents.entries()]
        .map(([path, content]) => `--- ${path} ---\n${content}`)
        .join("\n\n");
      sections.push(
        `## Related files (dependencies of bug files)\n\n${entries}`
      );
    }

    sections.push(
      "## Instructions\n\n" +
        "Before making changes, use the available tools (Read, grep, find, ls, tree) to explore the " +
        "codebase and understand how the target files interact with the rest of the project.\n\n" +
        "Fix the identified bugs by making correct, targeted changes. Follow these rules:\n" +
        "- Do NOT create new files. Only modify existing files.\n" +
        "- Focus changes on the files mentioned in the bug reports. Only modify other files if strictly " +
        "necessary for the fix.\n" +
        "- Follow the existing code style, naming conventions, and patterns in the project.\n" +
        "- Ensure your changes are compatible with the rest of the codebase.\n" +
        "- Commit messages are not needed - just make the file changes.\n\n" +
        "After making all changes, output the following lines:\n\n" +
        "1. One summary line:\n" +
        `${COMMIT_MSG_PREFIX}<a concise summary of what was fixed>\n\n` +
        "2. For each bug fixed, one detail line describing the actual change you made (not the bug description):\n" +
        `${FIX_DETAIL_PREFIX}<bug_id> | <brief description of the code change applied>`
    );

    return sections.join("\n\n");
  }

  // ============================================================
  // Run claude -p for fixing bugs
  // ============================================================

  private async runClaudeFix(
    repoDir: string,
    prompt: string,
    bugCount: number
  ): Promise<string> {
    const args = ["-p", "--allowedTools", ALLOWED_TOOLS];

    if (this.config.claudeModel) {
      args.push("--model", this.config.claudeModel);
    }
    if (this.config.claudeEffort) {
      args.push("--effort", this.config.claudeEffort);
    }

    // User settings can pin a lower effort (for example xhigh). The env var
    // outranks both settings and --effort, and it is the only way `max`
    // persists for the process rather than being treated as session-only.
    const claudeEnv = { ...process.env };
    if (this.config.claudeEffort) {
      claudeEnv.CLAUDE_CODE_EFFORT_LEVEL = this.config.claudeEffort;
    }

    logger.info("Running claude -p for fix generation...", {
      bugCount,
      repoDir,
      model: this.config.claudeModel ?? "(default)",
      effort: this.config.claudeEffort ?? "(cli default)",
      timeoutMs: this.config.claudeTimeoutMs,
    });

    return new Promise<string>((resolve, reject) => {
      let settled = false;

      const child = spawn("claude", args, {
        cwd: repoDir,
        stdio: ["pipe", "pipe", "pipe"],
        env: claudeEnv,
      });

      let stdout = "";
      let stderr = "";

      const killTimer = setTimeout(() => {
        if (settled) return;
        logger.warn("claude -p timed out, sending SIGTERM.", {
          timeoutMs: this.config.claudeTimeoutMs,
        });
        child.kill("SIGTERM");
        setTimeout(() => {
          if (settled) return;
          logger.warn("claude -p did not exit after SIGTERM, sending SIGKILL.");
          child.kill("SIGKILL");
        }, SIGKILL_GRACE_MS);
      }, this.config.claudeTimeoutMs);

      child.stdout.on("data", (data: Buffer) => {
        stdout += data.toString();
        if (stdout.length > MAX_STDOUT_SIZE) {
          stdout = stdout.substring(stdout.length - MAX_STDOUT_SIZE);
        }
      });

      child.stderr.on("data", (data: Buffer) => {
        stderr += data.toString();
      });

      child.on("close", (code, signal) => {
        clearTimeout(killTimer);
        if (settled) return;
        settled = true;

        if (signal === "SIGTERM" || signal === "SIGKILL") {
          logger.error("claude -p timed out.", {
            signal,
            timeoutMs: this.config.claudeTimeoutMs,
            stderr: stderr.substring(0, 1000) || "(empty)",
            stdoutTail: stdout.substring(Math.max(0, stdout.length - 1000)) || "(empty)",
          });
          reject(
            new Error(
              `claude -p fix generation timed out after ${this.config.claudeTimeoutMs / 1000}s.`
            )
          );
          return;
        }
        if (code !== 0) {
          logger.error("claude -p exited with non-zero code.", {
            exitCode: code,
            stderr: stderr.substring(0, 1000) || "(empty)",
            stdoutTail: stdout.substring(Math.max(0, stdout.length - 2000)) || "(empty)",
          });
          // The actionable cause (usage limit, expired auth) is printed by the
          // CLI rather than raised as an exit reason, so carry it in the error
          // message — callers classify failures from that message alone.
          reject(
            new Error(
              `claude -p fix generation exited with code ${code}. ${extractFailureDetail(stdout, stderr)}`
            )
          );
          return;
        }
        resolve(stdout);
      });

      child.on("error", (error) => {
        clearTimeout(killTimer);
        if (settled) return;
        settled = true;
        reject(new Error(`claude -p fix generation failed: ${error.message}`));
      });

      child.stdin.write(prompt);
      child.stdin.end();
    });
  }

  // ============================================================
  // Project structure and documentation context
  // ============================================================

  private async getProjectStructure(repoDir: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync(
        "tree",
        [
          "-L",
          "3",
          "-I",
          "node_modules|.git|dist|build|__pycache__|.next|venv|.venv",
        ],
        { cwd: repoDir, timeout: 10_000, maxBuffer: 1024 * 1024 }
      );
      if (stdout.length > MAX_PROJECT_STRUCTURE_SIZE) {
        return (
          stdout.substring(0, MAX_PROJECT_STRUCTURE_SIZE) + "\n... (truncated)"
        );
      }
      return stdout;
    } catch {
      try {
        const { stdout } = await execFileAsync(
          "find",
          [
            ".",
            "-maxdepth",
            "3",
            "-not",
            "-path",
            "*/node_modules/*",
            "-not",
            "-path",
            "*/.git/*",
            "-not",
            "-path",
            "*/dist/*",
            "-not",
            "-path",
            "*/build/*",
          ],
          { cwd: repoDir, timeout: 10_000, maxBuffer: 1024 * 1024 }
        );
        if (stdout.length > MAX_PROJECT_STRUCTURE_SIZE) {
          return (
            stdout.substring(0, MAX_PROJECT_STRUCTURE_SIZE) +
            "\n... (truncated)"
          );
        }
        return stdout;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("Failed to get project structure.", {
          error: message,
          repoDir,
        });
        return "";
      }
    }
  }

  private async getProjectDocumentation(repoDir: string): Promise<string> {
    const sections: string[] = [];

    for (const fileName of PROJECT_DOC_FILES) {
      const filePath = join(repoDir, fileName);
      try {
        if (!existsSync(filePath)) continue;
        let content = await readFile(filePath, "utf-8");
        if (content.length > MAX_DOC_SIZE) {
          content = content.substring(0, MAX_DOC_SIZE) + "\n... (truncated)";
        }
        sections.push(`### ${fileName}\n\n${content}`);
        logger.debug(`Loaded project documentation: ${fileName}`, {
          size: content.length,
        });
      } catch {
        logger.debug(`Could not read project documentation: ${fileName}`);
      }
    }

    return sections.join("\n\n");
  }

  // ============================================================
  // Related files: imports from bug-targeted files
  // ============================================================

  private async getRelatedFileContents(
    repoDir: string,
    bugs: BugbotBug[],
    excludePaths: Set<string>
  ): Promise<Map<string, string>> {
    const bugFilePaths = [...new Set(bugs.map((b) => b.filePath))];
    const importedPaths = new Set<string>();

    for (const bugFilePath of bugFilePaths) {
      const absolutePath = safeResolvePath(repoDir, bugFilePath);
      if (!absolutePath) continue;

      try {
        const content = await readFile(absolutePath, "utf-8");
        const imports = extractImportPaths(content);
        const bugFileDir = dirname(bugFilePath);

        for (const importPath of imports) {
          const resolved = this.resolveImportPath(
            repoDir,
            bugFileDir,
            importPath
          );
          if (resolved && !excludePaths.has(resolved)) {
            importedPaths.add(resolved);
          }
        }
      } catch {
        logger.debug("Could not read bug file for import analysis.", {
          filePath: bugFilePath,
        });
      }
    }

    const contents = new Map<string, string>();
    let totalSize = 0;

    for (const filePath of importedPaths) {
      if (totalSize >= MAX_RELATED_CONTEXT_SIZE) break;

      const absolutePath = safeResolvePath(repoDir, filePath);
      if (!absolutePath) continue;

      try {
        const content = await readFile(absolutePath, "utf-8");
        const remainingBudget = MAX_RELATED_CONTEXT_SIZE - totalSize;
        if (content.length > remainingBudget) {
          contents.set(
            filePath,
            content.substring(0, remainingBudget) + "\n... (truncated)"
          );
          totalSize = MAX_RELATED_CONTEXT_SIZE;
        } else {
          contents.set(filePath, content);
          totalSize += content.length;
        }
      } catch {
        logger.debug("Could not read related file, skipping.", { filePath });
      }
    }

    if (contents.size > 0) {
      logger.info(`Loaded ${contents.size} related file(s) as context.`, {
        filePaths: [...contents.keys()],
        totalSize,
      });
    }

    return contents;
  }

  private resolveImportPath(
    repoDir: string,
    fromDir: string,
    importPath: string
  ): string | null {
    if (!importPath.startsWith(".")) return null;

    const resolvedRelative = join(fromDir, importPath);

    if (!safeResolvePath(repoDir, resolvedRelative)) return null;

    const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"];
    for (const ext of extensions) {
      const candidate = resolvedRelative + ext;
      if (existsSync(join(repoDir, candidate))) {
        return candidate;
      }
    }

    // In TypeScript projects, .js imports often map to .ts source files
    if (importPath.endsWith(".js")) {
      const tsVariants = [
        resolvedRelative.replace(/\.js$/, ".ts"),
        resolvedRelative.replace(/\.js$/, ".tsx"),
      ];
      for (const candidate of tsVariants) {
        if (existsSync(join(repoDir, candidate))) {
          return candidate;
        }
      }
    }

    const indexFiles = ["index.ts", "index.tsx", "index.js", "index.jsx"];
    for (const indexFile of indexFiles) {
      const candidate = join(resolvedRelative, indexFile);
      if (existsSync(join(repoDir, candidate))) {
        return candidate;
      }
    }

    return null;
  }

  // ============================================================
  // PR context: diff and changed file contents
  // ============================================================

  // Local-only: origin/<baseRef> was fetched during setup, so no token.
  private async getPrDiff(dir: string, pr: PullRequest): Promise<string> {
    try {
      const diff = await this.execGit(dir, [
        "diff",
        `origin/${pr.baseRef}...HEAD`,
      ]);

      logger.info("Retrieved PR diff.", {
        diffLength: diff.length,
        baseRef: pr.baseRef,
      });

      return diff;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("Failed to retrieve PR diff, continuing without it.", {
        error: sanitizeGitError(message),
        baseRef: pr.baseRef,
      });
      return "";
    }
  }

  private async getChangedFileContents(
    repoDir: string,
    prDiff: string
  ): Promise<Map<string, string>> {
    const filePaths = extractChangedFilePaths(prDiff);
    const contents = new Map<string, string>();
    let totalSize = 0;

    for (const filePath of filePaths) {
      if (totalSize >= MAX_FILE_CONTEXT_SIZE) {
        logger.debug(
          "File context size limit reached, skipping remaining files.",
          {
            totalSize,
            limit: MAX_FILE_CONTEXT_SIZE,
            skippedFile: filePath,
          }
        );
        break;
      }

      const absolutePath = safeResolvePath(repoDir, filePath);
      if (!absolutePath) continue;

      try {
        const content = await readFile(absolutePath, "utf-8");
        const remainingBudget = MAX_FILE_CONTEXT_SIZE - totalSize;
        if (content.length > remainingBudget) {
          contents.set(
            filePath,
            content.substring(0, remainingBudget) + "\n... (truncated)"
          );
          totalSize = MAX_FILE_CONTEXT_SIZE;
        } else {
          contents.set(filePath, content);
          totalSize += content.length;
        }
      } catch {
        logger.debug("Could not read changed file, skipping.", { filePath });
      }
    }

    if (contents.size > 0) {
      logger.info(`Loaded ${contents.size} changed file(s) as context.`, {
        filePaths: [...contents.keys()],
        totalSize,
      });
    }

    return contents;
  }

  // ============================================================
  // Git operations
  // ============================================================

  private async hasUncommittedChanges(dir: string): Promise<boolean> {
    const result = await this.execGit(dir, ["status", "--porcelain"]);
    return result.trim().length > 0;
  }

  private async commitAndPush(
    dir: string,
    repoKey: string,
    branchName: string,
    bugs: BugbotBug[],
    commitSummary: string | null,
    gitToken: string
  ): Promise<string> {
    await this.execGit(dir, ["add", "-A"]);

    const title = commitSummary
      ? commitSummary
      : bugs.length === 1
      ? bugs[0].title
      : "Fix Cursor Bugbot issues";

    const bugTitles = bugs.map((b) => `- ${b.title}`).join("\n");
    const commitMessage = `${title}\n\n${bugTitles}\n\nApplied via Fixooly`;

    await this.execGit(dir, [
      "-c", `user.name=${this.botName}`,
      "-c", `user.email=${this.botEmail}`,
      "commit", "-m", commitMessage,
    ]);

    // Push and the rebase-retry fetch write refs/remotes/origin/* in the
    // shared clone's .git (a successful push records the new remote tip
    // too), so they take the per-repo lock like clone/fetch and worktree
    // setup. The rebase between them is local and short, so the whole
    // retry loop runs under the lock.
    await this.repoMutex.withLock(repoKey, () =>
      this.pushWithRebaseRetry(dir, branchName, gitToken)
    );

    // Read the sha only after pushing: a rebase retry rewrites the commit.
    return (await this.execGit(dir, ["rev-parse", "HEAD"])).trim();
  }

  private async pushBranch(
    dir: string,
    branchName: string,
    gitToken: string
  ): Promise<void> {
    // Worktrees operate in detached HEAD, so push HEAD to the remote branch.
    const pushToken = this.config.pushToken ?? gitToken;
    await this.execGit(
      dir,
      ["push", "origin", `HEAD:refs/heads/${branchName}`],
      pushToken
    );
  }

  // Push, and when the branch moved while the fix was being generated
  // (someone pushed during the claude -p run), rebase the fix commit onto
  // the new tip and try again instead of discarding a finished generation.
  // A rebase conflict aborts cleanly and rethrows the original push error
  // so the normal retry policy takes over.
  // Caller must hold the repo mutex (see commitAndPush).
  private async pushWithRebaseRetry(
    dir: string,
    branchName: string,
    gitToken: string
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.pushBranch(dir, branchName, gitToken);
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          attempt >= MAX_PUSH_REBASE_RETRIES ||
          !NON_FAST_FORWARD_PATTERN.test(message)
        ) {
          throw error;
        }

        logger.warn(
          "Push rejected because the branch moved. Rebasing fix onto the new tip and retrying.",
          { branchName, attempt: attempt + 1 }
        );

        await this.execGit(dir, ["fetch", "origin", branchName], gitToken);
        try {
          await this.execGit(dir, [
            "-c", `user.name=${this.botName}`,
            "-c", `user.email=${this.botEmail}`,
            "rebase", `origin/${branchName}`,
          ]);
        } catch {
          try {
            await this.execGit(dir, ["rebase", "--abort"]);
          } catch {
            logger.warn("git rebase --abort failed; worktree will be cleaned up.", {
              branchName,
            });
          }
          logger.warn(
            "Fix conflicts with the new branch tip. Falling back to a fresh generation.",
            { branchName }
          );
          throw error;
        }
      }
    }
  }

  // quiet: the caller expects this command may fail and handles it (e.g.
  // best-effort worktree cleanup), so log the failure at debug, not error.
  private async execGit(
    cwd: string,
    args: string[],
    token: string | null = null,
    options: { quiet?: boolean } = {}
  ): Promise<string> {
    logger.debug(`git ${args.join(" ")}`, { cwd });
    const authArgs = buildGitAuthArgs(token);
    const fullArgs = [...authArgs, ...args];
    try {
      const { stdout } = await execFileAsync("git", fullArgs, {
        cwd,
        maxBuffer: 10 * 1024 * 1024,
        timeout: 2 * 60 * 1000,
      });
      return stdout;
    } catch (error) {
      const execError = error as { message?: string; stderr?: string; stdout?: string; code?: number | string };
      const log = options.quiet ? logger.debug : logger.error;
      log(`git ${args.join(" ")} failed.`, {
        cwd,
        exitCode: execError.code,
        stderr: sanitizeGitError(execError.stderr?.trim() || "(empty)"),
        stdout: sanitizeGitError(execError.stdout?.trim() || "(empty)"),
      });
      if (execError.stderr) {
        execError.stderr = sanitizeGitError(execError.stderr);
      }
      if (execError.stdout) {
        execError.stdout = sanitizeGitError(execError.stdout);
      }
      if (execError.message) {
        execError.message = sanitizeGitError(execError.message);
      }
      throw error;
    }
  }
}

// ============================================================
// Utility: build git auth header args from a token
// ============================================================

function buildGitAuthArgs(token: string | null): string[] {
  if (!token) return [];
  const encoded = Buffer.from(
    `x-access-token:${token}`
  ).toString("base64");
  return ["-c", `http.https://github.com/.extraheader=Authorization: basic ${encoded}`];
}

// ============================================================
// Utility: extract changed file paths from a unified diff
// ============================================================

function extractChangedFilePaths(diff: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();

  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) {
      const filePath = line.substring(6);
      if (!seen.has(filePath)) {
        seen.add(filePath);
        paths.push(filePath);
      }
    }
  }

  return paths;
}

// ============================================================
// Utility: extract relative import/require paths from source code
// ============================================================

function extractImportPaths(source: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();

  const fromRegex = /from\s+["']([^"']+)["']/g;
  const requireRegex = /require\s*\(\s*["']([^"']+)["']\s*\)/g;

  for (const regex of [fromRegex, requireRegex]) {
    let match;
    while ((match = regex.exec(source)) !== null) {
      const importPath = match[1];
      if (importPath.startsWith(".") && !seen.has(importPath)) {
        seen.add(importPath);
        paths.push(importPath);
      }
    }
  }

  return paths;
}

// ============================================================
// Utility: safe path resolution with traversal prevention
// ============================================================

function safeResolvePath(baseDir: string, relativePath: string): string | null {
  const normalizedBase = pathResolve(baseDir);
  const resolved = pathResolve(normalizedBase, relativePath);
  if (
    !resolved.startsWith(normalizedBase + "/") &&
    resolved !== normalizedBase
  ) {
    logger.warn("Path traversal attempt blocked.", {
      baseDir,
      relativePath,
      resolved,
    });
    return null;
  }
  return resolved;
}

// ============================================================
// Utility: extract searchable text from claude -p output
// ============================================================

function extractSearchableText(claudeOutput: string): string {
  const trimmed = claudeOutput.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed.result === "string") {
        return parsed.result;
      }
    } catch {
      // fall through to JSONL line scanning
    }
  }

  // Try JSONL: find the last line with a result field.
  // This also handles truncated output where the leading { or [ was stripped,
  // since individual JSONL lines near the end remain intact.
  const jsonLines = trimmed.split("\n");
  for (let i = jsonLines.length - 1; i >= 0; i--) {
    const line = jsonLines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed.result === "string") {
        return parsed.result;
      }
    } catch {
      continue;
    }
  }

  return claudeOutput;
}

// ============================================================
// Utility: parse COMMIT_MSG from claude -p output
// ============================================================

function parseCommitMessage(claudeOutput: string): string | null {
  const textToSearch = extractSearchableText(claudeOutput);

  const lines = textToSearch.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith(COMMIT_MSG_PREFIX)) {
      const message = line.substring(COMMIT_MSG_PREFIX.length).trim();
      if (message.length > 0) {
        return message;
      }
    }
  }

  return null;
}

// ============================================================
// Utility: parse per-bug FIX_DETAIL lines from claude -p output
// ============================================================

function parseFixDetails(claudeOutput: string): Map<string, string> {
  const details = new Map<string, string>();
  const textToSearch = extractSearchableText(claudeOutput);

  for (const line of textToSearch.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith(FIX_DETAIL_PREFIX)) {
      const content = trimmed.substring(FIX_DETAIL_PREFIX.length).trim();
      const separatorIndex = content.indexOf("|");
      if (separatorIndex > 0) {
        const bugId = content.substring(0, separatorIndex).trim();
        const fixDescription = content.substring(separatorIndex + 1).trim();
        if (bugId && fixDescription) {
          details.set(bugId, fixDescription);
        }
      }
    }
  }

  return details;
}

// ============================================================
// Utility: pull the actionable tail out of a failed claude -p run
// ============================================================

const MAX_FAILURE_DETAIL_CHARS = 500;

function extractFailureDetail(stdout: string, stderr: string): string {
  const source = stderr.trim() || stdout.trim();
  if (!source) return "(no output)";
  return source.length > MAX_FAILURE_DETAIL_CHARS
    ? source.slice(-MAX_FAILURE_DETAIL_CHARS)
    : source;
}

// ============================================================
// Utility: strip leaked tokens from git error messages
// ============================================================

export function sanitizeGitError(message: string): string {
  return message
    .replace(/x-access-token:[^\s@]+/g, "x-access-token:[REDACTED]")
    .replace(/http\.[^\s]*\.extraheader=Authorization: basic [A-Za-z0-9+/=]+/g, "http.extraheader=[REDACTED]")
    .replace(/Authorization: basic [A-Za-z0-9+/=]+/g, "Authorization: basic [REDACTED]");
}
