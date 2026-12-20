import type {
  FilterSeverity,
  ImageVulnerability,
  SecurityOverview,
  Severity,
  SeverityCounts,
} from "./types";

export interface SeverityTotals {
  critical: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
}

export const EMPTY_TOTALS: SeverityTotals = {
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  unknown: 0,
};

export function normalizeSeverity(raw: string): Severity {
  switch (raw.trim().toLowerCase()) {
    case "critical":
      return "critical";
    case "high":
      return "high";
    case "medium":
    case "moderate":
      return "medium";
    case "low":
      return "low";
    default:
      return "unknown";
  }
}

export function severityRank(raw: string): number {
  switch (normalizeSeverity(raw)) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
    default:
      return 4;
  }
}

export function displaySeverity(raw: string): string {
  const normalized = normalizeSeverity(raw);

  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export function imageTotals(images: ImageVulnerability[]): { totals: SeverityTotals; fixed: number } {
  const totals: SeverityTotals = { ...EMPTY_TOTALS };
  let fixed = 0;

  for (const image of images) {
    const counts = image.counts ?? ({} as Partial<SeverityCounts>);

    totals.critical += counts.critical ?? 0;
    totals.high += counts.high ?? 0;
    totals.medium += counts.medium ?? 0;
    totals.low += counts.low ?? 0;
    totals.unknown += counts.unknown ?? 0;
    fixed += counts.fixed ?? 0;
  }

  return { totals, fixed };
}

export interface PostureRow {
  id: string;
  source: "builtin" | "trivy";
  category: string;
  severity: Severity;
  namespace: string;
  resourceKind: string;
  resourceName: string;
  title: string;
  detail: string;
  checkId?: string;
  remediation?: string;
}

export function buildPostureRows(overview: SecurityOverview): PostureRow[] {
  const rows: PostureRow[] = [];

  for (const finding of overview.posture.findings) {
    rows.push({
      id: finding.id,
      source: "builtin",
      category: finding.category,
      severity: normalizeSeverity(finding.severity),
      namespace: finding.namespace ?? "",
      resourceKind: finding.resourceKind,
      resourceName: finding.resourceName,
      title: finding.title,
      detail: finding.detail,
    });
  }

  const addTrivyChecks = (checks: SecurityOverview["trivy"]["resourceChecks"], category: string) => {
    for (const check of checks) {
      rows.push({
        id: `trivy:${category}:${check.namespace}:${check.kind}:${check.name}:${check.checkId}:${check.title}`,
        source: "trivy",
        category,
        severity: normalizeSeverity(check.severity),
        namespace: check.namespace ?? "",
        resourceKind: check.kind,
        resourceName: check.name,
        title: check.title || check.checkId,
        detail: check.message,
        checkId: check.checkId,
        remediation: check.remediation,
      });
    }
  };

  addTrivyChecks(overview.trivy.resourceChecks ?? [], "trivy-resource");
  addTrivyChecks(overview.trivy.roleChecks ?? [], "trivy-rbac");

  rows.sort(
    (left, right) =>
      severityRank(left.severity) - severityRank(right.severity) ||
      left.namespace.localeCompare(right.namespace) ||
      left.resourceKind.localeCompare(right.resourceKind) ||
      left.resourceName.localeCompare(right.resourceName) ||
      left.title.localeCompare(right.title),
  );

  return rows;
}

export function postureTotals(rows: PostureRow[]): SeverityTotals {
  const totals: SeverityTotals = { ...EMPTY_TOTALS };

  for (const row of rows) {
    totals[row.severity] += 1;
  }

  return totals;
}

export function combineTotals(left: SeverityTotals, right: SeverityTotals): SeverityTotals {
  return {
    critical: left.critical + right.critical,
    high: left.high + right.high,
    medium: left.medium + right.medium,
    low: left.low + right.low,
    unknown: left.unknown + right.unknown,
  };
}

function matches(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle);
}

export function filterImages(
  images: ImageVulnerability[],
  search: string,
  severity: FilterSeverity | null,
): ImageVulnerability[] {
  const query = search.trim().toLowerCase();

  return images.filter((image) => {
    if (severity && (image.counts?.[severity] ?? 0) === 0) return false;
    if (!query) return true;

    const haystack = [
      image.image,
      image.digest,
      image.namespace,
      image.workloadKind,
      image.workloadName,
      image.container,
      image.reportName,
      ...(image.vulnerabilities ?? []).flatMap((vulnerability) => [
        vulnerability.id,
        vulnerability.title,
        vulnerability.package,
      ]),
    ]
      .join(" ")
      .toLowerCase();

    return haystack.includes(query);
  });
}

export function filterPostureRows(
  rows: PostureRow[],
  search: string,
  severity: FilterSeverity | null,
): PostureRow[] {
  const query = search.trim().toLowerCase();

  return rows.filter((row) => {
    if (severity && row.severity !== severity) return false;
    if (!query) return true;

    return matches(
      [
        row.title,
        row.detail,
        row.remediation ?? "",
        row.checkId ?? "",
        row.resourceKind,
        row.resourceName,
        row.namespace,
        row.category,
        row.source,
      ].join(" "),
      query,
    );
  });
}

export function imageVulnerabilityTotal(image: ImageVulnerability): number {
  const counts = image.counts;

  return counts.critical + counts.high + counts.medium + counts.low + counts.unknown;
}
