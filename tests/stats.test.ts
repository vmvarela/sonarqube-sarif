import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  calculateStats,
  filterBySeverity,
  formatStatsForLog,
  setStatsOutputs,
  setMetricsOutputs,
} from "../src/stats";
import type { ConversionStats, ProcessingMetrics } from "../src/stats";
import {
  SonarQubeSearchResponse,
  SonarQubeIssue,
  SonarQubeImpact,
} from "../src/sonarqube-types";

const mockSetOutput = vi.fn();

vi.mock("@actions/core", () => ({
  setOutput: (...args: unknown[]) => mockSetOutput(...args),
}));

function createMockIssue(
  overrides: Partial<SonarQubeIssue> = {},
): SonarQubeIssue {
  return {
    key: "test-key",
    rule: "test:rule",
    severity: "MAJOR",
    component: "project:file.js",
    project: "project",
    message: "Test message",
    status: "OPEN",
    type: "CODE_SMELL",
    ...overrides,
  };
}

function impact(
  softwareQuality: SonarQubeImpact["softwareQuality"],
  severity: SonarQubeImpact["severity"],
): SonarQubeImpact {
  return { softwareQuality, severity };
}

function createMockResponse(
  issues: SonarQubeIssue[] = [],
): SonarQubeSearchResponse {
  return {
    total: issues.length,
    p: 1,
    ps: 100,
    paging: { pageIndex: 1, pageSize: 100, total: issues.length },
    issues,
    components: [{ key: "project:file.js", name: "file.js", qualifier: "FIL" }],
    rules: [{ key: "test:rule", name: "Test Rule", status: "READY" }],
  };
}

describe("stats", () => {
  describe("calculateStats", () => {
    it("returns zero counts for empty issues", () => {
      const stats = calculateStats(createMockResponse());

      expect(stats.totalIssues).toBe(0);
      expect(stats.uniqueRules).toBe(1);
      expect(stats.components).toBe(1);
      expect(stats.bySeverity).toEqual({
        BLOCKER: 0,
        HIGH: 0,
        MEDIUM: 0,
        LOW: 0,
        INFO: 0,
      });
      expect(stats.bySoftwareQuality).toEqual({
        RELIABILITY: 0,
        SECURITY: 0,
        MAINTAINABILITY: 0,
      });
    });

    it("counts issues by highest impact severity", () => {
      const issues = [
        createMockIssue({ impacts: [impact("SECURITY", "BLOCKER")] }),
        createMockIssue({ impacts: [impact("RELIABILITY", "HIGH")] }),
        createMockIssue({ impacts: [impact("SECURITY", "MEDIUM")] }),
        createMockIssue({ impacts: [impact("MAINTAINABILITY", "LOW")] }),
        createMockIssue({ impacts: [impact("RELIABILITY", "INFO")] }),
        // Two impacts: the highest one decides the bucket.
        createMockIssue({
          impacts: [
            impact("MAINTAINABILITY", "BLOCKER"),
            impact("SECURITY", "LOW"),
          ],
        }),
      ];
      const stats = calculateStats(createMockResponse(issues));

      expect(stats.bySeverity.BLOCKER).toBe(2);
      expect(stats.bySeverity.HIGH).toBe(1);
      expect(stats.bySeverity.MEDIUM).toBe(1);
      expect(stats.bySeverity.LOW).toBe(1);
      expect(stats.bySeverity.INFO).toBe(1);
    });

    it("falls back to the legacy severity when impacts are absent", () => {
      const issues = [
        createMockIssue({ severity: "BLOCKER" }),
        createMockIssue({ severity: "CRITICAL" }),
        createMockIssue({ severity: "CRITICAL" }),
        createMockIssue({ severity: "MAJOR" }),
        createMockIssue({ severity: "MINOR" }),
        createMockIssue({ severity: "INFO" }),
      ];
      const stats = calculateStats(createMockResponse(issues));

      expect(stats.bySeverity.BLOCKER).toBe(1);
      expect(stats.bySeverity.HIGH).toBe(2);
      expect(stats.bySeverity.MEDIUM).toBe(1);
      expect(stats.bySeverity.LOW).toBe(1);
      expect(stats.bySeverity.INFO).toBe(1);
    });

    it("prefers impacts over the legacy severity", () => {
      const stats = calculateStats(
        createMockResponse([
          createMockIssue({
            severity: "CRITICAL",
            impacts: [impact("RELIABILITY", "LOW")],
          }),
        ]),
      );

      expect(stats.bySeverity.LOW).toBe(1);
      expect(stats.bySeverity.HIGH).toBe(0);
    });

    it("counts every software quality an issue impacts", () => {
      const issues = [
        createMockIssue({
          impacts: [
            impact("RELIABILITY", "MEDIUM"),
            impact("SECURITY", "LOW"),
          ],
        }),
        createMockIssue({ impacts: [impact("SECURITY", "HIGH")] }),
        createMockIssue({ type: "BUG" }),
        createMockIssue({ type: "VULNERABILITY" }),
        createMockIssue({ type: "CODE_SMELL" }),
      ];
      const stats = calculateStats(createMockResponse(issues));

      // The first issue counts once per quality it impacts.
      expect(stats.bySoftwareQuality.RELIABILITY).toBe(2);
      expect(stats.bySoftwareQuality.SECURITY).toBe(3);
      expect(stats.bySoftwareQuality.MAINTAINABILITY).toBe(1);
    });

    it("maps legacy types when there are no impacts", () => {
      const issues = [
        createMockIssue({ type: "BUG" }),
        createMockIssue({ type: "VULNERABILITY" }),
        createMockIssue({ type: "CODE_SMELL" }),
        createMockIssue({ type: "SECURITY_HOTSPOT" }),
      ];
      const stats = calculateStats(createMockResponse(issues));

      expect(stats.bySoftwareQuality.RELIABILITY).toBe(1);
      expect(stats.bySoftwareQuality.SECURITY).toBe(2);
      expect(stats.bySoftwareQuality.MAINTAINABILITY).toBe(1);
    });

    it("counts normalized hotspots and exposes hotspots-count", () => {
      const issues = [
        createMockIssue({
          key: "hotspot-1",
          type: "SECURITY_HOTSPOT",
          status: "TO_REVIEW",
          severity: undefined,
          impacts: [impact("SECURITY", "HIGH")],
        }),
        createMockIssue({
          key: "hotspot-2",
          type: "SECURITY_HOTSPOT",
          status: "TO_REVIEW",
          severity: undefined,
          impacts: [impact("SECURITY", "LOW")],
        }),
        createMockIssue({ key: "issue-1", type: "VULNERABILITY" }),
      ];
      const stats = calculateStats(createMockResponse(issues));

      expect(stats.totalIssues).toBe(3);
      expect(stats.hotspots).toBe(2);
      // Hotspots count as SECURITY findings alongside the vulnerability.
      expect(stats.bySoftwareQuality.SECURITY).toBe(3);
      expect(stats.bySeverity.HIGH).toBe(1);
      expect(stats.bySeverity.LOW).toBe(1);

      mockSetOutput.mockClear();
      setStatsOutputs(stats);
      expect(mockSetOutput).toHaveBeenCalledWith("hotspots-count", 2);
      expect(mockSetOutput).toHaveBeenCalledWith("security-count", 3);
    });

    it("tracks filtered count", () => {
      const stats = calculateStats(createMockResponse(), 5);

      expect(stats.filtered).toBe(5);
    });
  });

  describe("filterBySeverity", () => {
    const allSeverities = [
      createMockIssue({ key: "1", impacts: [impact("RELIABILITY", "INFO")] }),
      createMockIssue({ key: "2", impacts: [impact("RELIABILITY", "LOW")] }),
      createMockIssue({ key: "3", impacts: [impact("RELIABILITY", "MEDIUM")] }),
      createMockIssue({ key: "4", impacts: [impact("RELIABILITY", "HIGH")] }),
      createMockIssue({
        key: "5",
        impacts: [impact("RELIABILITY", "BLOCKER")],
      }),
    ];

    it("returns all issues when minSeverity is INFO", () => {
      const { filtered, removedCount } = filterBySeverity(
        allSeverities,
        "INFO",
      );

      expect(filtered).toHaveLength(5);
      expect(removedCount).toBe(0);
    });

    it("filters out INFO when minSeverity is LOW", () => {
      const { filtered, removedCount } = filterBySeverity(
        allSeverities,
        "LOW",
      );

      expect(filtered).toHaveLength(4);
      expect(removedCount).toBe(1);
      expect(filtered.map((i) => i.key)).toEqual(["2", "3", "4", "5"]);
    });

    it("filters out INFO and LOW when minSeverity is MEDIUM", () => {
      const { filtered, removedCount } = filterBySeverity(
        allSeverities,
        "MEDIUM",
      );

      expect(filtered).toHaveLength(3);
      expect(removedCount).toBe(2);
      expect(filtered.map((i) => i.key)).toEqual(["3", "4", "5"]);
    });

    it("keeps only HIGH and BLOCKER when minSeverity is HIGH", () => {
      const { filtered, removedCount } = filterBySeverity(
        allSeverities,
        "HIGH",
      );

      expect(filtered).toHaveLength(2);
      expect(removedCount).toBe(3);
      expect(filtered.map((i) => i.key)).toEqual(["4", "5"]);
    });

    it("keeps only BLOCKER when minSeverity is BLOCKER", () => {
      const { filtered, removedCount } = filterBySeverity(
        allSeverities,
        "BLOCKER",
      );

      expect(filtered).toHaveLength(1);
      expect(removedCount).toBe(4);
      expect(filtered[0].key).toBe("5");
    });

    it("uses the highest impact when an issue has several", () => {
      const multiImpact = createMockIssue({
        key: "multi",
        impacts: [
          impact("MAINTAINABILITY", "BLOCKER"),
          impact("SECURITY", "LOW"),
        ],
      });

      const { filtered } = filterBySeverity([multiImpact], "BLOCKER");

      expect(filtered).toHaveLength(1);
    });

    it("prefers impacts over the legacy severity", () => {
      const issue = createMockIssue({
        key: "impacts-win",
        severity: "BLOCKER",
        impacts: [impact("RELIABILITY", "INFO")],
      });

      expect(filterBySeverity([issue], "MEDIUM").filtered).toHaveLength(0);
      expect(filterBySeverity([issue], "INFO").filtered).toHaveLength(1);
    });

    it("falls back to the legacy severity when impacts are absent", () => {
      const legacyIssues = [
        createMockIssue({ key: "critical", severity: "CRITICAL" }),
        createMockIssue({ key: "minor", severity: "MINOR" }),
      ];

      const { filtered } = filterBySeverity(legacyIssues, "HIGH");

      expect(filtered.map((i) => i.key)).toEqual(["critical"]);
    });
  });

  describe("formatStatsForLog", () => {
    it("formats basic stats", () => {
      const stats = {
        totalIssues: 10,
        uniqueRules: 5,
        components: 3,
        bySeverity: { BLOCKER: 0, HIGH: 2, MEDIUM: 5, LOW: 2, INFO: 1 },
        bySoftwareQuality: {
          RELIABILITY: 3,
          SECURITY: 2,
          MAINTAINABILITY: 5,
        },
        hotspots: 0,
        filtered: 0,
      };

      const lines = formatStatsForLog(stats);

      expect(lines).toContain("Total issues: 10");
      expect(lines).toContain("Unique rules: 5");
      expect(lines).toContain("Components: 3");
      expect(lines.some((l) => l.includes("HIGH: 2"))).toBe(true);
      expect(lines.some((l) => l.includes("RELIABILITY: 3"))).toBe(true);
    });

    it("includes filtered count when non-zero", () => {
      const stats = {
        totalIssues: 5,
        uniqueRules: 2,
        components: 1,
        bySeverity: { BLOCKER: 0, HIGH: 0, MEDIUM: 5, LOW: 0, INFO: 0 },
        bySoftwareQuality: {
          RELIABILITY: 0,
          SECURITY: 0,
          MAINTAINABILITY: 5,
        },
        hotspots: 0,
        filtered: 3,
      };

      const lines = formatStatsForLog(stats);

      expect(lines.some((l) => l.includes("Filtered out: 3"))).toBe(true);
    });

    it("omits zero-count severities and qualities from summary", () => {
      const stats = {
        totalIssues: 1,
        uniqueRules: 1,
        components: 1,
        bySeverity: { BLOCKER: 0, HIGH: 0, MEDIUM: 1, LOW: 0, INFO: 0 },
        bySoftwareQuality: {
          RELIABILITY: 0,
          SECURITY: 0,
          MAINTAINABILITY: 1,
        },
        hotspots: 0,
        filtered: 0,
      };

      const lines = formatStatsForLog(stats);
      const severityLine = lines.find((l) => l.includes("By severity"));
      const qualityLine = lines.find((l) => l.includes("By quality"));

      expect(severityLine).not.toContain("BLOCKER");
      expect(severityLine).toContain("MEDIUM: 1");
      expect(qualityLine).not.toContain("RELIABILITY");
      expect(qualityLine).toContain("MAINTAINABILITY: 1");
    });
  });

  describe("setStatsOutputs", () => {
    const baseStats: ConversionStats = {
      totalIssues: 7,
      uniqueRules: 4,
      components: 3,
      bySeverity: { BLOCKER: 1, HIGH: 2, MEDIUM: 3, LOW: 1, INFO: 0 },
      bySoftwareQuality: { RELIABILITY: 4, SECURITY: 2, MAINTAINABILITY: 3 },
      hotspots: 1,
      filtered: 0,
    };

    beforeEach(() => {
      mockSetOutput.mockClear();
    });

    it("sets the severity and software quality count outputs", () => {
      setStatsOutputs(baseStats);

      expect(mockSetOutput).toHaveBeenCalledWith("issues-count", 7);
      expect(mockSetOutput).toHaveBeenCalledWith("rules-count", 4);
      expect(mockSetOutput).toHaveBeenCalledWith("components-count", 3);
      expect(mockSetOutput).toHaveBeenCalledWith("hotspots-count", 1);
      expect(mockSetOutput).toHaveBeenCalledWith("blocker-count", 1);
      expect(mockSetOutput).toHaveBeenCalledWith("high-count", 2);
      expect(mockSetOutput).toHaveBeenCalledWith("medium-count", 3);
      expect(mockSetOutput).toHaveBeenCalledWith("low-count", 1);
      expect(mockSetOutput).toHaveBeenCalledWith("info-count", 0);
      expect(mockSetOutput).toHaveBeenCalledWith("reliability-count", 4);
      expect(mockSetOutput).toHaveBeenCalledWith("security-count", 2);
      expect(mockSetOutput).toHaveBeenCalledWith("maintainability-count", 3);
      expect(mockSetOutput).toHaveBeenCalledTimes(12);
    });

    it("does not emit the legacy severity or type outputs", () => {
      setStatsOutputs(baseStats);

      const names = mockSetOutput.mock.calls.map(([name]) => name);
      expect(names).not.toContain("critical-count");
      expect(names).not.toContain("major-count");
      expect(names).not.toContain("minor-count");
      expect(names).not.toContain("bugs-count");
      expect(names).not.toContain("vulnerabilities-count");
      expect(names).not.toContain("code-smells-count");
    });
  });

  describe("setMetricsOutputs", () => {
    const baseMetrics: ProcessingMetrics = {
      apiRequestCount: 10,
      apiErrorCount: 2,
      apiRetryCount: 1,
      pagesFetched: 3,
      ruleFetchSuccessRate: 95.5,
      sarifFileSizeBytes: 12345,
      processingTimeMs: 4200,
    };

    beforeEach(() => {
      mockSetOutput.mockClear();
    });

    it("sets all 7 metric outputs", () => {
      setMetricsOutputs(baseMetrics);

      expect(mockSetOutput).toHaveBeenCalledTimes(7);
    });

    it("sets api-request-count correctly", () => {
      setMetricsOutputs(baseMetrics);
      expect(mockSetOutput).toHaveBeenCalledWith("api-request-count", 10);
    });

    it("sets api-error-count correctly", () => {
      setMetricsOutputs(baseMetrics);
      expect(mockSetOutput).toHaveBeenCalledWith("api-error-count", 2);
    });

    it("sets api-retry-count correctly", () => {
      setMetricsOutputs(baseMetrics);
      expect(mockSetOutput).toHaveBeenCalledWith("api-retry-count", 1);
    });

    it("sets pages-fetched correctly", () => {
      setMetricsOutputs(baseMetrics);
      expect(mockSetOutput).toHaveBeenCalledWith("pages-fetched", 3);
    });

    it("rounds rule-fetch-success-rate to nearest integer", () => {
      setMetricsOutputs(baseMetrics); // 95.5 → 96
      expect(mockSetOutput).toHaveBeenCalledWith("rule-fetch-success-rate", 96);
    });

    it("sets sarif-file-size-bytes correctly", () => {
      setMetricsOutputs(baseMetrics);
      expect(mockSetOutput).toHaveBeenCalledWith(
        "sarif-file-size-bytes",
        12345,
      );
    });

    it("sets processing-time-ms correctly", () => {
      setMetricsOutputs(baseMetrics);
      expect(mockSetOutput).toHaveBeenCalledWith("processing-time-ms", 4200);
    });

    it("handles 0% rule fetch success rate", () => {
      setMetricsOutputs({ ...baseMetrics, ruleFetchSuccessRate: 0 });
      expect(mockSetOutput).toHaveBeenCalledWith("rule-fetch-success-rate", 0);
    });

    it("handles 100% rule fetch success rate", () => {
      setMetricsOutputs({ ...baseMetrics, ruleFetchSuccessRate: 100 });
      expect(mockSetOutput).toHaveBeenCalledWith(
        "rule-fetch-success-rate",
        100,
      );
    });
  });
});
