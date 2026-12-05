import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SonarQubeError } from "../src/errors";

// Mock @actions/core
vi.mock("@actions/core", () => ({
  info: vi.fn(),
  debug: vi.fn(),
  warning: vi.fn(),
}));

// Store mock functions in a module-level object that can be accessed by the hoisted mock
const axiosMocks = {
  get: vi.fn(),
  create: vi.fn(),
  requestInterceptorFn: null as ((config: unknown) => unknown) | null,
  responseInterceptorOnFulfilled: null as ((res: unknown) => unknown) | null,
  responseInterceptorOnRejected: null as ((err: unknown) => unknown) | null,
};

vi.mock("axios", () => ({
  default: {
    create: (...args: unknown[]) => {
      axiosMocks.create(...args);

      // Instrumented get: runs request interceptor before the mock, and
      // response interceptors after — mirrors real axios behaviour.
      const instrumentedGet = async (...getArgs: unknown[]) => {
        // Run request interceptor if registered
        if (axiosMocks.requestInterceptorFn) {
          axiosMocks.requestInterceptorFn(getArgs[0]);
        }
        try {
          const result = await axiosMocks.get(...getArgs);
          return axiosMocks.responseInterceptorOnFulfilled
            ? axiosMocks.responseInterceptorOnFulfilled(result)
            : result;
        } catch (err) {
          if (axiosMocks.responseInterceptorOnRejected) {
            return axiosMocks.responseInterceptorOnRejected(err);
          }
          throw err;
        }
      };

      return {
        get: instrumentedGet,
        interceptors: {
          request: {
            use: (fn: (config: unknown) => unknown) => {
              axiosMocks.requestInterceptorFn = fn;
            },
          },
          response: {
            use: (
              onFulfilled: (res: unknown) => unknown,
              onRejected: (err: unknown) => unknown,
            ) => {
              axiosMocks.responseInterceptorOnFulfilled = onFulfilled;
              axiosMocks.responseInterceptorOnRejected = onRejected;
            },
          },
        },
      };
    },
    isAxiosError: (error: unknown) =>
      (error as { isAxiosError?: boolean })?.isAxiosError === true,
  },
}));

// Import after mocks are set up
import { SonarQubeClient } from "../src/client";
import { ActionConfig } from "../src/config";
import * as core from "@actions/core";

describe("SonarQubeClient", () => {
  const mockConfig: ActionConfig = {
    sonarHostUrl: "https://sonar.example.com",
    sonarToken: "test-token",
    projectKey: "my-project",
    projectKeySource: "input",
    repositoryProjectKey: "my-project",
    outputFile: "sonarqube.sarif",
    pullRequestNumber: undefined,
    waitForProcessing: true,
    maxWaitTime: 300,
    pollingInterval: 10,
    processingDelay: 0,
    minSeverity: "INFO",
    includeResolved: false,
    includeHotspots: false,
    prComment: false,
    failOnSeverity: undefined,
    githubToken: undefined,
    skipPreflight: false,
    pinToAnalysis: false,
    reportTaskPath: undefined,
  };

  type TestIssue = {
    key: string;
    rule: string;
    severity: string;
    component: string;
    project: string;
    message: string;
    status: string;
    type: string;
    creationDate?: string;
    line?: number;
    effort?: string;
    debt?: string;
    flows?: unknown[];
    impacts?: Array<{ softwareQuality: string; severity: string }>;
    cleanCodeAttribute?: string;
    cleanCodeAttributeCategory?: string;
    textRange?: {
      startLine: number;
      endLine: number;
      startOffset: number;
      endOffset: number;
    };
  };

  type TestComponent = {
    key: string;
    name: string;
    path?: string;
    qualifier?: string;
  };

  type TestRule = {
    key: string;
    name: string;
    status: string;
    lang?: string;
    langName?: string;
    severity?: string;
    type?: string;
    impacts?: Array<{ softwareQuality: string; severity: string }>;
    cleanCodeAttribute?: string;
    cleanCodeAttributeCategory?: string;
  };

  const makeIssue = (
    id: number | string,
    overrides: Partial<TestIssue> = {},
  ): TestIssue => ({
    key: `issue-${id}`,
    rule: "ts:S1234",
    severity: "MAJOR",
    component: "project:src/a.ts",
    project: "project",
    message: `Issue ${id}`,
    status: "OPEN",
    type: "BUG",
    ...overrides,
  });

  const makeIssueBatch = (
    count: number,
    prefix: string,
    overrides: Partial<TestIssue> = {},
  ): TestIssue[] =>
    Array.from({ length: count }, (_, index) =>
      makeIssue(`${prefix}-${index + 1}`, overrides),
    );

  const makeComponent = (
    overrides: Partial<TestComponent> = {},
  ): TestComponent => ({
    key: "project:src/a.ts",
    name: "a.ts",
    path: "src/a.ts",
    qualifier: "FIL",
    ...overrides,
  });

  const makeRule = (overrides: Partial<TestRule> = {}): TestRule => ({
    key: "ts:S1234",
    name: "Rule 1234",
    status: "READY",
    ...overrides,
  });

  const makeCountResponse = (total?: number) => ({
    data: {
      paging: total === undefined ? {} : { total },
      issues: [],
      components: [],
      rules: [],
    },
  });

  const makeIssuesResponse = ({
    issues,
    total,
    components = [makeComponent()],
    rules = [makeRule()],
    includeTotal = true,
  }: {
    issues: TestIssue[];
    total?: number;
    components?: TestComponent[];
    rules?: TestRule[];
    includeTotal?: boolean;
  }) => ({
    data: {
      paging: includeTotal && total !== undefined ? { total } : {},
      issues,
      components,
      rules,
    },
  });

  const makeRuleDetailResponse = (rule: TestRule) => ({
    data: { rule },
  });

  type MockRequestConfig = {
    params?: Record<string, unknown>;
  };

  const getIssueSearchCalls = (): MockRequestConfig[] =>
    axiosMocks.get.mock.calls
      .filter(([url]) => url === "/api/issues/search")
      .map(([, requestConfig]) => (requestConfig ?? {}) as MockRequestConfig);

  // ── Hotspot fixtures (2026.4 shape: vulnerabilityProbability, no rules[]) ──

  type TestHotspot = {
    key: string;
    component: string;
    project: string;
    securityCategory?: string;
    vulnerabilityProbability: "HIGH" | "MEDIUM" | "LOW";
    ruleKey?: string;
    status: "TO_REVIEW" | "REVIEWED";
    resolution?: string;
    line?: number;
    textRange?: {
      startLine: number;
      endLine: number;
      startOffset: number;
      endOffset: number;
    };
    message: string;
    flows?: unknown[];
  };

  const makeHotspot = (
    id: number | string,
    overrides: Partial<TestHotspot> = {},
  ): TestHotspot => ({
    key: `hotspot-${id}`,
    component: "project:src/auth.ts",
    project: "project",
    securityCategory: "auth",
    vulnerabilityProbability: "MEDIUM",
    ruleKey: "typescript:S2068",
    status: "TO_REVIEW",
    message: `Hotspot ${id}`,
    line: 10,
    ...overrides,
  });

  const makeHotspotsResponse = ({
    hotspots,
    total,
    components = [
      {
        key: "project:src/auth.ts",
        name: "auth.ts",
        path: "src/auth.ts",
        qualifier: "FIL",
      },
    ],
    includeTotal = true,
  }: {
    hotspots: TestHotspot[];
    total?: number;
    components?: TestComponent[];
    includeTotal?: boolean;
  }) => ({
    data: {
      paging:
        includeTotal && total !== undefined
          ? { pageIndex: 1, pageSize: 500, total }
          : {},
      hotspots,
      components,
    },
  });

  const getHotspotSearchCalls = (): MockRequestConfig[] =>
    axiosMocks.get.mock.calls
      .filter(([url]) => url === "/api/hotspots/search")
      .map(([, requestConfig]) => (requestConfig ?? {}) as MockRequestConfig);

  /** /api/rules/show reports hotspot rules without a representative SECURITY impact. */
  const makeHotspotRuleDetailResponse = (key: string) =>
    makeRuleDetailResponse({
      key,
      name: `Rule ${key}`,
      status: "READY",
      type: "SECURITY_HOTSPOT",
      severity: "INFO",
      impacts: [],
    });

  beforeEach(() => {
    vi.clearAllMocks();
    axiosMocks.get.mockReset();
    axiosMocks.create.mockReset();
    axiosMocks.requestInterceptorFn = null;
    axiosMocks.responseInterceptorOnFulfilled = null;
    axiosMocks.responseInterceptorOnRejected = null;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("constructor", () => {
    it("creates axios client with correct config", () => {
      new SonarQubeClient(mockConfig);

      expect(axiosMocks.create).toHaveBeenCalledWith({
        baseURL: "https://sonar.example.com",
        auth: {
          username: "test-token",
          password: "",
        },
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        timeout: 30000,
      });
    });

    it("registers request and response interceptors", () => {
      new SonarQubeClient(mockConfig);
      expect(axiosMocks.requestInterceptorFn).toBeTypeOf("function");
      expect(axiosMocks.responseInterceptorOnFulfilled).toBeTypeOf("function");
      expect(axiosMocks.responseInterceptorOnRejected).toBeTypeOf("function");
    });
  });

  describe("fetchAllIssues", () => {
    it("fetches issues with pagination", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(3));

      // First page
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 3 },
          issues: [
            {
              key: "issue-1",
              rule: "ts:S1234",
              severity: "MAJOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 1",
              status: "OPEN",
              type: "BUG",
            },
            {
              key: "issue-2",
              rule: "ts:S1234",
              severity: "MINOR",
              component: "project:src/b.ts",
              project: "project",
              message: "Issue 2",
              status: "OPEN",
              type: "CODE_SMELL",
            },
          ],
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [{ key: "ts:S1234", name: "Rule 1234", status: "READY" }],
        },
      });

      // Second page
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 3 },
          issues: [
            {
              key: "issue-3",
              rule: "ts:S5678",
              severity: "CRITICAL",
              component: "project:src/c.ts",
              project: "project",
              message: "Issue 3",
              status: "OPEN",
              type: "VULNERABILITY",
            },
          ],
          components: [
            {
              key: "project:src/c.ts",
              name: "c.ts",
              path: "src/c.ts",
              qualifier: "FIL",
            },
          ],
          rules: [{ key: "ts:S5678", name: "Rule 5678", status: "READY" }],
        },
      });

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(3);
      expect(result.components).toHaveLength(2);
      expect(result.rules).toHaveLength(2);
      expect(axiosMocks.get).toHaveBeenCalledTimes(3);
    });

    it("fetches single page when total fits", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));

      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 1 },
          issues: [
            {
              key: "issue-1",
              rule: "ts:S1234",
              severity: "MAJOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 1",
              status: "OPEN",
              type: "BUG",
            },
          ],
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [{ key: "ts:S1234", name: "Rule 1234", status: "READY" }],
        },
      });

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(1);
      expect(axiosMocks.get).toHaveBeenCalledTimes(2);
    });

    it("preserves impacts and clean code fields on issues", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));

      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 1 },
          issues: [
            {
              ...makeIssue("impact-1", {
                impacts: [
                  { softwareQuality: "SECURITY", severity: "HIGH" },
                  { softwareQuality: "MAINTAINABILITY", severity: "LOW" },
                ],
                cleanCodeAttribute: "CLEAR",
                cleanCodeAttributeCategory: "CLEAR",
              }),
            },
          ],
          components: [makeComponent()],
          rules: [makeRule()],
        },
      });

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(1);
      expect(result.issues[0].impacts).toEqual([
        { softwareQuality: "SECURITY", severity: "HIGH" },
        { softwareQuality: "MAINTAINABILITY", severity: "LOW" },
      ]);
      expect(result.issues[0].cleanCodeAttribute).toBe("CLEAR");
      expect(result.issues[0].cleanCodeAttributeCategory).toBe("CLEAR");
    });

    it("handles empty response", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));

      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 0 },
          issues: [],
          components: [],
          rules: [],
        },
      });

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(0);
      expect(result.total).toBe(0);
      expect(axiosMocks.get).toHaveBeenCalledTimes(2);
    });

    it("deduplicates components and rules across pages", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(2));

      // First page
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 2 },
          issues: [
            {
              key: "issue-1",
              rule: "ts:S1234",
              severity: "MAJOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 1",
              status: "OPEN",
              type: "BUG",
            },
          ],
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [{ key: "ts:S1234", name: "Rule 1234", status: "READY" }],
        },
      });

      // Second page with same component and rule
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 2 },
          issues: [
            {
              key: "issue-2",
              rule: "ts:S1234",
              severity: "MINOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 2",
              status: "OPEN",
              type: "CODE_SMELL",
            },
          ],
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [{ key: "ts:S1234", name: "Rule 1234", status: "READY" }],
        },
      });

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(2);
      expect(result.components).toHaveLength(1); // Deduplicated
      expect(result.rules).toHaveLength(1); // Deduplicated
      expect(axiosMocks.get).toHaveBeenCalledTimes(3);
    });

    it("fetches missing rule details", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));

      // Issues response without rule details
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 1 },
          issues: [
            {
              key: "issue-1",
              rule: "ts:S9999",
              severity: "MAJOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 1",
              status: "OPEN",
              type: "BUG",
            },
          ],
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [], // Missing rule!
        },
      });

      // Rule details fetch
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          rule: {
            key: "ts:S9999",
            name: "Missing Rule",
            status: "READY",
            lang: "ts",
            severity: "MAJOR",
            type: "BUG",
            impacts: [
              { softwareQuality: "MAINTAINABILITY", severity: "MEDIUM" },
            ],
            cleanCodeAttribute: "TRUSTWORTHY",
            cleanCodeAttributeCategory: "RELIABLE",
            descriptionSections: {
              descriptionSections: [
                { key: "root_cause", content: "Because it is missing" },
              ],
            },
          },
        },
      });

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.rules).toHaveLength(1);
      expect(result.rules[0].key).toBe("ts:S9999");
      expect(result.rules[0].name).toBe("Missing Rule");
      expect(result.rules[0].descriptionSections).toEqual([
        { key: "root_cause", content: "Because it is missing" },
      ]);
      expect(result.rules[0].impacts).toEqual([
        { softwareQuality: "MAINTAINABILITY", severity: "MEDIUM" },
      ]);
      expect(result.rules[0].cleanCodeAttribute).toBe("TRUSTWORTHY");
      expect(result.rules[0].cleanCodeAttributeCategory).toBe("RELIABLE");
      expect(core.warning).not.toHaveBeenCalled();
      expect(axiosMocks.get).toHaveBeenCalledTimes(3);
    });

    it("warns with summary when some rule detail fetches fail", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(2));

      // Issues response with two missing rules
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 2 },
          issues: [
            {
              key: "issue-1",
              rule: "ts:S1111",
              severity: "MAJOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 1",
              status: "OPEN",
              type: "BUG",
            },
            {
              key: "issue-2",
              rule: "ts:S2222",
              severity: "MINOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 2",
              status: "OPEN",
              type: "CODE_SMELL",
            },
          ],
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [],
        },
      });

      // First rule fetch succeeds
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          rule: {
            key: "ts:S1111",
            name: "Rule 1111",
            status: "READY",
            lang: "ts",
            severity: "MAJOR",
            type: "BUG",
          },
        },
      });

      // Second rule fetch fails
      axiosMocks.get.mockRejectedValueOnce(new Error("Not found"));

      const client = new SonarQubeClient(mockConfig);
      await client.fetchAllIssues();

      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("Could not fetch details for 1/2 rules"),
      );
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining(
          "Affected rules will use basic metadata from the issues response",
        ),
      );
      expect(core.debug).toHaveBeenCalledWith(
        expect.stringContaining("Could not fetch rule ts:S2222"),
      );
      expect(axiosMocks.get).toHaveBeenCalledTimes(4);
    });

    it("warns with summary when all rule detail fetches fail", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));

      // Issues response with one missing rule
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 1 },
          issues: [
            {
              key: "issue-1",
              rule: "ts:S9999",
              severity: "MAJOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 1",
              status: "OPEN",
              type: "BUG",
            },
          ],
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [],
        },
      });

      // Rule fetch fails
      axiosMocks.get.mockRejectedValueOnce(new Error("SonarQube unavailable"));

      const client = new SonarQubeClient(mockConfig);
      await client.fetchAllIssues();

      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("Could not fetch details for 1/1 rules"),
      );
      expect(axiosMocks.get).toHaveBeenCalledTimes(3);
    });

    it("includes branch parameter when configured", async () => {
      const configWithBranch = { ...mockConfig, branch: "feature-branch" };

      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));

      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 0 },
          issues: [],
          components: [],
          rules: [],
        },
      });

      const client = new SonarQubeClient(configWithBranch);
      await client.fetchAllIssues();

      const issueSearchCalls = getIssueSearchCalls();
      expect(issueSearchCalls).toHaveLength(2);
      for (const requestConfig of issueSearchCalls) {
        expect(requestConfig).toMatchObject({
          params: expect.objectContaining({
            branch: "feature-branch",
          }),
        });
      }
    });

    it("includes resolved filter when configured", async () => {
      const configWithResolved = { ...mockConfig, includeResolved: true };

      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));

      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 0 },
          issues: [],
          components: [],
          rules: [],
        },
      });

      const client = new SonarQubeClient(configWithResolved);
      await client.fetchAllIssues();

      const issueSearchCalls = getIssueSearchCalls();
      expect(issueSearchCalls).toHaveLength(2);
      for (const requestConfig of issueSearchCalls) {
        expect(requestConfig).not.toMatchObject({
          params: expect.objectContaining({
            resolved: "false",
          }),
        });
      }
    });

    it("throws SonarQubeError on API error response", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          errors: [{ msg: "Project not found" }],
        },
      });

      const client = new SonarQubeClient(mockConfig);

      await expect(client.fetchAllIssues()).rejects.toThrow(SonarQubeError);
    });

    it("throws on HTTP error", async () => {
      const axiosError = {
        isAxiosError: true,
        response: {
          status: 401,
          data: { errors: [{ msg: "Unauthorized" }] },
        },
        message: "Request failed",
      };
      axiosMocks.get.mockRejectedValueOnce(axiosError);

      const client = new SonarQubeClient(mockConfig);

      await expect(client.fetchAllIssues()).rejects.toThrow(SonarQubeError);
    });

    it("throws on connection error", async () => {
      const axiosError = {
        isAxiosError: true,
        code: "ECONNREFUSED",
        message: "Connection refused",
      };
      axiosMocks.get.mockRejectedValueOnce(axiosError);

      const client = new SonarQubeClient(mockConfig);

      await expect(client.fetchAllIssues()).rejects.toThrow(SonarQubeError);
    });

    it("fetches all pages when paging.total is missing (last-page heuristic)", async () => {
      // Helper: build a page with N issues and no paging.total
      const makePage = (count: number, startIndex: number) => ({
        data: {
          // No paging.total — simulates an API that omits it
          paging: {},
          issues: Array.from({ length: count }, (_, i) => ({
            key: `issue-${startIndex + i}`,
            rule: "ts:S1234",
            severity: "MAJOR",
            component: "project:src/a.ts",
            project: "project",
            message: `Issue ${startIndex + i}`,
            status: "OPEN",
            type: "BUG",
          })),
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [{ key: "ts:S1234", name: "Rule 1234", status: "READY" }],
        },
      });

      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1037));
      // Page 1: full page (500 issues) — must continue
      axiosMocks.get.mockResolvedValueOnce(makePage(500, 0));
      // Page 2: full page (500 issues) — must continue
      axiosMocks.get.mockResolvedValueOnce(makePage(500, 500));
      // Page 3: partial page (37 issues) — signals last page
      axiosMocks.get.mockResolvedValueOnce(makePage(37, 1000));

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(axiosMocks.get).toHaveBeenCalledTimes(4);
      expect(result.issues).toHaveLength(1037);
      expect(core.warning).not.toHaveBeenCalled();
    });

    it("stops after one page when paging.total is missing and page is partial", async () => {
      // A single partial page — no paging.total — should stop immediately
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(42));
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: {},
          issues: Array.from({ length: 42 }, (_, i) => ({
            key: `issue-${i}`,
            rule: "ts:S1234",
            severity: "MAJOR",
            component: "project:src/a.ts",
            project: "project",
            message: `Issue ${i}`,
            status: "OPEN",
            type: "BUG",
          })),
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [{ key: "ts:S1234", name: "Rule 1234", status: "READY" }],
        },
      });

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(axiosMocks.get).toHaveBeenCalledTimes(2);
      expect(result.issues).toHaveLength(42);
      expect(core.warning).not.toHaveBeenCalled();
    });

    it("fetches exactly MAX_PAGE_SIZE issues in one page without spurious extra fetch", async () => {
      // paging.total present and equals page size — should stop after page 1
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(500));
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 500 },
          issues: Array.from({ length: 500 }, (_, i) => ({
            key: `issue-${i}`,
            rule: "ts:S1234",
            severity: "MAJOR",
            component: "project:src/a.ts",
            project: "project",
            message: `Issue ${i}`,
            status: "OPEN",
            type: "BUG",
          })),
          components: [
            {
              key: "project:src/a.ts",
              name: "a.ts",
              path: "src/a.ts",
              qualifier: "FIL",
            },
          ],
          rules: [{ key: "ts:S1234", name: "Rule 1234", status: "READY" }],
        },
      });

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(axiosMocks.get).toHaveBeenCalledTimes(2);
      expect(result.issues).toHaveLength(500);
      expect(core.warning).not.toHaveBeenCalled();
    });
  });

  describe("10k+ issue partitioning", () => {
    it("partitions by issue type when total exceeds 10000", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(15000));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(5000));
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          total: 5000,
          issues: makeIssueBatch(5000, "bug", {
            type: "BUG",
            rule: "ts:S-BUG",
          }),
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(3000));
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          total: 3000,
          issues: makeIssueBatch(3000, "vuln", {
            type: "VULNERABILITY",
            rule: "ts:S-VULN",
          }),
          components: [
            makeComponent({
              key: "project:src/b.ts",
              name: "b.ts",
              path: "src/b.ts",
            }),
          ],
          rules: [
            makeRule({
              key: "ts:S-VULN",
              name: "Vulnerability Rule",
              type: "VULNERABILITY",
            }),
          ],
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(7000));
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          total: 7000,
          issues: makeIssueBatch(7000, "smell", {
            type: "CODE_SMELL",
            rule: "ts:S-SMELL",
          }),
          components: [
            makeComponent({
              key: "project:src/c.ts",
              name: "c.ts",
              path: "src/c.ts",
            }),
          ],
          rules: [
            makeRule({
              key: "ts:S-SMELL",
              name: "Code Smell Rule",
              type: "CODE_SMELL",
            }),
          ],
        }),
      );
      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(15000);
      expect(result.rules).toHaveLength(3);
      expect(axiosMocks.get).toHaveBeenCalledTimes(7);
      expect(axiosMocks.get).toHaveBeenNthCalledWith(1, "/api/issues/search", {
        params: {
          componentKeys: "my-project",
          ps: 1,
          p: 1,
          resolved: "false",
        },
      });
      expect(axiosMocks.get).toHaveBeenNthCalledWith(2, "/api/issues/search", {
        params: {
          componentKeys: "my-project",
          ps: 1,
          p: 1,
          resolved: "false",
          types: "BUG",
        },
      });
      expect(axiosMocks.get).toHaveBeenNthCalledWith(3, "/api/issues/search", {
        params: {
          componentKeys: "my-project",
          ps: 500,
          p: 1,
          resolved: "false",
          types: "BUG",
        },
      });
      expect(axiosMocks.get).toHaveBeenNthCalledWith(4, "/api/issues/search", {
        params: {
          componentKeys: "my-project",
          ps: 1,
          p: 1,
          resolved: "false",
          types: "VULNERABILITY",
        },
      });
      expect(axiosMocks.get).toHaveBeenNthCalledWith(5, "/api/issues/search", {
        params: {
          componentKeys: "my-project",
          ps: 500,
          p: 1,
          resolved: "false",
          types: "VULNERABILITY",
        },
      });
      expect(axiosMocks.get).toHaveBeenNthCalledWith(6, "/api/issues/search", {
        params: {
          componentKeys: "my-project",
          ps: 1,
          p: 1,
          resolved: "false",
          types: "CODE_SMELL",
        },
      });
      expect(axiosMocks.get).toHaveBeenNthCalledWith(7, "/api/issues/search", {
        params: {
          componentKeys: "my-project",
          ps: 500,
          p: 1,
          resolved: "false",
          types: "CODE_SMELL",
        },
      });
    });

    it("deduplicates issues across type partitions", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(15000));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(2));
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          total: 2,
          issues: [
            makeIssue("shared", { type: "BUG", rule: "ts:S-BUG" }),
            makeIssue("bug-only", { type: "BUG", rule: "ts:S-BUG" }),
          ],
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(2));
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          total: 2,
          issues: [
            makeIssue("shared", {
              type: "VULNERABILITY",
              rule: "ts:S-VULN",
              message: "Duplicate issue from second partition",
            }),
            makeIssue("vuln-only", {
              type: "VULNERABILITY",
              rule: "ts:S-VULN",
            }),
          ],
          rules: [
            makeRule({
              key: "ts:S-VULN",
              name: "Vulnerability Rule",
              type: "VULNERABILITY",
            }),
          ],
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(3);
      expect(result.issues.map((issue) => issue.key)).toEqual([
        "issue-shared",
        "issue-bug-only",
        "issue-vuln-only",
      ]);
      expect(core.info).toHaveBeenCalledWith(
        expect.stringContaining(
          "Deduplicated 1 duplicate issues across partitions.",
        ),
      );
    });

    it("keeps partitioning by the legacy type list (types partition unchanged)", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(15000));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(0);

      // One unfiltered count, then one count per partition type, in order.
      const typeParams = axiosMocks.get.mock.calls.map(
        (call) =>
          (call[1] as { params?: { types?: string } } | undefined)?.params
            ?.types,
      );
      expect(typeParams).toEqual([
        undefined,
        "BUG",
        "VULNERABILITY",
        "CODE_SMELL",
      ]);
    });

    it("uses date bisection when a single type exceeds 10000", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(25000));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(12000));
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          issues: [
            makeIssue("oldest", {
              type: "BUG",
              rule: "ts:S-BUG",
              creationDate: "2024-01-01T00:00:00.000Z",
            }),
          ],
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
          includeTotal: false,
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          issues: [
            makeIssue("newest", {
              type: "BUG",
              rule: "ts:S-BUG",
              creationDate: "2024-01-31T00:00:00.000Z",
            }),
          ],
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
          includeTotal: false,
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(6000));
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          total: 6000,
          issues: makeIssueBatch(6000, "left", {
            type: "BUG",
            rule: "ts:S-BUG",
          }),
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(6000));
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          total: 6000,
          issues: makeIssueBatch(6000, "right", {
            type: "BUG",
            rule: "ts:S-BUG",
          }),
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(12000);
      expect(core.info).toHaveBeenCalledWith(
        expect.stringContaining(
          "Type BUG exceeds limit, splitting by date range",
        ),
      );
      const issueSearchCalls = getIssueSearchCalls();
      const datesUsed = issueSearchCalls
        .flatMap((rc) =>
          [rc.params?.createdBefore, rc.params?.createdAfter].filter(Boolean),
        )
        .filter((d) => typeof d === "string");
      expect(datesUsed.length).toBeGreaterThan(0);
      for (const d of datesUsed) {
        expect(d).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+0000$/);
      }
    });

    it("falls back to 10k limit at max bisection depth", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(20000));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(12000));

      for (let depth = 0; depth < 16; depth++) {
        axiosMocks.get.mockResolvedValueOnce(
          makeIssuesResponse({
            issues: [
              makeIssue(`oldest-${depth}`, {
                type: "BUG",
                rule: "ts:S-BUG",
                creationDate: "2024-01-01T00:00:00.000Z",
              }),
            ],
            rules: [
              makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" }),
            ],
            includeTotal: false,
          }),
        );
        axiosMocks.get.mockResolvedValueOnce(
          makeIssuesResponse({
            issues: [
              makeIssue(`newest-${depth}`, {
                type: "BUG",
                rule: "ts:S-BUG",
                creationDate: "2024-12-31T00:00:00.000Z",
              }),
            ],
            rules: [
              makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" }),
            ],
            includeTotal: false,
          }),
        );
        axiosMocks.get.mockResolvedValueOnce(makeCountResponse(12000));
      }

      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          total: 10000,
          issues: makeIssueBatch(10000, "fallback", {
            type: "BUG",
            rule: "ts:S-BUG",
          }),
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
        }),
      );

      for (let depth = 0; depth < 16; depth++) {
        axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));
      }

      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(10000);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("Date bisection reached maximum depth (16)"),
      );
    });

    it("handles same-timestamp cluster in date bisection", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(15000));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(12000));
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          issues: [
            makeIssue("same-oldest", {
              type: "BUG",
              rule: "ts:S-BUG",
              creationDate: "2024-01-01T00:00:00.000Z",
            }),
          ],
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
          includeTotal: false,
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          issues: [
            makeIssue("same-newest", {
              type: "BUG",
              rule: "ts:S-BUG",
              creationDate: "2024-01-01T00:00:00.000Z",
            }),
          ],
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
          includeTotal: false,
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(
        makeIssuesResponse({
          total: 10000,
          issues: makeIssueBatch(10000, "same-time", {
            type: "BUG",
            rule: "ts:S-BUG",
          }),
          rules: [makeRule({ key: "ts:S-BUG", name: "Bug Rule", type: "BUG" })],
        }),
      );
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(0));

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues).toHaveLength(10000);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining(
          "All issues in window share the same timestamp",
        ),
      );
    });
  });

  describe("fetchHotspots", () => {
    const pinnedHotspotConfig: ActionConfig = {
      ...mockConfig,
      pinToAnalysis: true,
      reportTaskPath: ".scannerwork/report-task.txt",
    };

    it("normalizes hotspots to SECURITY impacts and rule fallbacks (2026.4 shape)", async () => {
      axiosMocks.get.mockImplementation(
        async (
          url: string,
          config?: { params?: { key?: string } },
        ): Promise<unknown> => {
          if (url === "/api/hotspots/search") {
            return makeHotspotsResponse({
              total: 5,
              hotspots: [
                makeHotspot("high", {
                  vulnerabilityProbability: "HIGH",
                  ruleKey: "java:S2068",
                }),
                makeHotspot("medium", {
                  vulnerabilityProbability: "MEDIUM",
                  ruleKey: "java:S2255",
                }),
                makeHotspot("low", {
                  vulnerabilityProbability: "LOW",
                  ruleKey: "java:S3343",
                }),
                // No ruleKey: fall back to the security category, then the key.
                makeHotspot("cat", {
                  ruleKey: undefined,
                  securityCategory: "sql-injection",
                }),
                makeHotspot("noid", {
                  ruleKey: undefined,
                  securityCategory: undefined,
                }),
              ],
            });
          }
          return makeHotspotRuleDetailResponse(config?.params?.key ?? "unknown");
        },
      );

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchHotspots();

      expect(result.issues.map((i) => i.type)).toEqual(
        Array(5).fill("SECURITY_HOTSPOT"),
      );
      expect(
        result.issues.map((i) => i.impacts?.[0]?.severity),
      ).toEqual(["HIGH", "MEDIUM", "LOW", "MEDIUM", "MEDIUM"]);
      expect(
        result.issues.map((i) => i.impacts?.[0]?.softwareQuality),
      ).toEqual(Array(5).fill("SECURITY"));
      expect(result.issues.map((i) => i.rule)).toEqual([
        "java:S2068",
        "java:S2255",
        "java:S3343",
        "hotspot:sql-injection",
        "hotspot-noid",
      ]);
      // Hotspots carry no legacy severity — impacts are the only source.
      expect(result.issues[0]).not.toHaveProperty("severity");
      expect(result.issues[0]).toMatchObject({
        key: "hotspot-high",
        component: "project:src/auth.ts",
        project: "project",
        line: 10,
        message: "Hotspot high",
        status: "TO_REVIEW",
      });
      expect(result.components).toHaveLength(1);

      // /api/rules/show reports no SECURITY impact for hotspot rules; the
      // action overrides them from each hotspot's vulnerability probability.
      const ruleImpacts = Object.fromEntries(
        result.rules.map((r) => [r.key, r.impacts]),
      );
      expect(ruleImpacts["java:S2068"]).toEqual([
        { softwareQuality: "SECURITY", severity: "HIGH" },
      ]);
      expect(ruleImpacts["java:S2255"]).toEqual([
        { softwareQuality: "SECURITY", severity: "MEDIUM" },
      ]);
      expect(ruleImpacts["java:S3343"]).toEqual([
        { softwareQuality: "SECURITY", severity: "LOW" },
      ]);
      expect(ruleImpacts["hotspot:sql-injection"]).toEqual([
        { softwareQuality: "SECURITY", severity: "MEDIUM" },
      ]);
      expect(ruleImpacts["hotspot-noid"]).toEqual([
        { softwareQuality: "SECURITY", severity: "MEDIUM" },
      ]);

      const calls = getHotspotSearchCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].params).toMatchObject({
        project: "my-project",
        ps: 500,
        p: 1,
        status: "TO_REVIEW",
      });
      expect(calls[0].params).not.toHaveProperty("projectKey");
      expect(calls[0].params).not.toHaveProperty("componentKeys");
      expect(calls[0].params).not.toHaveProperty("branch");
    });

    it("paginates until paging.total and deduplicates hotspots by key", async () => {
      axiosMocks.get
        .mockResolvedValueOnce(
          makeHotspotsResponse({
            total: 3,
            hotspots: [makeHotspot("a"), makeHotspot("b")],
          }),
        )
        .mockResolvedValueOnce(
          makeHotspotsResponse({
            total: 3,
            hotspots: [
              makeHotspot("b", { message: "Duplicate across pages" }),
              makeHotspot("c"),
            ],
          }),
        )
        .mockResolvedValueOnce(makeHotspotRuleDetailResponse("typescript:S2068"));

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchHotspots();

      expect(getHotspotSearchCalls()).toHaveLength(2);
      expect(result.issues.map((i) => i.key)).toEqual([
        "hotspot-a",
        "hotspot-b",
        "hotspot-c",
      ]);
      expect(result.issues[1].message).toBe("Hotspot b"); // first wins
      expect(core.info).toHaveBeenCalledWith(
        expect.stringContaining("Deduplicated 1 duplicate"),
      );
    });

    it("sends status=TO_REVIEW and the branch when include-resolved is false", async () => {
      axiosMocks.get.mockResolvedValueOnce(
        makeHotspotsResponse({ total: 0, hotspots: [] }),
      );

      const client = new SonarQubeClient({
        ...mockConfig,
        branch: "feature-x",
      });
      await client.fetchHotspots();

      const calls = getHotspotSearchCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].params).toMatchObject({
        project: "my-project",
        status: "TO_REVIEW",
        branch: "feature-x",
      });
    });

    it("omits status when include-resolved is true", async () => {
      axiosMocks.get.mockResolvedValueOnce(
        makeHotspotsResponse({ total: 0, hotspots: [] }),
      );

      const client = new SonarQubeClient({
        ...mockConfig,
        includeResolved: true,
      });
      await client.fetchHotspots();

      const calls = getHotspotSearchCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].params).not.toHaveProperty("status");
    });

    it.each([false, true])(
      "warns and returns an empty list on 403 (pinToAnalysis=%s)",
      async (pinToAnalysis) => {
        axiosMocks.get.mockRejectedValueOnce({
          isAxiosError: true,
          response: { status: 403, data: { errors: [{ msg: "Forbidden" }] } },
          message: "Forbidden",
        });

        const client = new SonarQubeClient(
          pinToAnalysis ? pinnedHotspotConfig : mockConfig,
        );
        const result = await client.fetchHotspots();

        expect(result).toEqual({ issues: [], components: [], rules: [] });
        expect(core.warning).toHaveBeenCalledWith(
          expect.stringContaining("/api/hotspots/search"),
        );
        // 403 is permanent: no retry, and the fetch does not fail
        expect(axiosMocks.get).toHaveBeenCalledTimes(1);
      },
    );

    it("warns and stops on the last-page heuristic when paging.total is missing", async () => {
      const fullPage = Array.from({ length: 500 }, (_, i) =>
        makeHotspot(`full-${i}`),
      );
      axiosMocks.get
        .mockResolvedValueOnce(
          makeHotspotsResponse({
            hotspots: fullPage,
            includeTotal: false,
          }),
        )
        .mockResolvedValueOnce(
          makeHotspotsResponse({
            hotspots: [makeHotspot("tail")],
            includeTotal: false,
          }),
        )
        .mockResolvedValueOnce(makeHotspotRuleDetailResponse("typescript:S2068"));

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchHotspots();

      expect(getHotspotSearchCalls()).toHaveLength(2);
      expect(result.issues).toHaveLength(501);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("paging.total"),
      );
    });

    it("throws INCOMPLETE_FETCH when paging.total is missing in pin mode", async () => {
      axiosMocks.get.mockResolvedValueOnce(
        makeHotspotsResponse({
          hotspots: [makeHotspot("a")],
          includeTotal: false,
        }),
      );

      const client = new SonarQubeClient(pinnedHotspotConfig);
      const error = await client.fetchHotspots().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SonarQubeError);
      expect((error as SonarQubeError).code).toBe("INCOMPLETE_FETCH");
    });

    it("throws INCOMPLETE_FETCH when the collection does not reach paging.total in pin mode", async () => {
      axiosMocks.get
        .mockResolvedValueOnce(
          makeHotspotsResponse({
            total: 5,
            hotspots: [makeHotspot("a"), makeHotspot("b")],
          }),
        )
        .mockResolvedValueOnce(
          makeHotspotsResponse({ total: 5, hotspots: [] }),
        );

      const client = new SonarQubeClient(pinnedHotspotConfig);
      const error = await client.fetchHotspots().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SonarQubeError);
      expect((error as SonarQubeError).code).toBe("INCOMPLETE_FETCH");
      expect(getHotspotSearchCalls()).toHaveLength(2);
    });

    it("throws INCOMPLETE_FETCH when total exceeds the 10k API limit in pin mode", async () => {
      axiosMocks.get.mockResolvedValueOnce(
        makeHotspotsResponse({ total: 20000, hotspots: [makeHotspot("a")] }),
      );

      const client = new SonarQubeClient(pinnedHotspotConfig);
      const error = await client.fetchHotspots().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SonarQubeError);
      expect((error as SonarQubeError).code).toBe("INCOMPLETE_FETCH");
      expect(getHotspotSearchCalls()).toHaveLength(1);
    });

    it("warns and truncates at the 10k API limit in normal mode", async () => {
      let page = 0;
      axiosMocks.get.mockImplementation(
        async (url: string, config?: { params?: { key?: string } }) => {
          if (url === "/api/hotspots/search") {
            page++;
            return makeHotspotsResponse({
              total: 20000,
              hotspots: Array.from({ length: 500 }, (_, i) =>
                makeHotspot(`${page}-${i}`),
              ),
            });
          }
          return makeHotspotRuleDetailResponse(config?.params?.key ?? "unknown");
        },
      );

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchHotspots();

      expect(page).toBe(20); // stops at the 10k cap instead of paging to 20000
      expect(result.issues).toHaveLength(10000);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("exceeds the API limit"),
      );
    });

    it("does not fail the run when the project has no hotspots", async () => {
      axiosMocks.get.mockResolvedValueOnce(
        makeHotspotsResponse({ total: 0, hotspots: [], components: [] }),
      );

      const client = new SonarQubeClient(mockConfig);
      const result = await client.fetchHotspots();

      expect(result).toEqual({ issues: [], components: [], rules: [] });
      expect(axiosMocks.get).toHaveBeenCalledTimes(1);
    });
  });

  describe("waitForProcessing", () => {
    it("returns immediately when no analysis in progress", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: { current: null },
      });

      const client = new SonarQubeClient(mockConfig);
      const promise = client.waitForProcessing();

      await vi.runAllTimersAsync();
      await promise;

      expect(core.info).toHaveBeenCalledWith("✓ No analysis in progress");
    });

    it("waits until analysis succeeds", async () => {
      // First call: IN_PROGRESS
      axiosMocks.get.mockResolvedValueOnce({
        data: { current: { status: "IN_PROGRESS" } },
      });

      // Second call: SUCCESS
      axiosMocks.get.mockResolvedValueOnce({
        data: { current: { status: "SUCCESS" } },
      });

      const client = new SonarQubeClient(mockConfig);
      const promise = client.waitForProcessing();

      // Advance past first poll
      await vi.advanceTimersByTimeAsync(10000);
      await promise;

      expect(core.info).toHaveBeenCalledWith(
        "✓ Analysis completed successfully",
      );
    });

    it("warns and continues when analysis fails", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: { current: { status: "FAILED" } },
      });

      const client = new SonarQubeClient(mockConfig);
      const promise = client.waitForProcessing();

      await vi.runAllTimersAsync();
      await promise;

      expect(core.warning).toHaveBeenCalledWith(
        "Analysis failed. Proceeding with existing issues.",
      );
    });

    it("warns and continues when analysis canceled", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: { current: { status: "CANCELED" } },
      });

      const client = new SonarQubeClient(mockConfig);
      const promise = client.waitForProcessing();

      await vi.runAllTimersAsync();
      await promise;

      expect(core.warning).toHaveBeenCalledWith(
        "Analysis canceled. Proceeding with existing issues.",
      );
    });

    it("times out after maxWaitTime", async () => {
      // Always return PENDING
      axiosMocks.get.mockResolvedValue({
        data: { current: { status: "PENDING" } },
      });

      const shortTimeoutConfig = {
        ...mockConfig,
        maxWaitTime: 30,
        pollingInterval: 10,
      };
      const client = new SonarQubeClient(shortTimeoutConfig);
      const promise = client.waitForProcessing();

      // Advance time past timeout
      await vi.advanceTimersByTimeAsync(35000);
      await promise;

      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("Timeout after 30s"),
      );
    });

    it("handles 404 from CE endpoint gracefully", async () => {
      const error = new SonarQubeError("Not found", "PROJECT_NOT_FOUND", 404);
      axiosMocks.get.mockRejectedValueOnce(error);

      const client = new SonarQubeClient(mockConfig);
      const promise = client.waitForProcessing();

      await vi.runAllTimersAsync();
      await promise;

      expect(core.warning).toHaveBeenCalledWith(
        "CE endpoint unavailable (older SonarQube?). Skipping wait.",
      );
    });
  });

  describe("applyProcessingDelay", () => {
    it("waits for configured delay", async () => {
      const configWithDelay = { ...mockConfig, processingDelay: 5 };
      const client = new SonarQubeClient(configWithDelay);

      const promise = client.applyProcessingDelay();

      expect(core.info).toHaveBeenCalledWith(
        "Waiting 5s for analysis to complete...",
      );

      await vi.advanceTimersByTimeAsync(5000);
      await promise;
    });

    it("does nothing when delay is 0", async () => {
      const client = new SonarQubeClient(mockConfig);

      await client.applyProcessingDelay();

      expect(core.info).not.toHaveBeenCalledWith(
        expect.stringContaining("Waiting"),
      );
    });
  });

  describe("error handling", () => {
    it("handles timeout errors", async () => {
      const axiosError = {
        isAxiosError: true,
        code: "ETIMEDOUT",
        message: "Timeout",
      };
      // ETIMEDOUT is retryable — mock all 4 attempts (1 initial + 3 retries)
      axiosMocks.get.mockRejectedValueOnce(axiosError);
      axiosMocks.get.mockRejectedValueOnce(axiosError);
      axiosMocks.get.mockRejectedValueOnce(axiosError);
      axiosMocks.get.mockRejectedValueOnce(axiosError);

      const client = new SonarQubeClient(mockConfig);
      const promise = client.fetchAllIssues();
      const expectation = expect(promise).rejects.toThrow(SonarQubeError);

      // Advance through all retry delays: 1s + 2s + 4s = 7s
      await vi.advanceTimersByTimeAsync(10000);

      await expectation;
    });

    it("handles generic errors", async () => {
      axiosMocks.get.mockRejectedValueOnce(new Error("Something went wrong"));

      const client = new SonarQubeClient(mockConfig);

      await expect(client.fetchAllIssues()).rejects.toThrow(SonarQubeError);
    });

    it("handles malformed response", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: "not an object",
      });

      const client = new SonarQubeClient(mockConfig);

      await expect(client.fetchAllIssues()).rejects.toThrow(SonarQubeError);
    });

    it("handles response without issues array", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 0 },
          // missing issues field
        },
      });

      const client = new SonarQubeClient(mockConfig);

      await expect(client.fetchAllIssues()).rejects.toThrow(SonarQubeError);
    });
  });

  describe("retry behavior", () => {
    const successResponse = {
      data: {
        paging: { total: 1 },
        issues: [
          {
            key: "issue-1",
            rule: "ts:S1234",
            severity: "MAJOR",
            component: "project:src/a.ts",
            project: "project",
            line: 10,
            status: "OPEN",
            message: "Fix this",
            effort: "5min",
            debt: "5min",
            type: "CODE_SMELL",
            flows: [],
            textRange: {
              startLine: 10,
              endLine: 10,
              startOffset: 0,
              endOffset: 5,
            },
          },
        ],
        components: [
          { key: "project:src/a.ts", path: "src/a.ts", name: "a.ts" },
        ],
        rules: [
          {
            key: "ts:S1234",
            name: "Rule",
            status: "READY",
            lang: "ts",
            langName: "TypeScript",
          },
        ],
      },
    };

    it("succeeds after a transient 503 on the first attempt", async () => {
      const transientError = {
        isAxiosError: true,
        response: { status: 503, data: {} },
        message: "Service Unavailable",
      };
      axiosMocks.get.mockRejectedValueOnce(transientError);
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));
      axiosMocks.get.mockResolvedValueOnce(successResponse);

      const client = new SonarQubeClient(mockConfig);
      const promise = client.fetchAllIssues();

      // Advance past the first retry delay (up to 2s with jitter at max)
      await vi.advanceTimersByTimeAsync(2000);
      const result = await promise;

      expect(result.issues).toHaveLength(1);
      expect(axiosMocks.get).toHaveBeenCalledTimes(3);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("Retry 1/3"),
      );
    });

    it("succeeds after a transient 429 rate-limit on the first attempt", async () => {
      const rateLimitError = {
        isAxiosError: true,
        response: { status: 429, headers: {}, data: {} },
        message: "Too Many Requests",
      };
      axiosMocks.get.mockRejectedValueOnce(rateLimitError);
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));
      axiosMocks.get.mockResolvedValueOnce(successResponse);

      const client = new SonarQubeClient(mockConfig);
      const promise = client.fetchAllIssues();

      await vi.advanceTimersByTimeAsync(2000);
      const result = await promise;

      expect(result.issues).toHaveLength(1);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("HTTP 429"),
      );
    });

    it("respects Retry-After header on 429 response", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0.5);

      const rateLimitError = {
        isAxiosError: true,
        response: {
          status: 429,
          headers: { "retry-after": "5" }, // 5 seconds
          data: {},
        },
        message: "Too Many Requests",
      };
      axiosMocks.get.mockRejectedValueOnce(rateLimitError);
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));
      axiosMocks.get.mockResolvedValueOnce(successResponse);

      const client = new SonarQubeClient(mockConfig);
      const promise = client.fetchAllIssues();

      // 4999ms should NOT be enough (Retry-After = 5000ms)
      await vi.advanceTimersByTimeAsync(4999);
      expect(axiosMocks.get).toHaveBeenCalledTimes(1); // still waiting

      // 1 more ms tips it over
      await vi.advanceTimersByTimeAsync(1);
      const result = await promise;

      expect(result.issues).toHaveLength(1);
    });

    it("does not retry permanent 401 errors", async () => {
      const authError = {
        isAxiosError: true,
        response: { status: 401, data: { errors: [{ msg: "Unauthorized" }] } },
        message: "Unauthorized",
      };
      axiosMocks.get.mockRejectedValueOnce(authError);

      const client = new SonarQubeClient(mockConfig);
      await expect(client.fetchAllIssues()).rejects.toThrow(SonarQubeError);

      // Should have been called exactly once — no retry
      expect(axiosMocks.get).toHaveBeenCalledTimes(1);
      expect(core.warning).not.toHaveBeenCalledWith(
        expect.stringContaining("Retry"),
      );
    });

    it("does not retry permanent 404 errors", async () => {
      const notFoundError = {
        isAxiosError: true,
        response: { status: 404, data: {} },
        message: "Not Found",
      };
      axiosMocks.get.mockRejectedValueOnce(notFoundError);

      const client = new SonarQubeClient(mockConfig);
      await expect(client.fetchAllIssues()).rejects.toThrow(SonarQubeError);

      expect(axiosMocks.get).toHaveBeenCalledTimes(1);
    });

    it("throws after exhausting MAX_RETRIES on persistent 502", async () => {
      const badGateway = {
        isAxiosError: true,
        response: { status: 502, data: {} },
        message: "Bad Gateway",
      };
      // 1 initial + 3 retries = 4 total attempts
      axiosMocks.get.mockRejectedValueOnce(badGateway);
      axiosMocks.get.mockRejectedValueOnce(badGateway);
      axiosMocks.get.mockRejectedValueOnce(badGateway);
      axiosMocks.get.mockRejectedValueOnce(badGateway);

      const client = new SonarQubeClient(mockConfig);
      const promise = client.fetchAllIssues();
      const expectation = expect(promise).rejects.toThrow();

      // Advance through all retry delays: 1s + 2s + 4s = 7s (plus jitter overhead)
      await vi.advanceTimersByTimeAsync(10000);

      await expectation;
      expect(axiosMocks.get).toHaveBeenCalledTimes(4); // 1 + 3 retries
      expect(core.warning).toHaveBeenCalledTimes(3); // one warning per retry
    });

    it("retries on ECONNRESET network error", async () => {
      const networkError = {
        isAxiosError: true,
        code: "ECONNRESET",
        message: "socket hang up",
      };
      axiosMocks.get.mockRejectedValueOnce(networkError);
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));
      axiosMocks.get.mockResolvedValueOnce(successResponse);

      const client = new SonarQubeClient(mockConfig);
      const promise = client.fetchAllIssues();

      await vi.advanceTimersByTimeAsync(2000);
      const result = await promise;

      expect(result.issues).toHaveLength(1);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("ECONNRESET"),
      );
    });
  });

  describe("getMetrics", () => {
    const singleIssueResponse = {
      data: {
        paging: { total: 1 },
        issues: [
          {
            key: "issue-1",
            rule: "ts:S1234",
            severity: "MAJOR",
            component: "project:src/a.ts",
            project: "project",
            message: "Issue 1",
            status: "OPEN",
            type: "BUG",
          },
        ],
        components: [
          { key: "project:src/a.ts", name: "a.ts", qualifier: "FIL" },
        ],
        rules: [{ key: "ts:S1234", name: "Rule 1234", status: "READY" }],
      },
    };

    it("returns zero counts before any requests", () => {
      const client = new SonarQubeClient(mockConfig);
      const metrics = client.getMetrics();

      expect(metrics.apiRequestCount).toBe(0);
      expect(metrics.apiErrorCount).toBe(0);
      expect(metrics.apiRetryCount).toBe(0);
      expect(metrics.pagesFetched).toBe(0);
      expect(metrics.ruleFetchSuccessRate).toBe(100);
    });

    it("counts a successful single-page fetch as 1 request and 1 page", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));
      axiosMocks.get.mockResolvedValueOnce(singleIssueResponse);

      const client = new SonarQubeClient(mockConfig);
      await client.fetchAllIssues();
      const metrics = client.getMetrics();

      expect(metrics.apiRequestCount).toBe(2);
      expect(metrics.apiErrorCount).toBe(0);
      expect(metrics.apiRetryCount).toBe(0);
      expect(metrics.pagesFetched).toBe(1);
    });

    it("counts pages fetched for multi-page response", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(2));
      // Page 1
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 2 },
          issues: [
            {
              key: "issue-1",
              rule: "ts:S1234",
              severity: "MAJOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 1",
              status: "OPEN",
              type: "BUG",
            },
          ],
          components: [
            { key: "project:src/a.ts", name: "a.ts", qualifier: "FIL" },
          ],
          rules: [{ key: "ts:S1234", name: "Rule 1234", status: "READY" }],
        },
      });
      // Page 2
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 2 },
          issues: [
            {
              key: "issue-2",
              rule: "ts:S1234",
              severity: "MINOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 2",
              status: "OPEN",
              type: "CODE_SMELL",
            },
          ],
          components: [
            { key: "project:src/a.ts", name: "a.ts", qualifier: "FIL" },
          ],
          rules: [],
        },
      });

      const client = new SonarQubeClient(mockConfig);
      await client.fetchAllIssues();
      const metrics = client.getMetrics();

      expect(metrics.pagesFetched).toBe(2);
      expect(metrics.apiRequestCount).toBe(3);
    });

    it("counts retry attempts and HTTP errors", async () => {
      const serverError = {
        isAxiosError: true,
        response: { status: 503, data: {} },
        message: "Service Unavailable",
      };
      axiosMocks.get.mockRejectedValueOnce(serverError);
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));
      axiosMocks.get.mockResolvedValueOnce(singleIssueResponse);

      const client = new SonarQubeClient(mockConfig);
      const promise = client.fetchAllIssues();
      await vi.advanceTimersByTimeAsync(2000);
      await promise;

      const metrics = client.getMetrics();
      // 3 total requests (1 failed count + 1 successful count + 1 page fetch)
      expect(metrics.apiRequestCount).toBe(3);
      // 1 HTTP error before retry
      expect(metrics.apiErrorCount).toBe(1);
      // 1 retry attempt
      expect(metrics.apiRetryCount).toBe(1);
    });

    it("reports 100% rule fetch success rate when all rules succeed", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));
      // Response with a missing rule
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 1 },
          issues: [
            {
              key: "issue-1",
              rule: "ts:S9999",
              severity: "MAJOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 1",
              status: "OPEN",
              type: "BUG",
            },
          ],
          components: [
            { key: "project:src/a.ts", name: "a.ts", qualifier: "FIL" },
          ],
          rules: [],
        },
      });
      // Rule detail fetch succeeds
      axiosMocks.get.mockResolvedValueOnce(
        makeRuleDetailResponse({
          key: "ts:S9999",
          name: "Missing Rule",
          status: "READY",
          severity: "MAJOR",
          type: "BUG",
        }),
      );

      const client = new SonarQubeClient(mockConfig);
      await client.fetchAllIssues();
      const metrics = client.getMetrics();

      expect(metrics.ruleFetchSuccessRate).toBe(100);
    });

    it("reports partial rule fetch success rate when some rule fetches fail", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(1));
      // Two missing rules
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          paging: { total: 1 },
          issues: [
            {
              key: "issue-1",
              rule: "ts:S1111",
              severity: "MAJOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 1",
              status: "OPEN",
              type: "BUG",
            },
            {
              key: "issue-2",
              rule: "ts:S2222",
              severity: "MINOR",
              component: "project:src/a.ts",
              project: "project",
              message: "Issue 2",
              status: "OPEN",
              type: "CODE_SMELL",
            },
          ],
          components: [
            { key: "project:src/a.ts", name: "a.ts", qualifier: "FIL" },
          ],
          rules: [],
        },
      });
      // First rule succeeds, second fails
      axiosMocks.get.mockResolvedValueOnce({
        data: {
          rule: {
            key: "ts:S1111",
            name: "Rule 1111",
            status: "READY",
          },
        },
      });
      axiosMocks.get.mockRejectedValueOnce(new Error("Network error"));

      const client = new SonarQubeClient(mockConfig);
      await client.fetchAllIssues();
      const metrics = client.getMetrics();

      expect(metrics.ruleFetchSuccessRate).toBe(50);
    });
  });

  describe("pinned analysis", () => {
    const pinnedConfig = { ...mockConfig, pinToAnalysis: true };

    const routeGet = (
      handler: (url: string, params: Record<string, unknown>) => unknown,
    ) =>
      axiosMocks.get.mockImplementation(
        async (url: string, config?: MockRequestConfig) =>
          handler(url, config?.params ?? {}),
      );

    it("waitForCeTask returns the analysisId of a successful task", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: { task: { status: "SUCCESS", analysisId: "analysis-1" } },
      });

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.waitForCeTask("task-1")).resolves.toBe("analysis-1");
    });

    it("waitForCeTask rejects a failed task", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: { task: { status: "FAILED" } },
      });

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.waitForCeTask("task-1")).rejects.toMatchObject({
        code: "TASK_FAILED",
      });
    });

    it("waitForCeTask maps 404 to TASK_NOT_FOUND", async () => {
      axiosMocks.get.mockRejectedValueOnce(
        new SonarQubeError("Not found", "PROJECT_NOT_FOUND", 404),
      );

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.waitForCeTask("task-1")).rejects.toMatchObject({
        code: "TASK_NOT_FOUND",
      });
    });

    it("waitForCeTask times out when the task never completes", async () => {
      axiosMocks.get.mockResolvedValue({
        data: { task: { status: "PENDING" } },
      });

      const client = new SonarQubeClient({
        ...pinnedConfig,
        maxWaitTime: 30,
        pollingInterval: 10,
      });
      const assertion = expect(
        client.waitForCeTask("task-1"),
      ).rejects.toMatchObject({
        code: "TASK_TIMEOUT",
      });

      await vi.advanceTimersByTimeAsync(35000);
      await assertion;
    });

    it("fetchLatestAnalysis returns the newest analysis and its revision", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: { analyses: [{ key: "analysis-1", revision: "abc123" }] },
      });

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.fetchLatestAnalysis()).resolves.toEqual({
        key: "analysis-1",
        revision: "abc123",
      });
      expect(axiosMocks.get).toHaveBeenCalledWith(
        "/api/project_analyses/search",
        { params: { project: "my-project", ps: 1 } },
      );
    });

    it("fetchLatestAnalysis returns undefined when the project has no analysis", async () => {
      axiosMocks.get.mockResolvedValueOnce({ data: { analyses: [] } });

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.fetchLatestAnalysis()).resolves.toBeUndefined();
    });

    it("rejects a pinned fetch when paging.total is missing", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(undefined));

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.fetchAllIssues()).rejects.toMatchObject({
        code: "INCOMPLETE_FETCH",
      });
    });

    it("rejects a pinned fetch that hits the page cap before completion", async () => {
      axiosMocks.get.mockResolvedValueOnce(makeCountResponse(10000));
      axiosMocks.get.mockImplementation(async () =>
        makeIssuesResponse({ issues: [makeIssue(1)], total: 1 }),
      );

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.fetchAllIssues()).rejects.toMatchObject({
        code: "INCOMPLETE_FETCH",
        message: expect.stringContaining("maximum page limit"),
      });
    });

    it("rejects a pinned fetch when date bounds cannot be determined", async () => {
      routeGet((url, params) => {
        if (url === "/api/rules/show") return { data: { rule: makeRule() } };
        if (params.s === "CREATION_DATE") {
          return {
            data: {
              paging: { total: 0 },
              issues: [],
              components: [],
              rules: [],
            },
          };
        }
        const total =
          params.types === undefined || params.types === "BUG" ? 10001 : 0;
        return {
          data: { paging: { total }, issues: [], components: [], rules: [] },
        };
      });

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.fetchAllIssues()).rejects.toMatchObject({
        code: "INCOMPLETE_FETCH",
      });
    });

    it("rejects a pinned fetch when a window shares one timestamp", async () => {
      routeGet((url, params) => {
        if (params.s === "CREATION_DATE") {
          return {
            data: {
              paging: { total: 1 },
              issues: [{ creationDate: "2024-01-01T00:00:00+0000" }],
              components: [],
              rules: [],
            },
          };
        }
        const total =
          params.types === undefined || params.types === "BUG" ? 10001 : 0;
        return {
          data: { paging: { total }, issues: [], components: [], rules: [] },
        };
      });

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.fetchAllIssues()).rejects.toMatchObject({
        code: "INCOMPLETE_FETCH",
      });
    });

    it("accepts an inclusive date-split duplicate when both windows are complete", async () => {
      const duplicate = makeIssue("dup", { rule: "ts:S1234" });
      const oldest = "2024-01-01T00:00:00+0000";
      const newest = "2024-01-02T00:00:00+0000";

      routeGet((url, params) => {
        if (url === "/api/rules/show") {
          return { data: { rule: makeRule() } };
        }
        if (params.s === "CREATION_DATE") {
          return {
            data: {
              paging: { total: 1 },
              issues: [
                {
                  creationDate: params.asc === "true" ? oldest : newest,
                },
              ],
              components: [],
              rules: [],
            },
          };
        }
        if (
          params.createdBefore !== undefined ||
          params.createdAfter !== undefined
        ) {
          return {
            data: {
              paging: { total: 1 },
              issues: [duplicate],
              components: [makeComponent()],
              rules: [],
            },
          };
        }
        const total =
          params.types === undefined || params.types === "BUG" ? 10001 : 0;
        return {
          data: { paging: { total }, issues: [], components: [], rules: [] },
        };
      });

      const client = new SonarQubeClient(pinnedConfig);
      const result = await client.fetchAllIssues();

      expect(result.issues.map((issue) => issue.key)).toEqual(["issue-dup"]);
    });

    it("waitForCeTask rejects a canceled task", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: { task: { status: "CANCELED" } },
      });

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.waitForCeTask("task-1")).rejects.toMatchObject({
        code: "TASK_FAILED",
      });
    });

    it("waitForCeTask rejects a successful task without analysisId", async () => {
      axiosMocks.get.mockResolvedValueOnce({
        data: { task: { status: "SUCCESS" } },
      });

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.waitForCeTask("task-1")).rejects.toMatchObject({
        code: "TASK_FAILED",
      });
    });

    it("fetchLatestAnalysis rejects a malformed response", async () => {
      axiosMocks.get.mockResolvedValueOnce({ data: {} });

      const client = new SonarQubeClient(pinnedConfig);
      await expect(client.fetchLatestAnalysis()).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
      });
    });
  });
});
