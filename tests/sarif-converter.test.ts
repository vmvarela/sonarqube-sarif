import { describe, it, expect } from "vitest";
import { SarifConverter } from "../src/sarif-converter";
import {
  SonarQubeSearchResponse,
  SonarQubeIssue,
  ImpactSeverity,
} from "../src/sonarqube-types";

const SONAR_URL = "https://sonarqube.example.com";

type Severity = SonarQubeIssue["severity"];
type IssueType = SonarQubeIssue["type"];

function createMockResponse(
  overrides: Partial<SonarQubeSearchResponse> = {},
): SonarQubeSearchResponse {
  return {
    total: 0,
    p: 1,
    ps: 100,
    paging: { pageIndex: 1, pageSize: 100, total: 0 },
    issues: [],
    components: [],
    rules: [],
    ...overrides,
  };
}

describe("SarifConverter", () => {
  describe("convert", () => {
    it("returns valid SARIF structure with empty issues", () => {
      const converter = new SarifConverter(SONAR_URL);
      const result = converter.convert(createMockResponse());

      expect(result.version).toBe("2.1.0");
      expect(result.$schema).toContain("sarif-schema-2.1.0");
      expect(result.runs).toHaveLength(1);
      expect(result.runs[0].tool.driver.name).toBe("SonarQube");
      expect(result.runs[0].tool.driver.informationUri).toBe(SONAR_URL);
      expect(result.runs[0].results).toHaveLength(0);
    });

    it("converts issues with full text range", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [
          {
            key: "issue-1",
            rule: "js:S1234",
            severity: "CRITICAL",
            component: "project:src/main.js",
            project: "project",
            message: "Fix this issue",
            status: "OPEN",
            type: "VULNERABILITY",
            textRange: {
              startLine: 10,
              endLine: 10,
              startOffset: 5,
              endOffset: 20,
            },
          },
        ],
        components: [
          {
            key: "project:src/main.js",
            path: "src/main.js",
            name: "main.js",
            qualifier: "FIL",
          },
        ],
        rules: [
          {
            key: "js:S1234",
            name: "Security rule",
            status: "READY",
            type: "VULNERABILITY",
            severity: "CRITICAL",
          },
        ],
      });

      const result = converter.convert(data);

      expect(result.runs[0].results).toHaveLength(1);
      const issue = result.runs[0].results[0];
      expect(issue.ruleId).toBe("js:S1234");
      expect(issue.level).toBe("error");
      expect(issue.message.text).toBe("Fix this issue");
      expect(issue.locations?.[0].physicalLocation?.artifactLocation?.uri).toBe(
        "src/main.js",
      );
      expect(issue.locations?.[0].physicalLocation?.region?.startLine).toBe(10);
      expect(issue.locations?.[0].physicalLocation?.region?.startColumn).toBe(
        6,
      ); // offset + 1
    });

    it("converts issues with line-only location", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [
          {
            key: "issue-2",
            rule: "js:S5678",
            severity: "MAJOR",
            component: "project:src/utils.js",
            project: "project",
            message: "Refactor this",
            status: "OPEN",
            type: "CODE_SMELL",
            line: 42,
          },
        ],
        components: [
          {
            key: "project:src/utils.js",
            path: "src/utils.js",
            name: "utils.js",
            qualifier: "FIL",
          },
        ],
        rules: [
          {
            key: "js:S5678",
            name: "Code smell rule",
            status: "READY",
            type: "CODE_SMELL",
            severity: "MAJOR",
          },
        ],
      });

      const result = converter.convert(data);

      const issue = result.runs[0].results[0];
      expect(issue.level).toBe("warning");
      expect(issue.locations?.[0].physicalLocation?.region?.startLine).toBe(42);
      expect(
        issue.locations?.[0].physicalLocation?.region?.startColumn,
      ).toBeUndefined();
    });

    it("extracts path from component key when path is missing", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [
          {
            key: "issue-3",
            rule: "js:S9999",
            severity: "INFO",
            component: "myproject:path/to/file.js",
            project: "myproject",
            message: "Info message",
            status: "OPEN",
            type: "BUG",
            line: 1,
          },
        ],
        components: [
          {
            key: "myproject:path/to/file.js",
            name: "file.js",
            qualifier: "FIL",
            // No path property
          },
        ],
        rules: [
          {
            key: "js:S9999",
            name: "Bug rule",
            status: "READY",
            type: "BUG",
            severity: "INFO",
          },
        ],
      });

      const result = converter.convert(data);

      expect(
        result.runs[0].results[0].locations?.[0].physicalLocation
          ?.artifactLocation?.uri,
      ).toBe("path/to/file.js");
    });

    it("adds partial fingerprints when hash is present", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [
          {
            key: "issue-4",
            rule: "js:S1111",
            severity: "MINOR",
            component: "project:file.js",
            project: "project",
            message: "Minor issue",
            status: "OPEN",
            type: "CODE_SMELL",
            hash: "abc123def456",
          },
        ],
        components: [],
        rules: [
          {
            key: "js:S1111",
            name: "Minor rule",
            status: "READY",
          },
        ],
      });

      const result = converter.convert(data);

      expect(result.runs[0].results[0].partialFingerprints?.issueHash).toBe(
        "abc123def456",
      );
    });

    it("converts code flows for data flow issues", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [
          {
            key: "issue-5",
            rule: "js:S2222",
            severity: "BLOCKER",
            component: "project:main.js",
            project: "project",
            message: "Data flow issue",
            status: "OPEN",
            type: "VULNERABILITY",
            flows: [
              {
                locations: [
                  {
                    component: "project:main.js",
                    textRange: {
                      startLine: 5,
                      endLine: 5,
                      startOffset: 0,
                      endOffset: 10,
                    },
                  },
                  {
                    component: "project:utils.js",
                    textRange: {
                      startLine: 20,
                      endLine: 20,
                      startOffset: 5,
                      endOffset: 15,
                    },
                  },
                ],
              },
            ],
          },
        ],
        components: [
          {
            key: "project:main.js",
            path: "main.js",
            name: "main.js",
            qualifier: "FIL",
          },
          {
            key: "project:utils.js",
            path: "utils.js",
            name: "utils.js",
            qualifier: "FIL",
          },
        ],
        rules: [
          {
            key: "js:S2222",
            name: "Flow rule",
            status: "READY",
            type: "VULNERABILITY",
            severity: "BLOCKER",
          },
        ],
      });

      const result = converter.convert(data);

      expect(result.runs[0].results[0].codeFlows).toHaveLength(1);
      expect(result.runs[0].results[0].codeFlows?.[0].threadFlows).toHaveLength(
        1,
      );
      expect(
        result.runs[0].results[0].codeFlows?.[0].threadFlows[0].locations,
      ).toHaveLength(2);
    });
  });

  describe("severity mapping", () => {
    it.each<[Severity, IssueType, string]>([
      ["BLOCKER", "CODE_SMELL", "error"],
      ["CRITICAL", "CODE_SMELL", "error"],
      ["MAJOR", "CODE_SMELL", "warning"],
      ["MINOR", "CODE_SMELL", "note"],
      ["INFO", "CODE_SMELL", "note"],
      ["BLOCKER", "VULNERABILITY", "error"],
      ["CRITICAL", "VULNERABILITY", "error"],
      ["MAJOR", "VULNERABILITY", "warning"],
      ["MINOR", "VULNERABILITY", "note"],
    ])(
      "maps legacy %s/%s to %s when there are no impacts",
      (severity, type, expectedLevel) => {
        const converter = new SarifConverter(SONAR_URL);
        const data = createMockResponse({
          issues: [
            {
              key: "test",
              rule: "test:rule",
              severity,
              component: "project:file.js",
              project: "project",
              message: "Test",
              status: "OPEN",
              type,
            },
          ],
          components: [],
          rules: [{ key: "test:rule", name: "Test", status: "READY" }],
        });

        const result = converter.convert(data);
        expect(result.runs[0].results[0].level).toBe(expectedLevel);
      },
    );

    it.each<[ImpactSeverity, string]>([
      ["BLOCKER", "error"],
      ["HIGH", "error"],
      ["MEDIUM", "warning"],
      ["LOW", "note"],
      ["INFO", "note"],
    ])("maps a single %s impact to %s", (impactSeverity, expectedLevel) => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [
          {
            key: "test",
            rule: "test:rule",
            severity: "MINOR",
            component: "project:file.js",
            project: "project",
            message: "Test",
            status: "OPEN",
            type: "CODE_SMELL",
            impacts: [{ softwareQuality: "RELIABILITY", severity: impactSeverity }],
          },
        ],
        components: [],
        rules: [{ key: "test:rule", name: "Test", status: "READY" }],
      });

      const result = converter.convert(data);
      expect(result.runs[0].results[0].level).toBe(expectedLevel);
    });

    it("uses the highest impact for the level and SECURITY for security-severity", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [
          {
            key: "test",
            rule: "test:rule",
            severity: "INFO",
            component: "project:file.js",
            project: "project",
            message: "Test",
            status: "OPEN",
            type: "CODE_SMELL",
            impacts: [
              { softwareQuality: "MAINTAINABILITY", severity: "BLOCKER" },
              { softwareQuality: "SECURITY", severity: "LOW" },
            ],
          },
        ],
        components: [],
        rules: [{ key: "test:rule", name: "Test", status: "READY" }],
      });

      const result = converter.convert(data);
      const issue = result.runs[0].results[0];
      expect(issue.level).toBe("error");
      expect(issue.properties?.["security-severity"]).toBe("3.9");
    });

    it("prefers impacts over the legacy severity", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [
          {
            key: "test",
            rule: "test:rule",
            severity: "CRITICAL",
            component: "project:file.js",
            project: "project",
            message: "Test",
            status: "OPEN",
            type: "VULNERABILITY",
            impacts: [{ softwareQuality: "SECURITY", severity: "LOW" }],
          },
        ],
        components: [],
        rules: [{ key: "test:rule", name: "Test", status: "READY" }],
      });

      const result = converter.convert(data);
      const issue = result.runs[0].results[0];
      expect(issue.level).toBe("note");
      expect(issue.properties?.["security-severity"]).toBe("3.9");
    });

    it("emits no security-severity for issues without impacts", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [
          {
            key: "test",
            rule: "test:rule",
            severity: "CRITICAL",
            component: "project:file.js",
            project: "project",
            message: "Test",
            status: "OPEN",
            type: "VULNERABILITY",
          },
        ],
        components: [],
        rules: [{ key: "test:rule", name: "Test", status: "READY" }],
      });

      const result = converter.convert(data);
      const issue = result.runs[0].results[0];
      expect(issue.level).toBe("error");
      expect(issue.properties).toBeUndefined();
    });

    it("scores normalized hotspots 8.9 / 6.9 / 3.9 from their SECURITY impact", () => {
      const converter = new SarifConverter(SONAR_URL);
      // Shape produced by client.fetchHotspots(): no legacy severity, only a
      // SECURITY impact derived from vulnerabilityProbability, and rule
      // impacts overridden the same way (rules/show has none of its own).
      const hotspot = (
        id: string,
        probability: "HIGH" | "MEDIUM" | "LOW",
      ): SonarQubeIssue => ({
        key: `hotspot-${id}`,
        rule: `java:S${id}`,
        component: "project:src/Main.java",
        project: "project",
        message: `Hotspot ${id}`,
        status: "TO_REVIEW",
        type: "SECURITY_HOTSPOT",
        line: 42,
        impacts: [{ softwareQuality: "SECURITY", severity: probability }],
      });

      const data = createMockResponse({
        issues: [hotspot("high", "HIGH"), hotspot("med", "MEDIUM"), hotspot("low", "LOW")],
        components: [
          {
            key: "project:src/Main.java",
            path: "src/Main.java",
            name: "Main.java",
            qualifier: "FIL",
          },
        ],
        rules: ["high", "med", "low"].map((id) => ({
          key: `java:S${id}`,
          name: `Rule ${id}`,
          status: "READY",
          type: "SECURITY_HOTSPOT",
          impacts: [
            {
              softwareQuality: "SECURITY",
              severity: id === "high" ? "HIGH" : id === "med" ? "MEDIUM" : "LOW",
            } as const,
          ],
        })),
      });

      const result = converter.convert(data);
      const findings = result.runs[0].results;
      const rules = result.runs[0].tool.driver.rules ?? [];

      expect(findings.map((f) => f.level)).toEqual([
        "error",
        "warning",
        "note",
      ]);
      expect(
        findings.map((f) => f.properties?.["security-severity"]),
      ).toEqual(["8.9", "6.9", "3.9"]);
      expect(findings.map((f) => f.ruleId)).toEqual([
        "java:Shigh",
        "java:Smed",
        "java:Slow",
      ]);
      expect(
        rules.map((r) => r.properties?.["security-severity"]),
      ).toEqual(["8.9", "6.9", "3.9"]);
    });
  });

  describe("rule conversion", () => {
    it("creates help URI for rules", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "Test Rule",
            status: "READY",
          },
        ],
      });

      const result = converter.convert(data);

      expect(result.runs[0].tool.driver.rules?.[0].helpUri).toContain(
        "coding_rules",
      );
      expect(result.runs[0].tool.driver.rules?.[0].helpUri).toContain(
        "js%3AS1234",
      );
    });

    it("adds security-severity for vulnerability rules", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "Security Rule",
            status: "READY",
            type: "VULNERABILITY",
            severity: "CRITICAL",
          },
        ],
      });

      const result = converter.convert(data);

      expect(
        result.runs[0].tool.driver.rules?.[0].properties?.["security-severity"],
      ).toBe("8.9");
    });

    it("adds tags for type and language", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "JS Rule",
            status: "READY",
            type: "BUG",
            lang: "js",
          },
        ],
      });

      const result = converter.convert(data);

      expect(result.runs[0].tool.driver.rules?.[0].properties?.tags).toContain(
        "bug",
      );
      expect(result.runs[0].tool.driver.rules?.[0].properties?.tags).toContain(
        "js",
      );
    });

    it("adds security-severity from the SECURITY rule impact", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "Security Rule",
            status: "READY",
            impacts: [{ softwareQuality: "SECURITY", severity: "HIGH" }],
          },
        ],
      });

      const result = converter.convert(data);

      expect(
        result.runs[0].tool.driver.rules?.[0].properties?.["security-severity"],
      ).toBe("8.9");
    });

    it("omits security-severity when a rule has no SECURITY impact", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "Reliability Rule",
            status: "READY",
            impacts: [{ softwareQuality: "RELIABILITY", severity: "BLOCKER" }],
          },
        ],
      });

      const result = converter.convert(data);
      const rule = result.runs[0].tool.driver.rules?.[0];

      expect(rule?.properties?.["security-severity"]).toBeUndefined();
      expect(rule?.defaultConfiguration?.level).toBe("error");
    });

    it("tags rules with impact qualities, clean code category and language", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "JS Rule",
            status: "READY",
            lang: "js",
            cleanCodeAttributeCategory: "CONVENTIONAL",
            impacts: [
              { softwareQuality: "RELIABILITY", severity: "MEDIUM" },
              { softwareQuality: "SECURITY", severity: "HIGH" },
            ],
          },
        ],
      });

      const result = converter.convert(data);
      const tags = result.runs[0].tool.driver.rules?.[0].properties?.tags;

      expect(tags).toContain("reliability");
      expect(tags).toContain("security");
      expect(tags).toContain("conventional");
      expect(tags).toContain("js");
      expect(tags).not.toContain("code_smell");
    });

    it("defaults rule configuration from the legacy severity when impacts are absent", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "Legacy Rule",
            status: "READY",
            type: "CODE_SMELL",
            severity: "MAJOR",
          },
          {
            key: "js:S5678",
            name: "Legacy Security Rule",
            status: "READY",
            type: "VULNERABILITY",
            severity: "MINOR",
          },
        ],
      });

      const result = converter.convert(data);
      const rules = result.runs[0].tool.driver.rules ?? [];

      expect(rules[0].defaultConfiguration?.level).toBe("warning");
      expect(rules[1].defaultConfiguration?.level).toBe("note");
    });

    it("joins description sections when html and md descriptions are absent", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "Sectioned Rule",
            status: "READY",
            descriptionSections: [
              { key: "root_cause", content: "First section" },
              { key: "how_to_fix", content: "Second section" },
            ],
          },
        ],
      });

      const result = converter.convert(data);

      expect(
        result.runs[0].tool.driver.rules?.[0].fullDescription?.text,
      ).toBe("First section\n\nSecond section");
      expect(
        result.runs[0].tool.driver.rules?.[0].fullDescription?.markdown,
      ).toBeUndefined();
    });

    it("accepts the nested descriptionSections wrapper", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "Wrapped Rule",
            status: "READY",
            descriptionSections: {
              descriptionSections: [
                { key: "root_cause", content: "Wrapped section" },
              ],
            },
          },
        ],
      });

      const result = converter.convert(data);

      expect(
        result.runs[0].tool.driver.rules?.[0].fullDescription?.text,
      ).toBe("Wrapped section");
    });

    it("prefers mdDesc over description sections", () => {
      const converter = new SarifConverter(SONAR_URL);
      const data = createMockResponse({
        issues: [],
        components: [],
        rules: [
          {
            key: "js:S1234",
            name: "Markdown Rule",
            status: "READY",
            htmlDesc: "<p>HTML</p>",
            mdDesc: "# Markdown",
            descriptionSections: [
              { key: "root_cause", content: "Section text" },
            ],
          },
        ],
      });

      const result = converter.convert(data);

      expect(
        result.runs[0].tool.driver.rules?.[0].fullDescription?.text,
      ).toBe("# Markdown");
      expect(
        result.runs[0].tool.driver.rules?.[0].fullDescription?.markdown,
      ).toBe("# Markdown");
    });
  });
});
