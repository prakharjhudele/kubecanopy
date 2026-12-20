export type Severity = "critical" | "high" | "medium" | "low" | "unknown";
export type FilterSeverity = "critical" | "high" | "medium" | "low";

export interface SeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
  fixed: number;
}

export interface VulnerabilityFinding {
  id: string;
  severity: string;
  package: string;
  installedVersion: string;
  fixedVersion: string;
  title: string;
  link: string;
}

export interface ImageVulnerability {
  namespace: string;
  workloadKind: string;
  workloadName: string;
  container: string;
  image: string;
  digest: string;
  reportName: string;
  counts: SeverityCounts;
  vulnerabilities: VulnerabilityFinding[];
}

export interface AuditCheck {
  namespace: string;
  kind: string;
  name: string;
  checkId: string;
  title: string;
  severity: string;
  message: string;
  category: string;
  remediation: string;
}

export interface TrivyOverview {
  installed: boolean;
  vulnerabilityReports: number;
  images: ImageVulnerability[];
  resourceChecks: AuditCheck[];
  roleChecks: AuditCheck[];
  errors: string[];
}

export interface PostureFinding {
  id: string;
  category: string;
  severity: string;
  namespace: string;
  resourceKind: string;
  resourceName: string;
  title: string;
  detail: string;
}

export interface PostureOverview {
  findings: PostureFinding[];
  errors: string[];
}

export interface SecurityOverview {
  trivy: TrivyOverview;
  posture: PostureOverview;
}
