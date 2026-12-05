/**
 * Statistics and metrics for conversion results
 */

import * as coreModule from "@actions/core";
import {
  SonarQubeSearchResponse,
  SonarQubeIssue,
  SoftwareQuality,
} from "./sonarqube-types";
import {
  ImpactSeverityLevel,
  IMPACT_SEVERITY_ORDER,
  maxImpactSeverity,
  softwareQualities,
} from "./config";

export interface ConversionStats {
  totalIssues: number;
  uniqueRules: number;
  components: number;
  bySeverity: Record<ImpactSeverityLevel, number>;
  bySoftwareQuality: Record<SoftwareQuality, number>;
  /** Findings of type SECURITY_HOTSPOT (opt-in via include-hotspots) */
  hotspots: number;
  filtered: number;
}

export interface ProcessingMetrics {
  /** Total HTTP requests made (including retries) */
  apiRequestCount: number;
  /** Total failed requests before retry succeeded or gave up */
  apiErrorCount: number;
  /** Total retry attempts across all requests */
  apiRetryCount: number;
  /** Total pagination pages retrieved */
  pagesFetched: number;
  /** Percentage of rule details successfully fetched (0–100) */
  ruleFetchSuccessRate: number;
  /** Size of the generated SARIF file in bytes */
  sarifFileSizeBytes: number;
  /** Total action duration in milliseconds */
  processingTimeMs: number;
}

/**
 * Calculate statistics from SonarQube response
 */
export function calculateStats(
  data: SonarQubeSearchResponse,
  filtered: number = 0,
): ConversionStats {
  const bySeverity: Record<ImpactSeverityLevel, number> = {
    BLOCKER: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
    INFO: 0,
  };

  const bySoftwareQuality: Record<SoftwareQuality, number> = {
    RELIABILITY: 0,
    SECURITY: 0,
    MAINTAINABILITY: 0,
  };

  for (const issue of data.issues) {
    bySeverity[maxImpactSeverity(issue.impacts, issue.severity)]++;
    // An issue counts toward every quality it impacts.
    for (const quality of softwareQualities(issue.impacts, issue.type)) {
      bySoftwareQuality[quality]++;
    }
  }

  return {
    totalIssues: data.issues.length,
    uniqueRules: data.rules.length,
    components: data.components.length,
    bySeverity,
    bySoftwareQuality,
    hotspots: data.issues.filter((issue) => issue.type === "SECURITY_HOTSPOT")
      .length,
    filtered,
  };
}

/**
 * Filter issues by minimum severity
 */
export function filterBySeverity(
  issues: SonarQubeIssue[],
  minSeverity: ImpactSeverityLevel,
): { filtered: SonarQubeIssue[]; removedCount: number } {
  const minLevel = IMPACT_SEVERITY_ORDER[minSeverity];
  const filtered = issues.filter(
    (issue) =>
      IMPACT_SEVERITY_ORDER[maxImpactSeverity(issue.impacts, issue.severity)] >=
      minLevel,
  );

  return {
    filtered,
    removedCount: issues.length - filtered.length,
  };
}

/**
 * Format stats for logging
 */
export function formatStatsForLog(stats: ConversionStats): string[] {
  const lines: string[] = [
    `Total issues: ${stats.totalIssues}`,
    `Unique rules: ${stats.uniqueRules}`,
    `Components: ${stats.components}`,
  ];

  if (stats.filtered > 0) {
    lines.push(`Filtered out: ${stats.filtered} (below severity threshold)`);
  }

  const severities = Object.entries(stats.bySeverity)
    .filter(([_, count]) => count > 0)
    .map(([sev, count]) => `${sev}: ${count}`)
    .join(", ");

  if (severities) {
    lines.push(`By severity: ${severities}`);
  }

  const qualities = Object.entries(stats.bySoftwareQuality)
    .filter(([_, count]) => count > 0)
    .map(([quality, count]) => `${quality}: ${count}`)
    .join(", ");

  if (qualities) {
    lines.push(`By quality: ${qualities}`);
  }

  return lines;
}

/**
 * Set action outputs for stats
 */
export function setStatsOutputs(stats: ConversionStats): void {
  // Import is at top level, but function is designed to work with mock in tests
  const core = coreModule;

  core.setOutput("issues-count", stats.totalIssues);
  core.setOutput("rules-count", stats.uniqueRules);
  core.setOutput("components-count", stats.components);
  core.setOutput("hotspots-count", stats.hotspots);

  // Individual severity counts
  core.setOutput("blocker-count", stats.bySeverity.BLOCKER ?? 0);
  core.setOutput("high-count", stats.bySeverity.HIGH ?? 0);
  core.setOutput("medium-count", stats.bySeverity.MEDIUM ?? 0);
  core.setOutput("low-count", stats.bySeverity.LOW ?? 0);
  core.setOutput("info-count", stats.bySeverity.INFO ?? 0);

  // Individual software quality counts
  core.setOutput("reliability-count", stats.bySoftwareQuality.RELIABILITY ?? 0);
  core.setOutput("security-count", stats.bySoftwareQuality.SECURITY ?? 0);
  core.setOutput(
    "maintainability-count",
    stats.bySoftwareQuality.MAINTAINABILITY ?? 0,
  );
}

/**
 * Set action outputs for processing metrics
 */
export function setMetricsOutputs(metrics: ProcessingMetrics): void {
  const core = coreModule;

  core.setOutput("api-request-count", metrics.apiRequestCount);
  core.setOutput("api-error-count", metrics.apiErrorCount);
  core.setOutput("api-retry-count", metrics.apiRetryCount);
  core.setOutput("pages-fetched", metrics.pagesFetched);
  core.setOutput(
    "rule-fetch-success-rate",
    Math.round(metrics.ruleFetchSuccessRate),
  );
  core.setOutput("sarif-file-size-bytes", metrics.sarifFileSizeBytes);
  core.setOutput("processing-time-ms", metrics.processingTimeMs);
}
