import * as core from "@actions/core";
import {
  SonarQubeSearchResponse,
  SonarQubeIssue,
  SonarQubeRule,
  SonarQubeComponent,
} from "./sonarqube-types";
import {
  ImpactSeverityLevel,
  maxImpactSeverity,
  toImpactSeverity,
} from "./config";
import {
  SarifLog,
  SarifRun,
  SarifResult,
  SarifReportingDescriptor,
  SarifThreadFlow,
  SarifThreadFlowLocation,
} from "./sarif-types";

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const SARIF_VERSION = "2.1.0" as const;
const SARIF_SCHEMA =
  "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json";

// Legacy fallback: before impacts existed, SonarQube marked security findings
// by type. Rules without impacts keep that behaviour.
const LEGACY_SECURITY_TYPES = ["VULNERABILITY", "SECURITY_HOTSPOT"] as const;

const SEVERITY_TO_LEVEL: Record<
  ImpactSeverityLevel,
  "error" | "warning" | "note"
> = {
  BLOCKER: "error",
  HIGH: "error",
  MEDIUM: "warning",
  LOW: "note",
  INFO: "note",
};

const SECURITY_SEVERITY_SCORES: Record<ImpactSeverityLevel, string> = {
  BLOCKER: "10.0",
  HIGH: "8.9",
  MEDIUM: "6.9",
  LOW: "3.9",
  INFO: "0.0",
};

// ─────────────────────────────────────────────────────────────────────────────
// Converter Class
// ─────────────────────────────────────────────────────────────────────────────

export class SarifConverter {
  private readonly sonarQubeUrl: string;
  private readonly componentPathCache: Map<string, string>;

  constructor(sonarQubeUrl: string) {
    this.sonarQubeUrl = sonarQubeUrl;
    this.componentPathCache = new Map();
  }

  /**
   * Convert SonarQube response to SARIF format
   */
  convert(data: SonarQubeSearchResponse): SarifLog {
    core.info(`Converting ${data.issues.length} issues to SARIF format`);

    // Pre-cache component paths
    this.cacheComponentPaths(data.components);

    // Build rule index map
    const ruleIndexMap = new Map<string, number>();
    data.rules.forEach((rule, index) => ruleIndexMap.set(rule.key, index));

    // Convert rules and issues
    const rules = data.rules.map((rule) => this.convertRule(rule));
    const results = data.issues.map((issue) =>
      this.convertIssue(issue, ruleIndexMap.get(issue.rule)),
    );

    const run: SarifRun = {
      tool: {
        driver: {
          name: "SonarQube",
          informationUri: this.sonarQubeUrl,
          rules,
        },
      },
      results,
      columnKind: "utf16CodeUnits",
    };

    core.info("✓ SARIF conversion completed");

    return {
      version: SARIF_VERSION,
      $schema: SARIF_SCHEMA,
      runs: [run],
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Private Methods
  // ───────────────────────────────────────────────────────────────────────────

  private cacheComponentPaths(components: SonarQubeComponent[]): void {
    for (const comp of components) {
      if (comp.path) {
        this.componentPathCache.set(comp.key, comp.path);
      }
    }
  }

  private getFilePath(componentKey: string): string {
    // Check cache first
    const cached = this.componentPathCache.get(componentKey);
    if (cached) return cached;

    // Fallback: extract from component key (format: projectKey:path/to/file)
    const colonIndex = componentKey.indexOf(":");
    const path =
      colonIndex > -1 ? componentKey.slice(colonIndex + 1) : componentKey;

    this.componentPathCache.set(componentKey, path);
    return path;
  }

  private getSecuritySeverity(severity: ImpactSeverityLevel): string {
    return SECURITY_SEVERITY_SCORES[severity] ?? "0.0";
  }

  private convertIssue(
    issue: SonarQubeIssue,
    ruleIndex: number | undefined,
  ): SarifResult {
    const result: SarifResult = {
      ruleId: issue.rule,
      level:
        SEVERITY_TO_LEVEL[maxImpactSeverity(issue.impacts, issue.severity)],
      message: { text: issue.message },
    };

    // GitHub's security-severity comes from the SECURITY impact only, and is
    // independent of the overall level (a blocking maintainability issue with a
    // low security impact keeps score 3.9).
    const securityImpact = issue.impacts?.find(
      (impact) => impact.softwareQuality === "SECURITY",
    );
    if (securityImpact) {
      result.properties = {
        "security-severity": this.getSecuritySeverity(securityImpact.severity),
      };
    }

    // Add rule index if available
    if (typeof ruleIndex === "number") {
      result.ruleIndex = ruleIndex;
    }

    // Add location
    const location = this.buildLocation(issue);
    if (location) {
      result.locations = [location];
    }

    // Add fingerprint for tracking
    if (issue.hash) {
      result.partialFingerprints = { issueHash: issue.hash };
    }

    // Add code flows for data flow issues
    if (issue.flows?.length) {
      result.codeFlows = this.convertFlows(issue.flows);
    }

    return result;
  }

  private buildLocation(issue: SonarQubeIssue) {
    const filePath = this.getFilePath(issue.component);

    if (issue.textRange) {
      return {
        physicalLocation: {
          artifactLocation: {
            uri: filePath,
            uriBaseId: "%SRCROOT%",
          },
          region: {
            startLine: issue.textRange.startLine,
            startColumn: issue.textRange.startOffset + 1,
            endLine: issue.textRange.endLine,
            endColumn: issue.textRange.endOffset + 1,
          },
        },
      };
    }

    if (issue.line) {
      return {
        physicalLocation: {
          artifactLocation: {
            uri: filePath,
            uriBaseId: "%SRCROOT%",
          },
          region: {
            startLine: issue.line,
          },
        },
      };
    }

    return null;
  }

  private convertFlows(flows: NonNullable<SonarQubeIssue["flows"]>) {
    return flows.map((flow) => {
      const threadFlow: SarifThreadFlow = {
        locations: flow.locations.map((loc) => {
          const location: SarifThreadFlowLocation = {
            location: {
              physicalLocation: {
                artifactLocation: {
                  uri: this.getFilePath(loc.component),
                  uriBaseId: "%SRCROOT%",
                },
              },
            },
            nestingLevel: 0,
          };

          if (loc.textRange) {
            location.location.physicalLocation = {
              artifactLocation: {
                uri: this.getFilePath(loc.component),
                uriBaseId: "%SRCROOT%",
              },
              region: {
                startLine: loc.textRange.startLine,
                startColumn: loc.textRange.startOffset + 1,
                endLine: loc.textRange.endLine,
                endColumn: loc.textRange.endOffset + 1,
              },
            };
          }

          return location;
        }),
      };

      return { threadFlows: [threadFlow] };
    });
  }

  private convertRule(rule: SonarQubeRule): SarifReportingDescriptor {
    const descriptor: SarifReportingDescriptor = {
      id: rule.key,
      name: rule.name,
      shortDescription: { text: rule.name },
    };

    // Full description. SonarQube removed htmlDesc in 2025.1; prefer the
    // structured sections and keep the older fields as fallbacks.
    const sections = Array.isArray(rule.descriptionSections)
      ? rule.descriptionSections
      : rule.descriptionSections?.descriptionSections;
    const sectionText = sections
      ?.map((section) => section.content)
      .filter(Boolean)
      .join("\n\n");
    const descriptionText = rule.mdDesc ?? sectionText ?? rule.htmlDesc;
    if (descriptionText != null) {
      descriptor.fullDescription = { text: descriptionText };
      if (rule.mdDesc) {
        descriptor.fullDescription.markdown = rule.mdDesc;
      }
    }

    // Help URI
    descriptor.helpUri = `${this.sonarQubeUrl}/coding_rules?open=${encodeURIComponent(rule.key)}&rule_key=${encodeURIComponent(rule.key)}`;

    // Properties and tags
    const tags: string[] = [];
    if (rule.impacts?.length) {
      for (const impact of rule.impacts) {
        tags.push(impact.softwareQuality.toLowerCase());
      }
      if (rule.cleanCodeAttributeCategory) {
        tags.push(rule.cleanCodeAttributeCategory.toLowerCase());
      }
    } else if (rule.type) {
      tags.push(rule.type.toLowerCase());
    }
    if (rule.lang) tags.push(rule.lang);

    descriptor.properties = { tags };

    if (rule.impacts?.length) {
      const securityImpact = rule.impacts.find(
        (impact) => impact.softwareQuality === "SECURITY",
      );
      if (securityImpact) {
        descriptor.properties["security-severity"] = this.getSecuritySeverity(
          securityImpact.severity,
        );
      }
    } else if (
      rule.type &&
      LEGACY_SECURITY_TYPES.includes(
        rule.type as (typeof LEGACY_SECURITY_TYPES)[number],
      )
    ) {
      // Legacy fallback: no impacts, so score the security type by its
      // pre-impacts severity.
      descriptor.properties["security-severity"] = this.getSecuritySeverity(
        toImpactSeverity(rule.severity) ?? "INFO",
      );
    }

    // Default configuration: the highest impact wins; without impacts the
    // legacy severity still decides.
    if (rule.impacts?.length) {
      descriptor.defaultConfiguration = {
        level: SEVERITY_TO_LEVEL[maxImpactSeverity(rule.impacts)],
      };
    } else if (rule.severity) {
      descriptor.defaultConfiguration = {
        level: SEVERITY_TO_LEVEL[toImpactSeverity(rule.severity) ?? "INFO"],
      };
    }

    return descriptor;
  }
}
