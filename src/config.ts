/**
 * Configuration types and utilities for the SonarQube to SARIF action
 */

import * as core from "@actions/core";
import { context } from "@actions/github";
import type { SonarQubeImpact, SoftwareQuality } from "./sonarqube-types";

export interface ActionConfig {
  sonarHostUrl: string;
  sonarToken: string;
  projectKey: string;
  projectKeySource: "input" | "repository";
  repositoryProjectKey: string;
  outputFile: string;
  branch?: string;
  pullRequestNumber?: number;
  waitForProcessing: boolean;
  maxWaitTime: number;
  pollingInterval: number;
  processingDelay: number;
  minSeverity: ImpactSeverityLevel;
  includeResolved: boolean;
  includeHotspots: boolean;
  prComment: boolean;
  failOnSeverity?: ImpactSeverityLevel;
  githubToken?: string;
  skipPreflight: boolean;
  pinToAnalysis: boolean;
  reportTaskPath?: string;
}

export type ImpactSeverityLevel =
  | "INFO"
  | "LOW"
  | "MEDIUM"
  | "HIGH"
  | "BLOCKER";

export const IMPACT_SEVERITY_ORDER: Record<ImpactSeverityLevel, number> = {
  INFO: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  BLOCKER: 4,
};

/** Pre-impacts SonarQube severity names mapped onto the impact scale. */
const LEGACY_SEVERITY_ALIASES: Record<string, ImpactSeverityLevel> = {
  CRITICAL: "HIGH",
  MAJOR: "MEDIUM",
  MINOR: "LOW",
};

/** Legacy issue types mapped onto the software quality they stood for. */
const LEGACY_TYPE_QUALITIES: Record<string, SoftwareQuality> = {
  BUG: "RELIABILITY",
  VULNERABILITY: "SECURITY",
  CODE_SMELL: "MAINTAINABILITY",
  SECURITY_HOTSPOT: "SECURITY",
};

/**
 * Resolve an input or legacy SonarQube severity to the impact scale.
 * Returns undefined for unknown values so callers keep their fallbacks.
 */
export function toImpactSeverity(
  value: string | undefined,
): ImpactSeverityLevel | undefined {
  const upper = (value ?? "").trim().toUpperCase();
  if (upper in IMPACT_SEVERITY_ORDER) return upper as ImpactSeverityLevel;
  return LEGACY_SEVERITY_ALIASES[upper];
}

/**
 * Highest impact severity of an issue/rule, falling back to the legacy
 * severity field when there are no impacts.
 */
export function maxImpactSeverity(
  impacts: readonly SonarQubeImpact[] | undefined,
  legacySeverity?: string,
): ImpactSeverityLevel {
  let max: ImpactSeverityLevel | undefined;
  for (const impact of impacts ?? []) {
    if (
      max === undefined ||
      IMPACT_SEVERITY_ORDER[impact.severity] > IMPACT_SEVERITY_ORDER[max]
    ) {
      max = impact.severity;
    }
  }
  return max ?? toImpactSeverity(legacySeverity) ?? "INFO";
}

/**
 * Software qualities an issue/rule impacts, counting every impact (an issue
 * can impact several qualities). Falls back to the legacy type.
 */
export function softwareQualities(
  impacts: readonly SonarQubeImpact[] | undefined,
  legacyType?: string,
): SoftwareQuality[] {
  if (impacts && impacts.length > 0) {
    return impacts.map((impact) => impact.softwareQuality);
  }
  const quality = legacyType ? LEGACY_TYPE_QUALITIES[legacyType] : undefined;
  return quality ? [quality] : [];
}

export const DEFAULT_CONFIG = {
  outputFile: "sonarqube.sarif",
  waitForProcessing: true,
  maxWaitTime: 300,
  pollingInterval: 10,
  processingDelay: 0,
  minSeverity: "INFO" as ImpactSeverityLevel,
  includeResolved: false,
} as const;

function emptyToUndefined(value: string): string | undefined {
  return value.trim() === "" ? undefined : value;
}

/**
 * Parse a severity input onto the impact scale, warning once per legacy alias.
 * Unknown values return undefined so callers keep their fallbacks.
 */
function parseSeverityInput(
  raw: string,
  field: string,
): ImpactSeverityLevel | undefined {
  const upper = raw.trim().toUpperCase();
  if (!upper) return undefined;

  const level = toImpactSeverity(upper);
  if (level && upper !== level) {
    core.warning(
      `'${field}' value '${upper}' is a legacy severity name; using '${level}' instead. Valid values: INFO, LOW, MEDIUM, HIGH, BLOCKER.`,
    );
  }
  return level;
}

/**
 * Parse and validate action inputs
 */
export function parseConfig(): ActionConfig {
  const sonarHostUrl = core.getInput("sonar-host-url", { required: true });
  const sonarToken = core.getInput("sonar-token", { required: true });
  const projectKeyInput = core.getInput("project-key").trim();

  // Validate required inputs - use URL constructor for full validation
  try {
    const url = new URL(sonarHostUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new ConfigError(
        "sonar-host-url must use HTTP or HTTPS protocol",
        "sonar-host-url",
      );
    }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(
      "sonar-host-url must be a valid URL (e.g., https://sonarqube.example.com)",
      "sonar-host-url",
    );
  }

  if (!sonarToken.trim()) {
    throw new ConfigError("sonar-token cannot be empty", "sonar-token");
  }

  const payloadRepoName = context.payload?.repository?.name;
  const repositoryName = (payloadRepoName ?? context.repo.repo ?? "").trim();

  let projectKey = projectKeyInput;
  let projectKeySource: "input" | "repository" = "input";

  if (!projectKey) {
    if (!repositoryName) {
      throw new ConfigError(
        "project-key is required when repository name is unavailable",
        "project-key",
      );
    }

    projectKey = repositoryName;
    projectKeySource = "repository";
  }

  const maxWaitTime = parsePositiveInt(
    core.getInput("max-wait-time"),
    DEFAULT_CONFIG.maxWaitTime,
    "max-wait-time",
  );

  const pollingInterval = parsePositiveInt(
    core.getInput("polling-interval"),
    DEFAULT_CONFIG.pollingInterval,
    "polling-interval",
  );

  const processingDelay = parseNonNegativeInt(
    core.getInput("processing-delay"),
    DEFAULT_CONFIG.processingDelay,
    "processing-delay",
    600,
  );

  const minSeverity =
    parseSeverityInput(core.getInput("min-severity"), "min-severity") ??
    DEFAULT_CONFIG.minSeverity;

  // Auto-detect pull request from GitHub context
  const pullRequestNumber = context.payload.pull_request?.number;

  // PR comment is enabled by default when in a PR context
  const prCommentInput = core.getInput("pr-comment");
  const prComment =
    prCommentInput === ""
      ? Boolean(pullRequestNumber)
      : prCommentInput === "true";

  // Parse fail-on-severity (optional - undefined means never fail)
  const failOnSeverity = parseSeverityInput(
    core.getInput("fail-on-severity"),
    "fail-on-severity",
  );

  const pinToAnalysis = core.getInput("pin-to-analysis") === "true";
  const reportTaskPath = emptyToUndefined(core.getInput("report-task-path"));

  if (pinToAnalysis && !reportTaskPath) {
    throw new ConfigError(
      "report-task-path is required when pin-to-analysis is enabled",
      "report-task-path",
    );
  }

  return {
    sonarHostUrl: sonarHostUrl.replace(/\/$/, ""), // Remove trailing slash
    sonarToken,
    projectKey,
    projectKeySource,
    repositoryProjectKey: repositoryName,
    outputFile:
      emptyToUndefined(core.getInput("output-file")) ??
      DEFAULT_CONFIG.outputFile,
    branch: emptyToUndefined(core.getInput("branch")),
    pullRequestNumber,
    waitForProcessing: core.getInput("wait-for-processing") !== "false",
    maxWaitTime,
    pollingInterval,
    processingDelay,
    minSeverity,
    includeResolved: core.getInput("include-resolved") === "true",
    includeHotspots: core.getInput("include-hotspots") === "true",
    prComment,
    failOnSeverity,
    githubToken:
      emptyToUndefined(core.getInput("github-token")) ??
      process.env.GITHUB_TOKEN ??
      undefined,
    skipPreflight: core.getInput("skip-preflight") === "true",
    pinToAnalysis,
    reportTaskPath,
  };
}

/**
 * Mask sensitive values in logs
 */
export function maskSecrets(config: ActionConfig): void {
  core.setSecret(config.sonarToken);
  // Mask GitHub token if provided (including from environment)
  if (config.githubToken) {
    core.setSecret(config.githubToken);
  }
  // Only mask URL if it might contain sensitive info (credentials in URL)
  if (config.sonarHostUrl.includes("@")) {
    core.setSecret(config.sonarHostUrl);
  }
}

function parsePositiveInt(
  value: string,
  defaultValue: number,
  fieldName: string,
): number {
  if (!value) return defaultValue;

  const parsed = parseInt(value, 10);
  if (isNaN(parsed) || parsed <= 0) {
    throw new ConfigError(
      `${fieldName} must be a positive integer, got: ${value}`,
      fieldName,
    );
  }
  return parsed;
}

function parseNonNegativeInt(
  value: string,
  defaultValue: number,
  fieldName: string,
  maxValue?: number,
): number {
  if (!value) return defaultValue;

  const parsed = parseInt(value, 10);
  if (isNaN(parsed) || parsed < 0) {
    throw new ConfigError(
      `${fieldName} must be a non-negative integer, got: ${value}`,
      fieldName,
    );
  }
  if (maxValue !== undefined && parsed > maxValue) {
    throw new ConfigError(
      `${fieldName} must not exceed ${maxValue}, got: ${value}`,
      fieldName,
    );
  }
  return parsed;
}

/**
 * Configuration error with field context
 */
export class ConfigError extends Error {
  constructor(
    message: string,
    public readonly field: string,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}
