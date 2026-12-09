# CLAUDE.md

Instructions for Claude Code when working on this codebase.

## Project Overview

Fixooly is a TypeScript daemon that monitors GitHub PRs for Cursor Bugbot
review comments, parses bug reports, and auto-fixes them using Claude Code
(claude -p). Fixes are committed directly to the PR head branch.

## Tech Stack

- Language: TypeScript (ES2022, Node16 modules)
- Runtime: Node.js >= 18
- Package Manager: npm
- GitHub API: Octokit (via octokit package, GitHub App authentication)
- State: SQLite (via better-sqlite3)
- Config: dotenv
- Fix generation: claude -p CLI with Read, Edit, Bash tools

## Project Structure

    src/
      main.ts              FixoolyDaemon entry point, polling loop
      config.ts            AUTOFIX_* environment variable loader
      types.ts             Shared interfaces (Config, BugbotBug, FixResult, PullRequest)
      logger.ts            Structured logger with level support
      githubClient.ts      Octokit wrapper (GitHub App auth, PR list, review comments)
      bugbotMonitor.ts     Discovers unprocessed cursor[bot] bugs via App installations
      bugParser.ts         Parses Cursor Bugbot comment format into BugbotBug objects
      fixGenerator.ts      Clones repo, creates worktrees, runs claude -p, commits and pushes fixes
      concurrency.ts       ConcurrencyLimiter and KeyedMutex for parallel PR processing
      state.ts             SQLite state tracking (processed_bugs table)

## Build and Run Commands

    npm install          # Install dependencies
    npm run build        # Compile TypeScript to dist/
    npm start            # Run compiled daemon
    npm run dev          # Run with tsx (development)
    npm run typecheck    # Type check without emitting

## Coding Conventions

- ESM modules: all imports use .js extension (e.g. import { X } from "./foo.js")
- lowerCamelCase for variables, functions, properties, and methods
- Structured logging: logger.info("message", { key: value })
- Error messages include function context and relevant parameters
- Comments at file top describe purpose and limitations (in English)
- User-facing text (logs, PR comments) in English
- Git commit messages in English only

## Key Patterns

- Polling daemon: FixoolyDaemon.run() loops with configurable sleep interval,
  interruptible via SIGINT/SIGTERM
- GitHub auth: GitHub App (JWT + installation access tokens via @octokit/auth-app)
- Repository discovery: auto-discovered from App installations (no manual repo/org list)
- Bugbot comment parsing: Regex extraction of BUGBOT_BUG_ID, DESCRIPTION, and
  LOCATIONS markers from cursor[bot] review comments
- Fix generation: claude -p is spawned as a child process with prompt piped via
  stdin; allowed tools are Read, Edit, and limited Bash (git diff/status only)
- State: SQLite processed_bugs table with bug_id PRIMARY KEY prevents duplicates
- Repo cloning: Repos cloned to {workDir}/{owner}/{repo}/; reused with git fetch
- Git worktrees: Each PR gets an isolated worktree at {workDir}/.worktrees/{owner}/{repo}/pr-{number}
  so multiple PRs (even from the same repo) can be fixed in parallel.
  Worktrees left by an interrupted run are removed at daemon startup
- Concurrency: ConcurrencyLimiter controls max parallel claude -p runs;
  KeyedMutex serializes, per repo, every git operation that writes the shared
  clone's .git: clone/fetch, worktree add/remove, and push with its
  rebase-retry fetch. Work inside a single worktree runs unlocked
- Git auth for clone/fetch: Installation access tokens via http.extraheader
- Git push: Uses AUTOFIX_PUSH_TOKEN (classic PAT) if set, otherwise installation
  token. PAT is needed to trigger webhook events for other integrations.

## Important Notes

- The daemon processes PRs in parallel (AUTOFIX_CONCURRENCY, default 1)
- Bug parser depends on Cursor Bugbot comment format which may change
- Fix generator times out claude -p after AUTOFIX_CLAUDE_TIMEOUT_SECONDS (default 10 minutes)
- Git operations have a 2-minute timeout
- Fixes commit directly to the PR head branch (no separate fix branch)
- No dependency on gh CLI or GH_TOKEN; authentication is via GitHub App
- Optional AUTOFIX_PUSH_TOKEN (classic PAT) for git push to trigger webhooks
- Environment variables use AUTOFIX_ prefix
