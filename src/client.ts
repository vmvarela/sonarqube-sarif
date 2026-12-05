import axios, { AxiosInstance } from "axios";
import * as core from "@actions/core";
import {
  RuleDescriptionSection,
  SonarQubeSearchResponse,
  SonarQubeRule,
  SonarQubeIssue,
  SonarQubeComponent,
  SonarQubeHotspot,
  SonarQubeImpact,
} from "./sonarqube-types";
import { ActionConfig } from "./config";
import {
  SonarQubeError,
  createHttpError,
  createConnectionError,
  createValidationError,
} from "./errors";
import { ProcessingMetrics } from "./stats";

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const MAX_PAGE_SIZE = 500;
const MAX_PAGES = 100; // Safety limit to prevent infinite loops
const SONARQUBE_MAX_RESULTS = 10_000; // SonarQube Elasticsearch hard cap
const ISSUE_TYPES = ["BUG", "VULNERABILITY", "CODE_SMELL"] as const;
const MAX_DATE_BISECT_DEPTH = 16; // Prevents infinite recursion on same-timestamp clusters

/** Format a Date (or epoch ms) to SonarQube's expected datetime string: `yyyy-MM-ddTHH:mm:ss+0000` */
function toSonarQubeDate(value: Date | number): string {
  const d = typeof value === "number" ? new Date(value) : value;
  return d.toISOString().replace(/\.\d{3}Z$/, "+0000");
}
const API_ENDPOINTS = {
  ISSUES_SEARCH: "/api/issues/search",
  HOTSPOTS_SEARCH: "/api/hotspots/search",
  RULES_SHOW: "/api/rules/show",
  CE_COMPONENT: "/api/ce/component",
  CE_TASK: "/api/ce/task",
  PROJECT_ANALYSES: "/api/project_analyses/search",
} as const;

/**
 * vulnerabilityProbability → SECURITY impact severity, which drives filters,
 * stats and the SARIF security-severity. Unknown probabilities fall back to
 * MEDIUM so a server surprise cannot produce an unscored hotspot.
 */
const HOTSPOT_IMPACT_BY_PROBABILITY: Partial<
  Record<
    SonarQubeHotspot["vulnerabilityProbability"],
    SonarQubeImpact["severity"]
  >
> = {
  HIGH: "HIGH",
  MEDIUM: "MEDIUM",
  LOW: "LOW",
};

const TASK_STATUS = {
  SUCCESS: "SUCCESS",
  FAILED: "FAILED",
  CANCELED: "CANCELED",
  PENDING: "PENDING",
  IN_PROGRESS: "IN_PROGRESS",
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// Retry constants
// ─────────────────────────────────────────────────────────────────────────────

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000; // 1s → 2s → 4s
const JITTER_FACTOR = 0.2; // ±20% randomisation to avoid thundering herd

/** HTTP status codes that indicate a transient failure worth retrying. */
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

/** Network-level error codes that are safe to retry. */
const RETRYABLE_ERROR_CODES = new Set(["ETIMEDOUT", "ECONNRESET"]);

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

interface IssuesSearchParams {
  componentKeys: string;
  ps: number;
  p: number;
  resolved?: string;
  branch?: string;
  types?: string;
  createdAfter?: string;
  createdBefore?: string;
  s?: string;
  asc?: string;
}

interface NormalizedResponse {
  pagingTotal?: number;
  issues: SonarQubeSearchResponse["issues"];
  components: SonarQubeSearchResponse["components"];
  rules: SonarQubeSearchResponse["rules"];
}

interface HotspotsSearchParams {
  project: string;
  ps: number;
  p: number;
  status?: string;
  branch?: string;
}

interface NormalizedHotspots {
  pagingTotal?: number;
  hotspots: SonarQubeHotspot[];
  components: SonarQubeComponent[];
}

/** Hotspots normalized to the issue model, with their rule details. */
export interface HotspotCollection {
  issues: SonarQubeIssue[];
  components: SonarQubeComponent[];
  rules: SonarQubeRule[];
}

type SonarApiErrorPayload = {
  errors?: Array<{ msg?: string }>;
};

interface CollectedIssues {
  issues: SonarQubeSearchResponse["issues"];
  componentMap: Map<string, SonarQubeSearchResponse["components"][0]>;
  ruleMap: Map<string, SonarQubeSearchResponse["rules"][0]>;
}

interface CeTask {
  status?: string;
  analysisId?: string;
}

export interface LatestAnalysis {
  key: string;
  revision?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Utility Functions
// ─────────────────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeToArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) {
    return value as T[];
  }
  if (isRecord(value)) {
    return Object.values(value) as T[];
  }
  return [];
}

function normalizeDescriptionSections(
  value: unknown,
): RuleDescriptionSection[] | undefined {
  const sections = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.descriptionSections)
      ? value.descriptionSections
      : undefined;
  if (!sections) return undefined;

  const valid = sections.filter(
    (section): section is RuleDescriptionSection =>
      isRecord(section) &&
      typeof section.key === "string" &&
      typeof section.content === "string",
  );
  return valid.length > 0 ? valid : undefined;
}

function extractSonarErrors(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;

  const errors = (payload as SonarApiErrorPayload).errors;
  if (!Array.isArray(errors) || errors.length === 0) return undefined;

  const msgs = errors
    .map((e) => (e && typeof e.msg === "string" ? e.msg : undefined))
    .filter((m): m is string => Boolean(m));

  return msgs.length > 0
    ? msgs.join(" | ")
    : "SonarQube API returned an error.";
}

function normalizeIssuesResponse(payload: unknown): NormalizedResponse {
  const errorMsg = extractSonarErrors(payload);
  if (errorMsg) {
    throw createValidationError(`SonarQube API error: ${errorMsg}`, payload);
  }

  if (!isRecord(payload)) {
    throw createValidationError(
      "Unexpected response: expected JSON object from /api/issues/search",
      typeof payload,
    );
  }

  const paging = isRecord(payload.paging) ? payload.paging : undefined;
  const pagingTotal =
    paging && typeof paging.total === "number" ? paging.total : undefined;

  const issues = normalizeToArray<SonarQubeSearchResponse["issues"][0]>(
    payload.issues,
  );
  const components = normalizeToArray<SonarQubeSearchResponse["components"][0]>(
    payload.components,
  );
  const rules = normalizeToArray<SonarQubeSearchResponse["rules"][0]>(
    payload.rules,
  );

  if (!Array.isArray(payload.issues) && issues.length === 0) {
    const keys = Object.keys(payload).slice(0, 10).join(", ");
    throw createValidationError(
      `Unexpected response shape (missing 'issues'). Keys: ${keys}`,
      payload,
    );
  }

  return { pagingTotal, issues, components, rules };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHotspotsResponse(payload: unknown): NormalizedHotspots {
  const errorMsg = extractSonarErrors(payload);
  if (errorMsg) {
    throw createValidationError(`SonarQube API error: ${errorMsg}`, payload);
  }

  if (!isRecord(payload)) {
    throw createValidationError(
      "Unexpected response: expected JSON object from /api/hotspots/search",
      typeof payload,
    );
  }

  const paging = isRecord(payload.paging) ? payload.paging : undefined;
  const pagingTotal =
    paging && typeof paging.total === "number" ? paging.total : undefined;

  const hotspots = normalizeToArray<SonarQubeHotspot>(payload.hotspots);
  const components = normalizeToArray<SonarQubeComponent>(payload.components);

  if (!Array.isArray(payload.hotspots) && hotspots.length === 0) {
    const keys = Object.keys(payload).slice(0, 10).join(", ");
    throw createValidationError(
      `Unexpected response shape (missing 'hotspots'). Keys: ${keys}`,
      payload,
    );
  }

  return { pagingTotal, hotspots, components };
}

/**
 * Normalize a Security Hotspot to the issue model so the severity filter,
 * stats and SARIF conversion apply without special-casing. Severity comes only
 * from the vulnerability probability — hotspots carry no legacy severity.
 */
function hotspotToIssue(hotspot: SonarQubeHotspot): SonarQubeIssue {
  return {
    key: hotspot.key,
    type: "SECURITY_HOTSPOT",
    // ruleKey is missing on older servers; fall back to the category, then key.
    rule:
      hotspot.ruleKey ??
      (hotspot.securityCategory
        ? `hotspot:${hotspot.securityCategory}`
        : hotspot.key),
    component: hotspot.component,
    project: hotspot.project,
    line: hotspot.line,
    textRange: hotspot.textRange,
    message: hotspot.message,
    status: hotspot.status,
    resolution: hotspot.resolution,
    flows: hotspot.flows,
    impacts: [
      {
        softwareQuality: "SECURITY",
        severity:
          HOTSPOT_IMPACT_BY_PROBABILITY[hotspot.vulnerabilityProbability] ??
          "MEDIUM",
      },
    ],
  };
}

/**
 * Returns true when the error represents a transient condition that is safe
 * to retry (429 rate-limit, 5xx server errors, network timeouts / resets).
 * Permanent errors (401, 403, 404, 422, connection refused, …) return false.
 */
function isRetryableError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;

  // Network-level errors that are recoverable
  if (error.code && RETRYABLE_ERROR_CODES.has(error.code)) return true;

  // HTTP response errors – only retry on known transient status codes
  if (error.response) {
    return RETRYABLE_STATUS_CODES.has(error.response.status);
  }

  return false;
}

/**
 * Extract the delay (in milliseconds) from a `Retry-After` response header.
 * Only the numeric seconds format is supported.  Returns `undefined` when the
 * header is absent or cannot be parsed as a positive integer.
 */
function parseRetryAfterMs(
  headers: Record<string, unknown> | undefined,
): number | undefined {
  if (!headers) return undefined;
  const raw = headers["retry-after"];
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return seconds * 1000;
}

// ─────────────────────────────────────────────────────────────────────────────
// SonarQube Client
// ─────────────────────────────────────────────────────────────────────────────

export class SonarQubeClient {
  private readonly client: AxiosInstance;
  private readonly projectKey: string;
  private readonly config: ActionConfig;

  // ── Internal metric counters ────────────────────────────────────────────────
  private _apiRequestCount = 0;
  private _apiErrorCount = 0;
  private _apiRetryCount = 0;
  private _pagesFetched = 0;
  private _rulesFetchedTotal = 0;
  private _rulesFetchedSuccess = 0;

  constructor(config: ActionConfig) {
    this.projectKey = config.projectKey;
    this.config = config;

    this.client = axios.create({
      baseURL: config.sonarHostUrl,
      auth: {
        username: config.sonarToken,
        password: "",
      },
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      timeout: 30000, // 30 second timeout
    });

    // ── Axios interceptors for metric collection ──────────────────────────────
    this.client.interceptors.request.use((reqConfig) => {
      this._apiRequestCount++;
      return reqConfig;
    });

    this.client.interceptors.response.use(
      (response) => response,
      (error) => {
        if (axios.isAxiosError(error) && error.response) {
          this._apiErrorCount++;
        }
        return Promise.reject(error);
      },
    );
  }

  async fetchAllIssues(): Promise<SonarQubeSearchResponse> {
    core.info(`Fetching issues for project: ${this.projectKey}`);

    const baseParams = this.buildSearchParams(1);
    const total = await this.countIssues(baseParams);

    let collected: CollectedIssues;
    if (total <= SONARQUBE_MAX_RESULTS) {
      collected = await this.fetchIssuesWindow(baseParams, total);
    } else {
      core.info(
        `Total issues (${total}) exceeds API limit (${SONARQUBE_MAX_RESULTS}). Partitioning queries...`,
      );
      collected = await this.fetchPartitioned(baseParams);
    }

    const { issues, componentMap, ruleMap } = this.deduplicateCollected(
      collected.issues,
      collected.componentMap,
      collected.ruleMap,
    );

    const missingRuleKeys = this.findMissingRuleKeys(issues, ruleMap);
    if (missingRuleKeys.length > 0) {
      core.info(`Fetching details for ${missingRuleKeys.length} rules...`);
      await this.fetchRuleDetails(missingRuleKeys, ruleMap);
    }

    return this.buildResponse(issues, componentMap, ruleMap);
  }

  /**
   * Fetch Security Hotspots via /api/hotspots/search and normalize them to the
   * issue model so the severity filter, stats and SARIF conversion apply
   * without special-casing. The endpoint is deprecated as of SonarQube 2026.4
   * (hotspots become security issues there) but must stay opt-in until it is
   * removed.
   *
   * Degrades to an empty list (with a warning) on 403 so a server without the
   * endpoint does not break the export, including in pin mode.
   */
  async fetchHotspots(): Promise<HotspotCollection> {
    core.info(`Fetching Security Hotspots for project: ${this.projectKey}`);

    const hotspots: SonarQubeIssue[] = [];
    const componentMap = new Map<string, SonarQubeComponent>();

    let page = 1;
    let total: number | undefined;

    while (true) {
      if (page > MAX_PAGES) {
        if (this.config.pinToAnalysis) {
          throw new SonarQubeError(
            `Reached maximum page limit (${MAX_PAGES}) before all hotspots were fetched`,
            "INCOMPLETE_FETCH",
          );
        }
        core.warning(
          `Reached maximum page limit (${MAX_PAGES}). Some hotspots may be missing.`,
        );
        break;
      }

      const params = this.buildHotspotsParams(page);
      core.debug(`Fetching hotspots page ${page}: ${JSON.stringify(params)}`);

      let normalized: NormalizedHotspots;
      try {
        const response = await this.withRetry(
          () => this.client.get(API_ENDPOINTS.HOTSPOTS_SEARCH, { params }),
          `fetching hotspots page ${page}`,
        );
        normalized = normalizeHotspotsResponse(response.data);
      } catch (error) {
        // The endpoint is deprecated in 2026.4 and may be denied or removed;
        // warn and continue without hotspots instead of failing the export.
        if (error instanceof SonarQubeError && error.statusCode === 403) {
          core.warning(
            "Security Hotspots request was denied (HTTP 403). " +
              "/api/hotspots/search is deprecated in SonarQube 2026.4 or unavailable to this token. " +
              "Continuing without hotspots.",
          );
          return { issues: [], components: [], rules: [] };
        }
        throw error instanceof SonarQubeError
          ? error
          : this.handleError(error, "fetching hotspots");
      }

      this._pagesFetched++;

      if (page === 1) {
        if (normalized.pagingTotal !== undefined) {
          total = normalized.pagingTotal;
          core.info(`Total hotspots to fetch: ${total}`);
          if (total > SONARQUBE_MAX_RESULTS) {
            if (this.config.pinToAnalysis) {
              throw new SonarQubeError(
                `Total hotspots (${total}) exceeds the API limit (${SONARQUBE_MAX_RESULTS}); a pinned export cannot be verified as complete`,
                "INCOMPLETE_FETCH",
              );
            }
            core.warning(
              `Total hotspots (${total}) exceeds the API limit (${SONARQUBE_MAX_RESULTS}). ` +
                `Only the first ${SONARQUBE_MAX_RESULTS} will be included.`,
            );
          }
        } else {
          core.warning(
            "SonarQube response is missing paging.total for hotspots. " +
              "Falling back to last-page heuristic (fetching until a page has " +
              `fewer than ${MAX_PAGE_SIZE} results).`,
          );
        }
      }

      hotspots.push(...normalized.hotspots.map(hotspotToIssue));
      this.mergeIntoMap(componentMap, normalized.components, "key");

      if (total !== undefined) {
        core.info(
          `Progress: ${Math.min(hotspots.length, total)}/${total} hotspots`,
        );
        if (hotspots.length >= total) break;
        // No progress against a known total: further pages will not help.
        if (normalized.hotspots.length === 0) break;
      } else {
        core.info(
          `Progress: ${hotspots.length} hotspots fetched (total unknown)`,
        );
        if (normalized.hotspots.length < MAX_PAGE_SIZE) break;
      }
      if (hotspots.length >= SONARQUBE_MAX_RESULTS) break;

      page++;
    }

    if (this.config.pinToAnalysis) {
      if (total === undefined) {
        throw new SonarQubeError(
          "SonarQube response is missing paging.total for hotspots; a pinned export cannot be verified as complete",
          "INCOMPLETE_FETCH",
        );
      }
      if (hotspots.length < total) {
        throw new SonarQubeError(
          `Collected ${hotspots.length} of ${total} hotspots`,
          "INCOMPLETE_FETCH",
        );
      }
    }

    // SonarQube caps this endpoint at 10k results; keep the export bounded.
    if (hotspots.length > SONARQUBE_MAX_RESULTS) {
      core.warning(
        `Truncating hotspots to the SonarQube API limit (${SONARQUBE_MAX_RESULTS}).`,
      );
      hotspots.length = SONARQUBE_MAX_RESULTS;
    }

    const ruleMap = new Map<string, SonarQubeRule>();
    const { issues } = this.deduplicateCollected(
      hotspots,
      componentMap,
      ruleMap,
    );

    // The endpoint returns no rules[]; fetch details like issue rules do.
    const missingRuleKeys = this.findMissingRuleKeys(issues, ruleMap);
    if (missingRuleKeys.length > 0) {
      core.info(
        `Fetching details for ${missingRuleKeys.length} hotspot rules...`,
      );
      await this.fetchRuleDetails(missingRuleKeys, ruleMap);

      // /api/rules/show reports hotspot rules without a representative
      // SECURITY impact, and the converter derives security-severity from
      // rule.impacts — override them with each hotspot's probability.
      for (const issue of issues) {
        const rule = ruleMap.get(issue.rule);
        if (rule && issue.impacts) rule.impacts = issue.impacts;
      }
    }

    return {
      issues,
      components: Array.from(componentMap.values()),
      rules: Array.from(ruleMap.values()),
    };
  }

  /**
   * Apply a fixed delay before fetching issues
   * Alternative to waitForProcessing when lacking Execute Analysis permission
   */
  async applyProcessingDelay(): Promise<void> {
    const { processingDelay } = this.config;
    if (processingDelay <= 0) return;

    core.info(`Waiting ${processingDelay}s for analysis to complete...`);
    await sleep(processingDelay * 1000);
  }

  /**
   * Wait for a specific compute-engine task and return its analysis ID.
   *
   * Unlike `waitForProcessing`, failures are never downgraded to warnings:
   * pinned mode depends on knowing exactly which analysis this scan produced.
   */
  async waitForCeTask(ceTaskId: string): Promise<string> {
    const { maxWaitTime, pollingInterval } = this.config;
    const startTime = Date.now();
    const maxWaitMs = maxWaitTime * 1000;
    const pollMs = pollingInterval * 1000;

    core.info(`Waiting for SonarQube task ${ceTaskId}...`);
    core.info(`Timeout: ${maxWaitTime}s, Poll interval: ${pollingInterval}s`);

    while (true) {
      const task = await this.getTask(ceTaskId);

      if (task.status === TASK_STATUS.SUCCESS) {
        if (!task.analysisId) {
          throw new SonarQubeError(
            `Task ${ceTaskId} succeeded without an analysisId`,
            "TASK_FAILED",
          );
        }
        core.info(`✓ Task ${ceTaskId} completed (analysis ${task.analysisId})`);
        return task.analysisId;
      }

      if (task.status === TASK_STATUS.FAILED) {
        throw new SonarQubeError(
          `SonarQube task ${ceTaskId} failed`,
          "TASK_FAILED",
        );
      }

      if (task.status === TASK_STATUS.CANCELED) {
        throw new SonarQubeError(
          `SonarQube task ${ceTaskId} was canceled`,
          "TASK_FAILED",
        );
      }

      if (Date.now() - startTime >= maxWaitMs) {
        throw new SonarQubeError(
          `Timed out after ${maxWaitTime}s waiting for SonarQube task ${ceTaskId}`,
          "TASK_TIMEOUT",
        );
      }

      core.info(
        `Status: ${task.status ?? "UNKNOWN"} (${Math.round((Date.now() - startTime) / 1000)}s elapsed)`,
      );
      await sleep(pollMs);
    }
  }

  /**
   * Latest analysis of the project's main branch, with its commit revision.
   * Returns undefined when the project has no analysis yet.
   */
  async fetchLatestAnalysis(): Promise<LatestAnalysis | undefined> {
    try {
      const response = await this.withRetry(
        () =>
          this.client.get(API_ENDPOINTS.PROJECT_ANALYSES, {
            params: { project: this.projectKey, ps: 1 },
          }),
        "fetching latest analysis",
      );

      const analyses = response.data?.analyses;
      if (!Array.isArray(analyses)) {
        throw createValidationError(
          "Unexpected response from /api/project_analyses/search (missing 'analyses')",
          response.data,
        );
      }

      const latest = analyses[0];
      if (!isRecord(latest) || typeof latest.key !== "string") {
        return undefined;
      }

      return {
        key: latest.key,
        revision:
          typeof latest.revision === "string" ? latest.revision : undefined,
      };
    } catch (error) {
      throw error instanceof SonarQubeError
        ? error
        : this.handleError(error, "fetching latest analysis");
    }
  }

  /**
   * Wait for SonarQube analysis to complete
   */
  async waitForProcessing(): Promise<void> {
    // Apply fixed delay first if configured
    await this.applyProcessingDelay();

    const { maxWaitTime, pollingInterval } = this.config;
    const startTime = Date.now();
    const maxWaitMs = maxWaitTime * 1000;
    const pollMs = pollingInterval * 1000;

    core.info("Waiting for analysis to complete...");
    core.info(`Timeout: ${maxWaitTime}s, Poll interval: ${pollingInterval}s`);

    while (true) {
      const elapsed = Date.now() - startTime;

      if (elapsed >= maxWaitMs) {
        core.warning(
          `Timeout after ${maxWaitTime}s. Analysis may still be in progress.`,
        );
        return;
      }

      const shouldContinue = await this.pollAnalysisStatus(elapsed, pollMs);
      if (!shouldContinue) {
        return;
      }
    }
  }

  /**
   * Poll analysis status once and determine if we should continue waiting
   * @returns true if we should continue polling, false if done
   */
  private async pollAnalysisStatus(
    elapsedMs: number,
    pollMs: number,
  ): Promise<boolean> {
    try {
      const status = await this.checkAnalysisStatus();
      const elapsedSec = Math.round(elapsedMs / 1000);

      if (!status) {
        core.info("✓ No analysis in progress");
        return false;
      }

      core.info(`Status: ${status} (${elapsedSec}s elapsed)`);

      if (status === TASK_STATUS.SUCCESS) {
        core.info("✓ Analysis completed successfully");
        return false;
      }

      if (status === TASK_STATUS.FAILED || status === TASK_STATUS.CANCELED) {
        const reason = status === TASK_STATUS.FAILED ? "failed" : "canceled";
        core.warning(`Analysis ${reason}. Proceeding with existing issues.`);
        return false;
      }

      await sleep(pollMs);
      return true;
    } catch (error) {
      if (error instanceof SonarQubeError && error.statusCode === 404) {
        core.warning(
          "CE endpoint unavailable (older SonarQube?). Skipping wait.",
        );
        return false;
      }
      throw error;
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Private Methods
  // ───────────────────────────────────────────────────────────────────────────

  private async countIssues(baseParams: IssuesSearchParams): Promise<number> {
    const params: IssuesSearchParams = { ...baseParams, ps: 1, p: 1 };
    try {
      const response = await this.withRetry(
        () => this.client.get(API_ENDPOINTS.ISSUES_SEARCH, { params }),
        "counting issues",
      );
      const normalized = normalizeIssuesResponse(response.data);
      if (normalized.pagingTotal === undefined && this.config.pinToAnalysis) {
        throw new SonarQubeError(
          "SonarQube response is missing paging.total; a pinned export cannot be verified as complete",
          "INCOMPLETE_FETCH",
        );
      }
      return normalized.pagingTotal ?? 0;
    } catch (error) {
      throw error instanceof SonarQubeError
        ? error
        : this.handleError(error, "counting issues");
    }
  }

  private async fetchIssuesWindow(
    baseParams: IssuesSearchParams,
    expectedTotal?: number,
  ): Promise<CollectedIssues> {
    const allIssues: SonarQubeSearchResponse["issues"] = [];
    const componentMap = new Map<
      string,
      SonarQubeSearchResponse["components"][0]
    >();
    const ruleMap = new Map<string, SonarQubeSearchResponse["rules"][0]>();

    let page = 1;
    let total = expectedTotal ?? 0;
    let totalKnown = expectedTotal !== undefined;

    while (true) {
      if (page > MAX_PAGES) {
        if (this.config.pinToAnalysis) {
          throw new SonarQubeError(
            `Reached maximum page limit (${MAX_PAGES}) before the window was complete`,
            "INCOMPLETE_FETCH",
          );
        }
        core.warning(
          `Reached maximum page limit (${MAX_PAGES}). Some issues may be missing.`,
        );
        break;
      }

      const params: IssuesSearchParams = { ...baseParams, p: page };

      core.debug(`Fetching page ${page}: ${JSON.stringify(params)}`);

      try {
        const response = await this.withRetry(
          () => this.client.get(API_ENDPOINTS.ISSUES_SEARCH, { params }),
          `fetching issues page ${page}`,
        );
        const normalized = normalizeIssuesResponse(response.data);
        this._pagesFetched++;

        if (page === 1 && !totalKnown) {
          if (normalized.pagingTotal !== undefined) {
            total = normalized.pagingTotal;
            totalKnown = true;
            core.info(`Total issues to fetch: ${total}`);
          } else {
            core.warning(
              "SonarQube response is missing paging.total. " +
                "Falling back to last-page heuristic (fetching until a page has fewer than " +
                `${MAX_PAGE_SIZE} results).`,
            );
          }
        }

        allIssues.push(...normalized.issues);
        this.mergeIntoMap(componentMap, normalized.components, "key");
        this.mergeIntoMap(ruleMap, normalized.rules, "key");

        if (totalKnown) {
          core.info(`Progress: ${allIssues.length}/${total} issues`);
          if (allIssues.length >= total) break;
        } else {
          core.info(
            `Progress: ${allIssues.length} issues fetched (total unknown)`,
          );
          if (normalized.issues.length < MAX_PAGE_SIZE) break;
        }

        page++;
      } catch (error) {
        throw error instanceof SonarQubeError
          ? error
          : this.handleError(error, "fetching issues");
      }
    }

    if (this.config.pinToAnalysis) {
      if (!totalKnown) {
        throw new SonarQubeError(
          "SonarQube response is missing paging.total; a pinned export cannot be verified as complete",
          "INCOMPLETE_FETCH",
        );
      }
      if (allIssues.length < total) {
        throw new SonarQubeError(
          `Collected ${allIssues.length} of ${total} issues in a window`,
          "INCOMPLETE_FETCH",
        );
      }
    }

    return { issues: allIssues, componentMap, ruleMap };
  }

  private async discoverDateBounds(
    baseParams: IssuesSearchParams,
  ): Promise<{ oldest: string; newest: string } | undefined> {
    const fetchBoundary = async (asc: boolean): Promise<string | undefined> => {
      const params: IssuesSearchParams = {
        ...baseParams,
        ps: 1,
        p: 1,
        s: "CREATION_DATE",
        asc: asc ? "true" : "false",
      };
      try {
        const response = await this.withRetry(
          () => this.client.get(API_ENDPOINTS.ISSUES_SEARCH, { params }),
          `fetching ${asc ? "oldest" : "newest"} issue date`,
        );
        const normalized = normalizeIssuesResponse(response.data);
        return normalized.issues[0]?.creationDate;
      } catch {
        return undefined;
      }
    };

    const [oldest, newest] = await Promise.all([
      fetchBoundary(true),
      fetchBoundary(false),
    ]);

    if (!oldest || !newest) return undefined;
    return { oldest, newest };
  }

  private async fetchPartitioned(
    baseParams: IssuesSearchParams,
  ): Promise<CollectedIssues> {
    const allIssues: SonarQubeSearchResponse["issues"] = [];
    const componentMap = new Map<
      string,
      SonarQubeSearchResponse["components"][0]
    >();
    const ruleMap = new Map<string, SonarQubeSearchResponse["rules"][0]>();

    const collect = (result: CollectedIssues): void => {
      allIssues.push(...result.issues);
      for (const [k, v] of result.componentMap) componentMap.set(k, v);
      for (const [k, v] of result.ruleMap) ruleMap.set(k, v);
    };

    for (const issueType of ISSUE_TYPES) {
      const typeParams: IssuesSearchParams = {
        ...baseParams,
        types: issueType,
      };
      const typeTotal = await this.countIssues(typeParams);

      if (typeTotal === 0) continue;

      core.info(`  Type ${issueType}: ${typeTotal} issues`);

      if (typeTotal <= SONARQUBE_MAX_RESULTS) {
        collect(await this.fetchIssuesWindow(typeParams, typeTotal));
      } else {
        core.info(
          `  Type ${issueType} exceeds limit, splitting by date range...`,
        );
        collect(await this.fetchByDateBisection(typeParams, 0));
      }
    }

    return { issues: allIssues, componentMap, ruleMap };
  }

  private async fetchByDateBisection(
    baseParams: IssuesSearchParams,
    depth: number,
  ): Promise<CollectedIssues> {
    if (depth >= MAX_DATE_BISECT_DEPTH) {
      if (this.config.pinToAnalysis) {
        throw new SonarQubeError(
          `Date bisection reached maximum depth (${MAX_DATE_BISECT_DEPTH}) before the window was complete`,
          "INCOMPLETE_FETCH",
        );
      }
      core.warning(
        `Date bisection reached maximum depth (${MAX_DATE_BISECT_DEPTH}). ` +
          `Fetching first ${SONARQUBE_MAX_RESULTS} issues from this window.`,
      );
      return this.fetchIssuesWindow(baseParams, SONARQUBE_MAX_RESULTS);
    }

    const bounds = await this.discoverDateBounds(baseParams);
    if (!bounds) {
      if (this.config.pinToAnalysis) {
        throw new SonarQubeError(
          "Could not determine issue date bounds; a pinned export cannot be verified as complete",
          "INCOMPLETE_FETCH",
        );
      }
      return this.fetchIssuesWindow(baseParams);
    }

    const oldestMs = new Date(bounds.oldest).getTime();
    const newestMs = new Date(bounds.newest).getTime();

    if (oldestMs >= newestMs) {
      if (this.config.pinToAnalysis) {
        throw new SonarQubeError(
          "All issues in a window share the same timestamp; a pinned export cannot be verified as complete",
          "INCOMPLETE_FETCH",
        );
      }
      core.warning(
        `All issues in window share the same timestamp. ` +
          `Fetching first ${SONARQUBE_MAX_RESULTS} issues.`,
      );
      return this.fetchIssuesWindow(baseParams, SONARQUBE_MAX_RESULTS);
    }

    const midMs = oldestMs + Math.floor((newestMs - oldestMs) / 2);
    const midDate = toSonarQubeDate(midMs);

    core.debug(
      `Date bisection depth=${depth}: ${bounds.oldest} → ${midDate} → ${bounds.newest}`,
    );

    const allIssues: SonarQubeSearchResponse["issues"] = [];
    const componentMap = new Map<
      string,
      SonarQubeSearchResponse["components"][0]
    >();
    const ruleMap = new Map<string, SonarQubeSearchResponse["rules"][0]>();

    const collect = (result: CollectedIssues): void => {
      allIssues.push(...result.issues);
      for (const [k, v] of result.componentMap) componentMap.set(k, v);
      for (const [k, v] of result.ruleMap) ruleMap.set(k, v);
    };

    const leftParams: IssuesSearchParams = {
      ...baseParams,
      createdAfter: baseParams.createdAfter,
      createdBefore: midDate,
    };
    const rightParams: IssuesSearchParams = {
      ...baseParams,
      createdAfter: midDate,
      createdBefore: baseParams.createdBefore,
    };

    for (const [label, windowParams] of [
      ["left", leftParams],
      ["right", rightParams],
    ] as const) {
      const windowTotal = await this.countIssues(windowParams);
      if (windowTotal === 0) continue;

      core.debug(`  ${label} window: ${windowTotal} issues`);

      if (windowTotal <= SONARQUBE_MAX_RESULTS) {
        collect(await this.fetchIssuesWindow(windowParams, windowTotal));
      } else {
        collect(await this.fetchByDateBisection(windowParams, depth + 1));
      }
    }

    return { issues: allIssues, componentMap, ruleMap };
  }

  private deduplicateCollected(
    issues: SonarQubeSearchResponse["issues"],
    componentMap: Map<string, SonarQubeSearchResponse["components"][0]>,
    ruleMap: Map<string, SonarQubeSearchResponse["rules"][0]>,
  ): CollectedIssues {
    const seen = new Map<string, SonarQubeSearchResponse["issues"][0]>();
    for (const issue of issues) {
      if (!seen.has(issue.key)) {
        seen.set(issue.key, issue);
      }
    }
    const uniqueIssues = Array.from(seen.values());
    if (uniqueIssues.length < issues.length) {
      core.info(
        `Deduplicated ${issues.length - uniqueIssues.length} duplicate issues across partitions.`,
      );
    }
    return { issues: uniqueIssues, componentMap, ruleMap };
  }

  private buildSearchParams(page: number): IssuesSearchParams {
    const params: IssuesSearchParams = {
      componentKeys: this.projectKey,
      ps: MAX_PAGE_SIZE,
      p: page,
    };

    if (!this.config.includeResolved) {
      params.resolved = "false";
    }

    // SonarQube CE doesn't support pullRequest parameter - only Developer Edition+
    // When in a PR context, we use the branch name instead
    if (this.config.branch) {
      params.branch = this.config.branch;
    }

    // Note: pullRequest parameter is NOT sent to SonarQube CE
    // The pullRequestNumber is only used for GitHub PR comments/checks

    return params;
  }

  /**
   * /api/hotspots/search takes `project` (min 2026.4); it does not accept
   * `componentKeys` and `projectKey` is a different parameter.
   */
  private buildHotspotsParams(page: number): HotspotsSearchParams {
    const params: HotspotsSearchParams = {
      project: this.projectKey,
      ps: MAX_PAGE_SIZE,
      p: page,
    };

    if (!this.config.includeResolved) {
      params.status = "TO_REVIEW";
    }

    if (this.config.branch) {
      params.branch = this.config.branch;
    }

    return params;
  }

  private mergeIntoMap<T extends { key?: string }>(
    map: Map<string, T>,
    items: T[],
    keyField: "key",
  ): void {
    for (const item of items) {
      const key = item[keyField];
      if (key && typeof key === "string") {
        map.set(key, item);
      }
    }
  }

  private findMissingRuleKeys(
    issues: SonarQubeSearchResponse["issues"],
    ruleMap: Map<string, SonarQubeRule>,
  ): string[] {
    const usedRules = new Set(issues.map((i) => i.rule));
    return Array.from(usedRules).filter((key) => !ruleMap.has(key));
  }

  private async fetchRuleDetails(
    ruleKeys: string[],
    ruleMap: Map<string, SonarQubeRule>,
  ): Promise<void> {
    // Fetch rules in parallel with concurrency limit
    const BATCH_SIZE = 5;
    let failedCount = 0;

    // Accumulates across calls: fetchAllIssues and fetchHotspots both report.
    this._rulesFetchedTotal += ruleKeys.length;

    for (let i = 0; i < ruleKeys.length; i += BATCH_SIZE) {
      const batch = ruleKeys.slice(i, i + BATCH_SIZE);

      await Promise.all(
        batch.map(async (key) => {
          try {
            const response = await this.withRetry(
              () =>
                this.client.get(API_ENDPOINTS.RULES_SHOW, {
                  params: { key },
                }),
              `fetching rule ${key}`,
            );

            const rule = response.data?.rule;
            if (rule && typeof rule.key === "string") {
              ruleMap.set(rule.key, {
                key: rule.key,
                name: rule.name ?? key,
                status: rule.status ?? "READY",
                lang: rule.lang,
                langName: rule.langName,
                htmlDesc: rule.htmlDesc,
                mdDesc: rule.mdDesc,
                descriptionSections: normalizeDescriptionSections(
                  rule.descriptionSections,
                ),
                severity: rule.severity,
                type: rule.type,
                impacts: rule.impacts,
                cleanCodeAttribute: rule.cleanCodeAttribute,
                cleanCodeAttributeCategory: rule.cleanCodeAttributeCategory,
              });
              this._rulesFetchedSuccess++;
            }
          } catch (error) {
            failedCount++;
            core.debug(`Could not fetch rule ${key}: ${error}`);
          }
        }),
      );
    }

    if (failedCount > 0) {
      core.warning(
        `Could not fetch details for ${failedCount}/${ruleKeys.length} rules. ` +
          `Affected rules will use basic metadata from the issues response.`,
      );
    }
  }

  private async getTask(ceTaskId: string): Promise<CeTask> {
    try {
      const response = await this.withRetry(
        () =>
          this.client.get(API_ENDPOINTS.CE_TASK, { params: { id: ceTaskId } }),
        `fetching task ${ceTaskId}`,
      );

      const task = response.data?.task;
      if (!isRecord(task)) {
        throw new SonarQubeError(
          "Unexpected response from /api/ce/task (missing 'task')",
          "TASK_FAILED",
        );
      }

      return task as CeTask;
    } catch (error) {
      if (error instanceof SonarQubeError) {
        if (error.statusCode === 404) {
          throw new SonarQubeError(
            `SonarQube task ${ceTaskId} not found`,
            "TASK_NOT_FOUND",
            404,
          );
        }
        throw error;
      }
      throw this.handleError(error, `fetching task ${ceTaskId}`);
    }
  }

  private async checkAnalysisStatus(): Promise<string | null> {
    try {
      const response = await this.client.get(API_ENDPOINTS.CE_COMPONENT, {
        params: { component: this.projectKey },
      });

      const current = response.data?.current;
      return current?.status ?? null;
    } catch (error) {
      throw this.handleError(error, "checking analysis status");
    }
  }

  private buildResponse(
    issues: SonarQubeSearchResponse["issues"],
    componentMap: Map<string, SonarQubeSearchResponse["components"][0]>,
    ruleMap: Map<string, SonarQubeRule>,
  ): SonarQubeSearchResponse {
    return {
      total: issues.length,
      p: 1,
      ps: issues.length,
      paging: {
        pageIndex: 1,
        pageSize: issues.length,
        total: issues.length,
      },
      issues,
      components: Array.from(componentMap.values()),
      rules: Array.from(ruleMap.values()),
    };
  }

  /**
   * Execute `fn` with exponential backoff retry for transient errors.
   *
   * - Retries up to MAX_RETRIES times on 429 / 5xx / ETIMEDOUT / ECONNRESET.
   * - Respects `Retry-After` header (numeric seconds) on 429 responses.
   * - Applies ±JITTER_FACTOR randomisation to computed delays.
   * - Logs each retry at `core.warning` with attempt count and reason.
   * - Permanent errors (401, 403, 404, …) are never retried.
   */
  private async withRetry<T>(
    fn: () => Promise<T>,
    context: string,
  ): Promise<T> {
    let attempt = 0;

    while (true) {
      try {
        return await fn();
      } catch (error) {
        attempt++;

        if (!isRetryableError(error) || attempt > MAX_RETRIES) {
          throw this.handleError(error, context);
        }

        // Determine how long to wait before the next attempt
        const axiosErr = axios.isAxiosError(error) ? error : undefined;
        const retryAfterMs = axiosErr?.response?.headers
          ? parseRetryAfterMs(
              axiosErr.response.headers as Record<string, unknown>,
            )
          : undefined;

        const baseMs = BASE_DELAY_MS * Math.pow(2, attempt - 1);
        const jitter = baseMs * JITTER_FACTOR * (2 * Math.random() - 1);
        const delayMs = retryAfterMs ?? Math.round(baseMs + jitter);

        const status = axiosErr?.response?.status;
        const reason =
          axiosErr?.code ?? (status ? `HTTP ${status}` : "unknown");

        core.warning(
          `Retry ${attempt}/${MAX_RETRIES} for "${context}" after ${delayMs}ms (reason: ${reason})`,
        );

        this._apiRetryCount++;
        await sleep(delayMs);
      }
    }
  }

  private handleError(error: unknown, context: string): SonarQubeError {
    if (error instanceof SonarQubeError) {
      return error;
    }

    if (axios.isAxiosError(error)) {
      if (error.response) {
        const status = error.response.status;
        const data = error.response.data;
        const sonarMsg = extractSonarErrors(data);

        return createHttpError(status, sonarMsg ?? error.message, data);
      }

      if (error.code === "ECONNREFUSED" || error.code === "ENOTFOUND") {
        return createConnectionError(
          `Cannot connect to ${this.config.sonarHostUrl}`,
          error,
        );
      }

      if (error.code === "ETIMEDOUT") {
        return new SonarQubeError(
          `Request timeout while ${context}`,
          "TIMEOUT",
          undefined,
          error.message,
        );
      }
    }

    const message = error instanceof Error ? error.message : String(error);
    return new SonarQubeError(
      `Error ${context}: ${message}`,
      "UNKNOWN",
      undefined,
      error,
    );
  }

  /**
   * Return a snapshot of the HTTP and pipeline metrics collected so far.
   * `sarifFileSizeBytes` and `processingTimeMs` are set by the caller (main.ts)
   * since those values are not available inside the client.
   */
  getMetrics(): Omit<
    ProcessingMetrics,
    "sarifFileSizeBytes" | "processingTimeMs"
  > {
    const ruleFetchSuccessRate =
      this._rulesFetchedTotal === 0
        ? 100
        : (this._rulesFetchedSuccess / this._rulesFetchedTotal) * 100;

    return {
      apiRequestCount: this._apiRequestCount,
      apiErrorCount: this._apiErrorCount,
      apiRetryCount: this._apiRetryCount,
      pagesFetched: this._pagesFetched,
      ruleFetchSuccessRate,
    };
  }
}
