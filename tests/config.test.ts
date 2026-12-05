import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  parseConfig,
  maskSecrets,
  ConfigError,
  IMPACT_SEVERITY_ORDER,
  maxImpactSeverity,
  softwareQualities,
} from "../src/config";

// Mock @actions/core
vi.mock("@actions/core", () => ({
  getInput: vi.fn(),
  setSecret: vi.fn(),
  warning: vi.fn(),
}));

// Mock @actions/github
vi.mock("@actions/github", () => ({
  context: {
    repo: { repo: "test-repo", owner: "test-owner" },
    payload: {
      repository: { name: "test-repo" },
      pull_request: { number: 123 },
    },
  },
}));

import * as core from "@actions/core";

describe("config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("parseConfig", () => {
    it("parses all required inputs correctly", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "output-file": "results.sarif",
          branch: "main",
          "wait-for-processing": "true",
          "max-wait-time": "600",
          "polling-interval": "15",
          "min-severity": "MEDIUM",
          "include-resolved": "true",
          "pr-comment": "true",
          "fail-on-severity": "HIGH",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.sonarHostUrl).toBe("https://sonar.example.com");
      expect(config.sonarToken).toBe("secret-token");
      expect(config.projectKey).toBe("my-project");
      expect(config.projectKeySource).toBe("input");
      expect(config.outputFile).toBe("results.sarif");
      expect(config.branch).toBe("main");
      expect(config.pullRequestNumber).toBe(123);
      expect(config.waitForProcessing).toBe(true);
      expect(config.maxWaitTime).toBe(600);
      expect(config.pollingInterval).toBe(15);
      expect(config.minSeverity).toBe("MEDIUM");
      expect(config.includeResolved).toBe(true);
      expect(config.prComment).toBe(true);
      expect(config.failOnSeverity).toBe("HIGH");
      expect(core.warning).not.toHaveBeenCalled();
    });

    it("uses defaults for optional inputs", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.outputFile).toBe("sonarqube.sarif");
      expect(config.branch).toBeUndefined();
      expect(config.pullRequestNumber).toBe(123); // Auto-detected from context
      expect(config.waitForProcessing).toBe(true);
      expect(config.maxWaitTime).toBe(300);
      expect(config.pollingInterval).toBe(10);
      expect(config.minSeverity).toBe("INFO");
      expect(config.includeResolved).toBe(false);
      expect(config.includeHotspots).toBe(false);
      expect(config.prComment).toBe(true); // Defaults to true when in PR context
      expect(config.failOnSeverity).toBeUndefined(); // No default
    });

    it("falls back to repository name when project-key is empty", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.projectKey).toBe("test-repo");
      expect(config.projectKeySource).toBe("repository");
    });

    it("removes trailing slash from sonar-host-url", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com/",
          "sonar-token": "secret-token",
          "project-key": "my-project",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.sonarHostUrl).toBe("https://sonar.example.com");
    });

    it("throws ConfigError for invalid sonar-host-url", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "not-a-url",
          "sonar-token": "secret-token",
          "project-key": "my-project",
        };
        return inputs[name] || "";
      });

      expect(() => parseConfig()).toThrow(ConfigError);
      expect(() => parseConfig()).toThrow("sonar-host-url must be a valid URL");
    });

    it("throws ConfigError for empty sonar-token", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "   ",
          "project-key": "my-project",
        };
        return inputs[name] || "";
      });

      expect(() => parseConfig()).toThrow(ConfigError);
      expect(() => parseConfig()).toThrow("sonar-token cannot be empty");
    });

    it("throws ConfigError for invalid max-wait-time", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "max-wait-time": "-5",
        };
        return inputs[name] || "";
      });

      expect(() => parseConfig()).toThrow(ConfigError);
      expect(() => parseConfig()).toThrow("must be a positive integer");
    });

    it("parses processing-delay with valid values", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "processing-delay": "60",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.processingDelay).toBe(60);
    });

    it("defaults processing-delay to 0", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.processingDelay).toBe(0);
    });

    it("accepts processing-delay at maximum value of 600", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "processing-delay": "600",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.processingDelay).toBe(600);
    });

    it("throws ConfigError for processing-delay exceeding 600", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "processing-delay": "601",
        };
        return inputs[name] || "";
      });

      expect(() => parseConfig()).toThrow(ConfigError);
      expect(() => parseConfig()).toThrow("must not exceed 600");
    });

    it("throws ConfigError for negative processing-delay", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "processing-delay": "-10",
        };
        return inputs[name] || "";
      });

      expect(() => parseConfig()).toThrow(ConfigError);
      expect(() => parseConfig()).toThrow("must be a non-negative integer");
    });

    it("normalizes severity to uppercase", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "min-severity": "high",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.minSeverity).toBe("HIGH");
      expect(core.warning).not.toHaveBeenCalled();
    });

    it.each<[string, string]>([
      ["CRITICAL", "HIGH"],
      ["MAJOR", "MEDIUM"],
      ["MINOR", "LOW"],
      ["critical", "HIGH"],
    ])("maps legacy alias %s to %s with exactly one warning", (input, level) => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "min-severity": input,
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.minSeverity).toBe(level);
      expect(core.warning).toHaveBeenCalledTimes(1);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("legacy severity name"),
      );
    });

    it("maps a legacy fail-on-severity alias with one warning", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "fail-on-severity": "MAJOR",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.failOnSeverity).toBe("MEDIUM");
      expect(core.warning).toHaveBeenCalledTimes(1);
    });

    it("falls back to INFO for invalid severity", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "min-severity": "INVALID",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.minSeverity).toBe("INFO");
      expect(core.warning).not.toHaveBeenCalled();
    });

    it("rejects unknown fail-on-severity values without warning", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "fail-on-severity": "INVALID",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.failOnSeverity).toBeUndefined();
      expect(core.warning).not.toHaveBeenCalled();
    });

    it("parses skip-preflight as true when set", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "skip-preflight": "true",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.skipPreflight).toBe(true);
    });

    it("defaults skip-preflight to false when not set", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.skipPreflight).toBe(false);
    });

    it("parses include-hotspots as true when set", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "include-hotspots": "true",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.includeHotspots).toBe(true);
    });

    it("defaults pin-to-analysis to false with no report-task-path", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.pinToAnalysis).toBe(false);
      expect(config.reportTaskPath).toBeUndefined();
    });

    it("enables pin-to-analysis and reads report-task-path", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "pin-to-analysis": "true",
          "report-task-path": ".scannerwork/report-task.txt",
        };
        return inputs[name] || "";
      });

      const config = parseConfig();

      expect(config.pinToAnalysis).toBe(true);
      expect(config.reportTaskPath).toBe(".scannerwork/report-task.txt");
    });

    it("throws ConfigError when pin-to-analysis is enabled without report-task-path", () => {
      vi.mocked(core.getInput).mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          "sonar-host-url": "https://sonar.example.com",
          "sonar-token": "secret-token",
          "project-key": "my-project",
          "pin-to-analysis": "true",
        };
        return inputs[name] || "";
      });

      expect(() => parseConfig()).toThrow(ConfigError);
      expect(() => parseConfig()).toThrow(/report-task-path is required/);
    });
  });

  describe("maskSecrets", () => {
    it("masks the token", () => {
      const config = {
        sonarHostUrl: "https://sonar.example.com",
        sonarToken: "secret-token",
        projectKey: "my-project",
        projectKeySource: "input" as const,
        repositoryProjectKey: "test-repo",
        outputFile: "sonarqube.sarif",
        waitForProcessing: true,
        maxWaitTime: 300,
        pollingInterval: 10,
        processingDelay: 0,
        minSeverity: "INFO" as const,
        includeResolved: false,
        includeHotspots: false,
        prComment: false,
        skipPreflight: false,
      };

      maskSecrets(config);

      expect(core.setSecret).toHaveBeenCalledWith("secret-token");
    });

    it("masks URL if it contains credentials", () => {
      const config = {
        sonarHostUrl: "https://user@sonar.example.com",
        sonarToken: "secret-token",
        projectKey: "my-project",
        projectKeySource: "input" as const,
        repositoryProjectKey: "test-repo",
        outputFile: "sonarqube.sarif",
        waitForProcessing: true,
        maxWaitTime: 300,
        pollingInterval: 10,
        processingDelay: 0,
        minSeverity: "INFO" as const,
        includeResolved: false,
        includeHotspots: false,
        prComment: false,
        skipPreflight: false,
      };

      maskSecrets(config);

      expect(core.setSecret).toHaveBeenCalledWith(
        "https://user@sonar.example.com",
      );
    });
  });

  describe("IMPACT_SEVERITY_ORDER", () => {
    it("has correct ordering and values", () => {
      expect(IMPACT_SEVERITY_ORDER).toEqual({
        INFO: 0,
        LOW: 1,
        MEDIUM: 2,
        HIGH: 3,
        BLOCKER: 4,
      });
      expect(IMPACT_SEVERITY_ORDER.INFO).toBeLessThan(
        IMPACT_SEVERITY_ORDER.LOW,
      );
      expect(IMPACT_SEVERITY_ORDER.LOW).toBeLessThan(
        IMPACT_SEVERITY_ORDER.MEDIUM,
      );
      expect(IMPACT_SEVERITY_ORDER.MEDIUM).toBeLessThan(
        IMPACT_SEVERITY_ORDER.HIGH,
      );
      expect(IMPACT_SEVERITY_ORDER.HIGH).toBeLessThan(
        IMPACT_SEVERITY_ORDER.BLOCKER,
      );
    });
  });

  describe("maxImpactSeverity", () => {
    it("returns the highest impact severity", () => {
      expect(
        maxImpactSeverity([
          { softwareQuality: "SECURITY", severity: "LOW" },
          { softwareQuality: "MAINTAINABILITY", severity: "BLOCKER" },
        ]),
      ).toBe("BLOCKER");
    });

    it("prefers impacts over the legacy severity", () => {
      expect(
        maxImpactSeverity(
          [{ softwareQuality: "RELIABILITY", severity: "LOW" }],
          "CRITICAL",
        ),
      ).toBe("LOW");
    });

    it("falls back to the legacy severity when impacts are empty", () => {
      expect(maxImpactSeverity([], "CRITICAL")).toBe("HIGH");
      expect(maxImpactSeverity(undefined, "MAJOR")).toBe("MEDIUM");
    });

    it("defaults to INFO without impacts or legacy severity", () => {
      expect(maxImpactSeverity(undefined)).toBe("INFO");
      expect(maxImpactSeverity([], "NOT-A-SEVERITY")).toBe("INFO");
    });
  });

  describe("softwareQualities", () => {
    it("returns every impacted quality, with multiplicity", () => {
      expect(
        softwareQualities([
          { softwareQuality: "RELIABILITY", severity: "MEDIUM" },
          { softwareQuality: "SECURITY", severity: "LOW" },
          { softwareQuality: "SECURITY", severity: "HIGH" },
        ]),
      ).toEqual(["RELIABILITY", "SECURITY", "SECURITY"]);
    });

    it("maps legacy types when there are no impacts", () => {
      expect(softwareQualities(undefined, "BUG")).toEqual(["RELIABILITY"]);
      expect(softwareQualities([], "VULNERABILITY")).toEqual(["SECURITY"]);
      expect(softwareQualities(undefined, "CODE_SMELL")).toEqual([
        "MAINTAINABILITY",
      ]);
      expect(softwareQualities(undefined, "SECURITY_HOTSPOT")).toEqual([
        "SECURITY",
      ]);
      expect(softwareQualities(undefined, "UNKNOWN")).toEqual([]);
      expect(softwareQualities(undefined)).toEqual([]);
    });
  });

  describe("ConfigError", () => {
    it("includes field name", () => {
      const error = new ConfigError("Invalid value", "test-field");

      expect(error.message).toBe("Invalid value");
      expect(error.field).toBe("test-field");
      expect(error.name).toBe("ConfigError");
    });
  });
});
