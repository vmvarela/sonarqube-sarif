/**
 * SonarQube API types based on /api/issues/search endpoint
 */

export type SoftwareQuality = "MAINTAINABILITY" | "RELIABILITY" | "SECURITY";

export type ImpactSeverity = "INFO" | "LOW" | "MEDIUM" | "HIGH" | "BLOCKER";

export interface SonarQubeImpact {
  softwareQuality: SoftwareQuality;
  severity: ImpactSeverity;
}

export interface SonarQubeIssue {
  key: string;
  rule: string;
  /** Legacy pre-impacts severity. Hotspots carry impacts only, so optional. */
  severity?: "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";
  component: string;
  project: string;
  line?: number;
  hash?: string;
  textRange?: {
    startLine: number;
    endLine: number;
    startOffset: number;
    endOffset: number;
  };
  flows?: Array<{
    locations: Array<{
      component: string;
      textRange?: {
        startLine: number;
        endLine: number;
        startOffset: number;
        endOffset: number;
      };
      msg?: string;
    }>;
  }>;
  status: string;
  resolution?: string;
  message: string;
  effort?: string;
  debt?: string;
  author?: string;
  tags?: string[];
  creationDate?: string;
  updateDate?: string;
  type: "BUG" | "VULNERABILITY" | "CODE_SMELL" | "SECURITY_HOTSPOT";
  impacts?: SonarQubeImpact[];
  cleanCodeAttribute?: string;
  cleanCodeAttributeCategory?: string;
}

export interface RuleDescriptionSection {
  key: string;
  content: string;
  context?: string;
}

export interface SonarQubeRule {
  key: string;
  name: string;
  status: string;
  lang?: string;
  langName?: string;
  htmlDesc?: string;
  mdDesc?: string;
  descriptionSections?:
    | RuleDescriptionSection[]
    | { descriptionSections: RuleDescriptionSection[] };
  severity?: string;
  type?: string;
  impacts?: SonarQubeImpact[];
  cleanCodeAttribute?: string;
  cleanCodeAttributeCategory?: string;
}

export interface SonarQubeComponent {
  key: string;
  enabled?: boolean;
  qualifier: string;
  name: string;
  longName?: string;
  path?: string;
}

export interface SonarQubeSearchResponse {
  total: number;
  p: number;
  ps: number;
  paging: {
    pageIndex: number;
    pageSize: number;
    total: number;
  };
  issues: SonarQubeIssue[];
  components: SonarQubeComponent[];
  rules: SonarQubeRule[];
}

/**
 * Security Hotspot from /api/hotspots/search. The endpoint is deprecated as of
 * SonarQube 2026.4 and returns no `rules[]`; rule details come from
 * /api/rules/show.
 */
export interface SonarQubeHotspot {
  key: string;
  component: string;
  project: string;
  securityCategory?: string;
  vulnerabilityProbability: "HIGH" | "MEDIUM" | "LOW";
  ruleKey?: string;
  status: "TO_REVIEW" | "REVIEWED";
  resolution?: string;
  line?: number;
  textRange?: SonarQubeIssue["textRange"];
  message: string;
  flows?: SonarQubeIssue["flows"];
  messageFormattings?: unknown[];
  assignee?: string;
  author?: string;
  creationDate?: string;
  updateDate?: string;
}

export interface HotspotsSearchResponse {
  hotspots: SonarQubeHotspot[];
  components: SonarQubeComponent[];
  paging: {
    pageIndex: number;
    pageSize: number;
    total: number;
  };
}
