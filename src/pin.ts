/**
 * Pinned analysis identity (issue #79).
 *
 * Ties the exported findings to the analysis produced by this workflow's scan
 * instead of whichever analysis happens to be current when the fetch starts.
 * Enabled only with `pin-to-analysis: true`; legacy callers never reach here.
 */

import * as fs from "fs";
import { execFileSync } from "child_process";
import { context } from "@actions/github";

import { ActionConfig } from "./config";
import { SonarQubeClient } from "./client";
import { SonarQubeError } from "./errors";

export type PinStatus =
  | "not-default-branch"
  | "invalid-metadata"
  | "branch-override-not-supported"
  | "permission-denied"
  | "task-failed"
  | "no-analysis"
  | "stale-analysis"
  | "revision-mismatch"
  | "incomplete-fetch";

export class PinError extends Error {
  constructor(
    public readonly status: PinStatus,
    message: string,
  ) {
    super(message);
    this.name = "PinError";
  }
}

export interface ReportTaskMetadata {
  ceTaskId: string;
}

export interface PinnedIdentity {
  analysisId: string;
  revision: string;
}

/**
 * Rejections that need no HTTP call: branch input, default-branch ref,
 * and the scanner metadata file.
 */
export function checkPinnedRun(config: ActionConfig): void {
  if (config.branch) {
    throw new PinError(
      "branch-override-not-supported",
      "pin-to-analysis queries SonarQube's main branch for both analysis identity and findings, so it does not support the 'branch' input. Remove 'branch' or disable pin-to-analysis.",
    );
  }

  const defaultBranch = context.payload?.repository?.default_branch;
  if (!defaultBranch) {
    throw new PinError(
      "not-default-branch",
      "GITHUB ref is not a push to the default branch (a pull request, tag, or dispatch without repository metadata). Pinned mode only runs on the default branch.",
    );
  }

  if (context.ref !== `refs/heads/${defaultBranch}`) {
    throw new PinError(
      "not-default-branch",
      `Pinned mode only runs on the default branch '${defaultBranch}', but this run is '${context.ref}'. Align GitHub's default branch with the SonarQube project's main branch.`,
    );
  }
}

export function readReportTask(config: ActionConfig): ReportTaskMetadata {
  const filePath = config.reportTaskPath;
  if (!filePath) {
    throw new PinError(
      "invalid-metadata",
      "report-task-path is required when pin-to-analysis is enabled.",
    );
  }

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PinError(
      "invalid-metadata",
      `Cannot read scanner metadata at '${filePath}': ${detail}. Pass the report-task.txt produced by the scan in this run.`,
    );
  }

  const props = parseProperties(raw);
  const ceTaskId = props.ceTaskId;
  if (!ceTaskId) {
    throw new PinError(
      "invalid-metadata",
      `Scanner metadata at '${filePath}' has no ceTaskId.`,
    );
  }

  const projectKey = props.projectKey;
  if (!projectKey || projectKey !== config.projectKey) {
    throw new PinError(
      "invalid-metadata",
      `Scanner metadata projectKey '${projectKey ?? ""}' does not match the configured project '${config.projectKey}'.`,
    );
  }

  const serverUrl = props.serverUrl;
  if (
    !serverUrl ||
    normalizeUrl(serverUrl) !== normalizeUrl(config.sonarHostUrl)
  ) {
    throw new PinError(
      "invalid-metadata",
      `Scanner metadata serverUrl '${serverUrl ?? ""}' does not match the configured server '${config.sonarHostUrl}'.`,
    );
  }

  return { ceTaskId };
}

/**
 * Resolve the analysis produced by the exact task the scanner enqueued.
 */
export async function resolvePinnedAnalysis(
  client: SonarQubeClient,
  config: ActionConfig,
  metadata: ReportTaskMetadata,
): Promise<PinnedIdentity> {
  const analysisId = await withClientErrors(() =>
    client.waitForCeTask(metadata.ceTaskId),
  );

  const latest = await withClientErrors(() => client.fetchLatestAnalysis());
  if (!latest) {
    throw new PinError(
      "no-analysis",
      `Project '${config.projectKey}' has no analysis.`,
    );
  }

  if (latest.key !== analysisId) {
    throw new PinError(
      "stale-analysis",
      `Task ${metadata.ceTaskId} produced analysis ${analysisId}, but the latest analysis is ${latest.key}. A newer analysis has superseded this run.`,
    );
  }

  const sha = context.sha;
  const head = readHeadSha();
  if (!latest.revision) {
    throw new PinError(
      "revision-mismatch",
      "The latest analysis has no revision. Enable SCM detection in the scanner (do not disable sonar.scm) so the analysis records its commit.",
    );
  }

  if (latest.revision !== sha || latest.revision !== head) {
    throw new PinError(
      "revision-mismatch",
      `Analysis revision '${latest.revision}' does not match GITHUB_SHA '${sha}' and checked-out HEAD '${head}'. Align GitHub's default branch with the SonarQube project's main branch.`,
    );
  }

  return { analysisId, revision: latest.revision };
}

/**
 * Re-check after fetching findings that the same analysis is still current.
 */
export async function verifyPinnedIdentity(
  client: SonarQubeClient,
  config: ActionConfig,
  identity: PinnedIdentity,
): Promise<void> {
  const latest = await withClientErrors(() => client.fetchLatestAnalysis());
  if (!latest) {
    throw new PinError(
      "no-analysis",
      `Project '${config.projectKey}' no longer has an analysis.`,
    );
  }

  if (latest.key !== identity.analysisId) {
    throw new PinError(
      "stale-analysis",
      `Analysis ${identity.analysisId} is no longer the latest (now ${latest.key}). A newer analysis started before the export finished.`,
    );
  }

  if (!latest.revision || latest.revision !== identity.revision) {
    throw new PinError(
      "revision-mismatch",
      `Analysis ${identity.analysisId} revision is now '${latest.revision ?? ""}', expected '${identity.revision}'.`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Java properties file: `key=value`, `#`/`!` comments, blank lines. */
function parseProperties(raw: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) {
      continue;
    }
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    props[trimmed.slice(0, separator).trim()] = trimmed
      .slice(separator + 1)
      .trim();
  }
  return props;
}

function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function readHeadSha(): string {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!head) {
      throw new Error("empty output");
    }
    return head;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PinError(
      "revision-mismatch",
      `Could not read the checked-out HEAD to verify the analysis revision: ${detail}`,
    );
  }
}

async function withClientErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SonarQubeError) {
      if (error.statusCode === 403 || error.code === "PERMISSION_DENIED") {
        throw new PinError(
          "permission-denied",
          `Pinned mode needs Execute Analysis and Browse on the project: ${error.message}`,
        );
      }
      if (
        error.code === "TASK_FAILED" ||
        error.code === "TASK_TIMEOUT" ||
        error.code === "TASK_NOT_FOUND"
      ) {
        throw new PinError("task-failed", error.message);
      }
      // Only reachable from the analyses query: a payload we cannot read
      // cannot be verified, so treat it as having no usable analysis.
      if (error.code === "INVALID_RESPONSE") {
        throw new PinError("no-analysis", error.message);
      }
    }
    throw error;
  }
}
