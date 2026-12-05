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
  severity: "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";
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
