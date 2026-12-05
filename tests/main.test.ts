/**
 * Integration tests for main.ts — fail-on-severity behaviour (issue #11).
 *
 * These tests import and invoke the real run() function from main.ts with all
 * external dependencies mocked. This ensures the actual execution path in
 * main.ts is exercised, not a manual re-implementation of it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "fs";
import type { ActionConfig } from "../src/config";
import type {
  SonarQubeSearchResponse,
  SonarQubeIssue,
} from "../src/sonarqube-types";

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockSetFailed = vi.fn();
const mockSetOutput = vi.fn();
const mockGetInput = vi.fn();
const mockInfo = vi.fn();
const mockWarning = vi.fn();
const mockDebug = vi.fn();
const mockError = vi.fn();
const mockSetSecret = vi.fn();

vi.mock("@actions/core", () => ({
  info: mockInfo,
  debug: mockDebug,
  warning: mockWarning,
  error: mockError,
  getInput: mockGetInput,
  setFailed: mockSetFailed,
  setOutput: mockSetOutput,
  setSecret: mockSetSecret,
  summary: {
    addHeading: vi.fn().mockReturnThis(),
    addTable: vi.fn().mockReturnThis(),
    write: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@actions/github", () => ({
  context: {
    repo: { repo: "test-repo", owner: "test-owner" },
    sha: "abc123",
    ref: "refs/heads/main",
    payload: {},
  },
  getOctokit: vi.fn(),
}));

const mockFetchAllIssues = vi.fn();
const mockFetchHotspots = vi.fn();
const mockWaitForProcessing = vi.fn().mockResolvedValue(undefined);
const mockGetMetrics = vi.fn().mockReturnValue({
  apiRequestCount: 5,
  apiErrorCount: 0,
  apiRetryCount: 0,
  pagesFetched: 1,
  ruleFetchSuccessRate: 100,
});

vi.mock("../src/client", () => ({
  SonarQubeClient: vi.fn().mockImplementation(function () {
    return {
      fetchAllIssues: mockFetchAllIssues,
      fetchHotspots: mockFetchHotspots,
      waitForProcessing: mockWaitForProcessing,
      applyProcessingDelay: vi.fn().mockResolvedValue(undefined),
      getMetrics: mockGetMetrics,
    };
  }),
}));

vi.mock("fs", () => ({
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  statSync: vi.fn().mockReturnValue({ size: 2048 }),
}));

const mockParseConfig = vi.fn();
const mockMaskSecrets = vi.fn();

vi.mock("../src/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config")>();
  return {
    ...actual,
    parseConfig: mockParseConfig,
    maskSecrets: mockMaskSecrets,
  };
});

vi.mock("../src/pr-comment", () => ({
  writePrComment: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../src/preflight", () => ({
  validateConfig: vi.fn().mockResolvedValue(undefined),
}));

const mockCheckPinnedRun = vi.fn();
const mockReadReportTask = vi.fn();
const mockResolvePinnedAnalysis = vi.fn();
const mockVerifyPinnedIdentity = vi.fn();

vi.mock("../src/pin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/pin")>();
  return {
    ...actual,
    checkPinnedRun: mockCheckPinnedRun,
    readReportTask: mockReadReportTask,
    resolvePinnedAnalysis: mockResolvePinnedAnalysis,
    verifyPinnedIdentity: mockVerifyPinnedIdentity,
  };
});

vi.mock("../src/github-checks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/github-checks")>();
  return {
    ...actual,
    // Keep shouldFailCheck real — that's what we're testing
    createCheckRun: vi.fn().mockImplementation(async () => {
      // Default: succeeds silently (no token path or happy path)
    }),
  };
});

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const baseConfig: ActionConfig = {
  sonarHostUrl: "https://sonarqube.example.com",
  sonarToken: "token",
  projectKey: "my-project",
  projectKeySource: "input",
  repositoryProjectKey: "my-project",
  outputFile: "results.sarif",
  minSeverity: "INFO",
  failOnSeverity: undefined,
  githubToken: undefined,
  branch: undefined,
  pullRequestNumber: undefined,
  waitForProcessing: false,
  maxWaitTime: 300,
  pollingInterval: 10,
  processingDelay: 0,
  includeResolved: false,
  includeHotspots: false,
  prComment: false,
  skipPreflight: true, // Skip pre-flight in unit tests
  pinToAnalysis: false,
  reportTaskPath: undefined,
};

const responseWithCritical: SonarQubeSearchResponse = {
  total: 1,
  p: 1,
  ps: 100,
  issues: [
    {
      key: "issue-1",
      rule: "squid:S001",
      severity: "CRITICAL",
      component: "my-project:src/Main.java",
      project: "my-project",
      message: "Critical issue",
      status: "OPEN",
      type: "BUG",
    },
  ],
  components: [
    {
      key: "my-project:src/Main.java",
      name: "Main.java",
      path: "src/Main.java",
      qualifier: "FIL",
    },
  ],
  rules: [],
  paging: { pageIndex: 1, pageSize: 100, total: 1 },
};

const responseEmpty: SonarQubeSearchResponse = {
  total: 0,
  p: 1,
  ps: 100,
  issues: [],
  components: [],
  rules: [],
  paging: { pageIndex: 1, pageSize: 100, total: 0 },
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("main — fail-on-severity (issue #11)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWaitForProcessing.mockResolvedValue(undefined);
  });

  it("(a) fails the action when fail-on-severity threshold is met and GitHub token is missing", async () => {
    mockParseConfig.mockReturnValue({
      ...baseConfig,
      githubToken: undefined, // no token → createCheckRun returns early
      failOnSeverity: "MEDIUM",
    });
    mockFetchAllIssues.mockResolvedValue(responseWithCritical);

    const { run } = await import("../src/main");
    await run();

    // The real shouldFailCheck() sees legacy CRITICAL → HIGH >= MEDIUM → true → setFailed
    expect(mockSetFailed).toHaveBeenCalledWith(
      expect.stringContaining("MEDIUM severity"),
    );
    // Success banner must NOT be printed when action fails
    expect(mockInfo).not.toHaveBeenCalledWith(
      expect.stringContaining("SARIF file created successfully"),
    );
  });

  it("(b) fails the action when fail-on-severity threshold is met even if check run API call fails", async () => {
    mockParseConfig.mockReturnValue({
      ...baseConfig,
      githubToken: "gh-token",
      failOnSeverity: "MEDIUM",
    });
    mockFetchAllIssues.mockResolvedValue(responseWithCritical);

    // Override createCheckRun mock to simulate API failure (swallowed as warning)
    const githubChecks = await import("../src/github-checks");
    vi.mocked(githubChecks.createCheckRun).mockImplementationOnce(async () => {
      mockWarning("Failed to create check run: GitHub API 500");
    });

    const { run } = await import("../src/main");
    await run();

    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining("Failed to create check run"),
    );
    expect(mockSetFailed).toHaveBeenCalledWith(
      expect.stringContaining("MEDIUM severity"),
    );
    expect(mockInfo).not.toHaveBeenCalledWith(
      expect.stringContaining("SARIF file created successfully"),
    );
  });

  it("(c) does not fail the action when no issues exceed the severity threshold", async () => {
    mockParseConfig.mockReturnValue({
      ...baseConfig,
      failOnSeverity: "BLOCKER", // threshold above HIGH
    });
    mockFetchAllIssues.mockResolvedValue(responseWithCritical);

    const { run } = await import("../src/main");
    await run();

    // legacy CRITICAL → HIGH < BLOCKER → shouldFailCheck returns false → no setFailed
    expect(mockSetFailed).not.toHaveBeenCalled();
    expect(mockInfo).toHaveBeenCalledWith(
      expect.stringContaining("SARIF file created successfully"),
    );
  });

  it("(d) does not fail the action when failOnSeverity is not configured", async () => {
    mockParseConfig.mockReturnValue({
      ...baseConfig,
      failOnSeverity: undefined,
    });
    mockFetchAllIssues.mockResolvedValue(responseWithCritical);

    const { run } = await import("../src/main");
    await run();

    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it("(e) does not fail the action when there are no issues at all", async () => {
    mockParseConfig.mockReturnValue({
      ...baseConfig,
      failOnSeverity: "INFO", // lowest threshold possible
    });
    mockFetchAllIssues.mockResolvedValue(responseEmpty);

    const { run } = await import("../src/main");
    await run();

    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it("(f) sets processing metric outputs on successful run", async () => {
    mockParseConfig.mockReturnValue({ ...baseConfig });
    mockFetchAllIssues.mockResolvedValue(responseWithCritical);

    const { run } = await import("../src/main");
    await run();

    expect(mockSetOutput).toHaveBeenCalledWith("api-request-count", 5);
    expect(mockSetOutput).toHaveBeenCalledWith("api-error-count", 0);
    expect(mockSetOutput).toHaveBeenCalledWith("api-retry-count", 0);
    expect(mockSetOutput).toHaveBeenCalledWith("pages-fetched", 1);
    expect(mockSetOutput).toHaveBeenCalledWith("rule-fetch-success-rate", 100);
    expect(mockSetOutput).toHaveBeenCalledWith("sarif-file-size-bytes", 2048);
    expect(mockSetOutput).toHaveBeenCalledWith(
      "processing-time-ms",
      expect.any(Number),
    );
  });

  it("(g) calls validateConfig when skipPreflight is false", async () => {
    mockParseConfig.mockReturnValue({ ...baseConfig, skipPreflight: false });
    mockFetchAllIssues.mockResolvedValue(responseEmpty);

    const preflight = await import("../src/preflight");
    const { run } = await import("../src/main");
    await run();

    expect(vi.mocked(preflight.validateConfig)).toHaveBeenCalledTimes(1);
  });

  it("(h) skips validateConfig when skipPreflight is true", async () => {
    mockParseConfig.mockReturnValue({ ...baseConfig, skipPreflight: true });
    mockFetchAllIssues.mockResolvedValue(responseEmpty);

    const preflight = await import("../src/preflight");
    const { run } = await import("../src/main");
    await run();

    expect(vi.mocked(preflight.validateConfig)).not.toHaveBeenCalled();
  });
});

describe("main — pin-to-analysis (issue #79)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWaitForProcessing.mockResolvedValue(undefined);
    mockGetInput.mockReturnValue("");
  });

  const pinnedConfig = (): ActionConfig => ({
    ...baseConfig,
    pinToAnalysis: true,
    reportTaskPath: ".scannerwork/report-task.txt",
  });

  it("runs the pinned flow and reports export-status ok", async () => {
    mockParseConfig.mockReturnValue(pinnedConfig());
    mockReadReportTask.mockReturnValue({ ceTaskId: "task-1" });
    mockResolvePinnedAnalysis.mockResolvedValue({
      analysisId: "analysis-1",
      revision: "abc123",
    });
    mockVerifyPinnedIdentity.mockResolvedValue(undefined);
    mockFetchAllIssues.mockResolvedValue(responseWithCritical);

    const { run } = await import("../src/main");
    await run();

    expect(mockCheckPinnedRun).toHaveBeenCalledTimes(1);
    expect(mockResolvePinnedAnalysis).toHaveBeenCalledTimes(1);
    expect(mockWaitForProcessing).not.toHaveBeenCalled();
    expect(mockVerifyPinnedIdentity).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { analysisId: "analysis-1", revision: "abc123" },
    );
    expect(mockSetOutput).toHaveBeenCalledWith("export-status", "ok");
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it("fails without writing SARIF when the analysis was superseded", async () => {
    mockParseConfig.mockReturnValue(pinnedConfig());
    mockReadReportTask.mockReturnValue({ ceTaskId: "task-1" });
    const pin = await import("../src/pin");
    mockResolvePinnedAnalysis.mockRejectedValue(
      new pin.PinError("stale-analysis", "superseded"),
    );
    mockGetInput.mockReturnValue("true");

    const { run } = await import("../src/main");
    await run();

    expect(mockSetOutput).toHaveBeenCalledWith(
      "export-status",
      "stale-analysis",
    );
    expect(mockSetFailed).toHaveBeenCalledWith("superseded");
    expect(fs.writeFileSync).not.toHaveBeenCalled();

    const githubChecks = await import("../src/github-checks");
    expect(vi.mocked(githubChecks.createCheckRun)).not.toHaveBeenCalled();
    const prComment = await import("../src/pr-comment");
    expect(vi.mocked(prComment.writePrComment)).not.toHaveBeenCalled();
  });

  it("maps an incomplete pinned fetch to incomplete-fetch", async () => {
    mockParseConfig.mockReturnValue(pinnedConfig());
    mockReadReportTask.mockReturnValue({ ceTaskId: "task-1" });
    mockResolvePinnedAnalysis.mockResolvedValue({
      analysisId: "analysis-1",
      revision: "abc123",
    });
    const { SonarQubeError } = await import("../src/errors");
    mockFetchAllIssues.mockRejectedValue(
      new SonarQubeError("short window", "INCOMPLETE_FETCH"),
    );
    mockGetInput.mockReturnValue("true");

    const { run } = await import("../src/main");
    await run();

    expect(mockSetOutput).toHaveBeenCalledWith(
      "export-status",
      "incomplete-fetch",
    );
    expect(mockSetFailed).toHaveBeenCalled();
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });

  it("maps a pinned config error to invalid-metadata", async () => {
    const { ConfigError } = await import("../src/config");
    mockParseConfig.mockImplementation(() => {
      throw new ConfigError("report-task-path is required", "report-task-path");
    });
    mockGetInput.mockReturnValue("true");

    const { run } = await import("../src/main");
    await run();

    expect(mockSetOutput).toHaveBeenCalledWith(
      "export-status",
      "invalid-metadata",
    );
    expect(mockSetFailed).toHaveBeenCalledWith("report-task-path is required");
  });

  it("keeps legacy behavior when pin-to-analysis is off", async () => {
    mockParseConfig.mockReturnValue({ ...baseConfig });
    mockFetchAllIssues.mockResolvedValue(responseWithCritical);
    mockGetInput.mockReturnValue("false");

    const { run } = await import("../src/main");
    await run();

    expect(mockCheckPinnedRun).not.toHaveBeenCalled();
    expect(mockReadReportTask).not.toHaveBeenCalled();
    expect(mockResolvePinnedAnalysis).not.toHaveBeenCalled();
    expect(mockVerifyPinnedIdentity).not.toHaveBeenCalled();
    expect(mockSetOutput).toHaveBeenCalledWith("export-status", "ok");
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it("still exports when min-severity filters a complete fetch", async () => {
    mockParseConfig.mockReturnValue({
      ...pinnedConfig(),
      minSeverity: "MEDIUM",
    });
    mockReadReportTask.mockReturnValue({ ceTaskId: "task-1" });
    mockResolvePinnedAnalysis.mockResolvedValue({
      analysisId: "analysis-1",
      revision: "abc123",
    });
    mockVerifyPinnedIdentity.mockResolvedValue(undefined);
    mockFetchAllIssues.mockResolvedValue({
      ...responseWithCritical,
      total: 2,
      issues: [
        responseWithCritical.issues[0],
        {
          ...responseWithCritical.issues[0],
          key: "issue-2",
          severity: "MINOR",
          message: "Minor issue",
        },
      ],
      paging: { pageIndex: 1, pageSize: 100, total: 2 },
    });

    const { run } = await import("../src/main");
    await run();

    expect(mockSetOutput).toHaveBeenCalledWith("export-status", "ok");
    expect(mockSetOutput).toHaveBeenCalledWith("issues-count", 1);
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it("rejects before preflight so no API call happens first", async () => {
    mockParseConfig.mockReturnValue({
      ...pinnedConfig(),
      skipPreflight: false,
    });
    mockReadReportTask.mockReturnValue({ ceTaskId: "task-1" });
    mockResolvePinnedAnalysis.mockResolvedValue({
      analysisId: "analysis-1",
      revision: "abc123",
    });
    mockVerifyPinnedIdentity.mockResolvedValue(undefined);
    mockFetchAllIssues.mockResolvedValue(responseEmpty);

    const preflight = await import("../src/preflight");
    const { run } = await import("../src/main");
    await run();

    const pinOrder = mockCheckPinnedRun.mock.invocationCallOrder[0];
    const readOrder = mockReadReportTask.mock.invocationCallOrder[0];
    const preflightOrder = vi.mocked(preflight.validateConfig).mock
      .invocationCallOrder[0];

    expect(pinOrder).toBeLessThan(preflightOrder);
    expect(readOrder).toBeLessThan(preflightOrder);
  });

  it("verifies identity after the fetch and reports ok only after writing", async () => {
    mockParseConfig.mockReturnValue(pinnedConfig());
    mockReadReportTask.mockReturnValue({ ceTaskId: "task-1" });
    mockResolvePinnedAnalysis.mockResolvedValue({
      analysisId: "analysis-1",
      revision: "abc123",
    });
    mockVerifyPinnedIdentity.mockResolvedValue(undefined);
    mockFetchAllIssues.mockResolvedValue(responseWithCritical);

    const { run } = await import("../src/main");
    await run();

    const fetchOrder = mockFetchAllIssues.mock.invocationCallOrder[0];
    const verifyOrder = mockVerifyPinnedIdentity.mock.invocationCallOrder[0];
    const writeOrder = vi.mocked(fs.writeFileSync).mock.invocationCallOrder[0];
    const okIndex = mockSetOutput.mock.calls.findIndex(
      ([name]) => name === "export-status",
    );
    const okOrder = mockSetOutput.mock.invocationCallOrder[okIndex];

    expect(fetchOrder).toBeLessThan(verifyOrder);
    expect(verifyOrder).toBeLessThan(writeOrder);
    expect(writeOrder).toBeLessThan(okOrder);
  });

  it("maps a 403 during the fetch to permission-denied", async () => {
    mockParseConfig.mockReturnValue(pinnedConfig());
    mockReadReportTask.mockReturnValue({ ceTaskId: "task-1" });
    mockResolvePinnedAnalysis.mockResolvedValue({
      analysisId: "analysis-1",
      revision: "abc123",
    });
    const { SonarQubeError } = await import("../src/errors");
    mockFetchAllIssues.mockRejectedValue(
      new SonarQubeError("denied", "PERMISSION_DENIED", 403),
    );
    mockGetInput.mockReturnValue("true");

    const { run } = await import("../src/main");
    await run();

    expect(mockSetOutput).toHaveBeenCalledWith(
      "export-status",
      "permission-denied",
    );
  });

  it("does not label unrelated config errors as invalid-metadata", async () => {
    const { ConfigError } = await import("../src/config");
    mockParseConfig.mockImplementation(() => {
      throw new ConfigError("max-wait-time must be positive", "max-wait-time");
    });
    mockGetInput.mockReturnValue("true");

    const { run } = await import("../src/main");
    await run();

    expect(mockSetOutput).not.toHaveBeenCalledWith(
      "export-status",
      "invalid-metadata",
    );
    expect(mockSetFailed).toHaveBeenCalled();
  });
});

describe("main — include-hotspots", () => {
  const hotspotIssue = (
    key: string,
    severity: "HIGH" | "MEDIUM" | "LOW",
    message: string,
  ): SonarQubeIssue => ({
    key,
    rule: "java:S2068",
    component: "my-project:src/Main.java",
    project: "my-project",
    message,
    status: "TO_REVIEW",
    type: "SECURITY_HOTSPOT",
    line: 42,
    impacts: [{ softwareQuality: "SECURITY", severity }],
  });

  const emptyHotspots = { issues: [], components: [], rules: [] };

  beforeEach(() => {
    vi.clearAllMocks();
    mockWaitForProcessing.mockResolvedValue(undefined);
    mockGetInput.mockReturnValue("");
    mockFetchHotspots.mockResolvedValue(emptyHotspots);
  });

  it("fetches hotspots between fetchAllIssues and the pin verification", async () => {
    mockParseConfig.mockReturnValue({
      ...baseConfig,
      includeHotspots: true,
      pinToAnalysis: true,
      reportTaskPath: ".scannerwork/report-task.txt",
    });
    mockReadReportTask.mockReturnValue({ ceTaskId: "task-1" });
    mockResolvePinnedAnalysis.mockResolvedValue({
      analysisId: "analysis-1",
      revision: "abc123",
    });
    mockVerifyPinnedIdentity.mockResolvedValue(undefined);
    mockFetchAllIssues.mockResolvedValue(responseWithCritical);

    const { run } = await import("../src/main");
    await run();

    const fetchOrder = mockFetchAllIssues.mock.invocationCallOrder[0];
    const hotspotOrder = mockFetchHotspots.mock.invocationCallOrder[0];
    const verifyOrder = mockVerifyPinnedIdentity.mock.invocationCallOrder[0];
    const writeOrder = vi.mocked(fs.writeFileSync).mock.invocationCallOrder[0];

    expect(hotspotOrder).toBeTypeOf("number");
    expect(fetchOrder).toBeLessThan(hotspotOrder);
    expect(hotspotOrder).toBeLessThan(verifyOrder);
    expect(verifyOrder).toBeLessThan(writeOrder);
    expect(mockSetOutput).toHaveBeenCalledWith("export-status", "ok");
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it("merges hotspots and counts them after the severity filter", async () => {
    mockParseConfig.mockReturnValue({
      ...baseConfig,
      includeHotspots: true,
      minSeverity: "MEDIUM",
    });
    mockFetchAllIssues.mockResolvedValue(responseEmpty);
    mockFetchHotspots.mockResolvedValue({
      issues: [
        hotspotIssue("hotspot-high", "HIGH", "Hard-coded credential"),
        hotspotIssue("hotspot-low", "LOW", "Weak hash function"),
      ],
      components: [
        {
          key: "my-project:src/Main.java",
          name: "Main.java",
          path: "src/Main.java",
          qualifier: "FIL",
        },
      ],
      rules: [
        {
          key: "java:S2068",
          name: "Hard-coded credentials",
          status: "READY",
          type: "SECURITY_HOTSPOT",
          impacts: [{ softwareQuality: "SECURITY", severity: "HIGH" }],
        },
      ],
    });

    const { run } = await import("../src/main");
    await run();

    expect(mockFetchHotspots).toHaveBeenCalledTimes(1);
    // The LOW hotspot is dropped by min-severity: MEDIUM.
    expect(mockSetOutput).toHaveBeenCalledWith("issues-count", 1);
    expect(mockSetOutput).toHaveBeenCalledWith("hotspots-count", 1);
    expect(mockSetOutput).toHaveBeenCalledWith("security-count", 1);
    expect(mockSetOutput).toHaveBeenCalledWith("high-count", 1);
    expect(mockSetOutput).toHaveBeenCalledWith("export-status", "ok");
    expect(mockSetFailed).not.toHaveBeenCalled();
    expect(fs.writeFileSync).toHaveBeenCalled();
  });

  it("does not fetch hotspots when include-hotspots is off", async () => {
    mockParseConfig.mockReturnValue({ ...baseConfig });
    mockFetchAllIssues.mockResolvedValue(responseEmpty);

    const { run } = await import("../src/main");
    await run();

    expect(mockFetchHotspots).not.toHaveBeenCalled();
    expect(mockSetOutput).toHaveBeenCalledWith("hotspots-count", 0);
  });

  it("still exports when the hotspots endpoint returns nothing (403)", async () => {
    mockParseConfig.mockReturnValue({ ...baseConfig, includeHotspots: true });
    mockFetchAllIssues.mockResolvedValue(responseEmpty);
    mockFetchHotspots.mockResolvedValue(emptyHotspots);

    const { run } = await import("../src/main");
    await run();

    expect(mockSetOutput).toHaveBeenCalledWith("export-status", "ok");
    expect(mockSetOutput).toHaveBeenCalledWith("hotspots-count", 0);
    expect(mockSetFailed).not.toHaveBeenCalled();
  });
});
