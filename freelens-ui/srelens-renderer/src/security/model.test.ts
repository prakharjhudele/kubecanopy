import { describe, expect, it } from "vitest";
import {
  buildPostureRows,
  combineTotals,
  displaySeverity,
  filterImages,
  filterPostureRows,
  imageTotals,
  normalizeSeverity,
  postureTotals,
  severityRank,
} from "./model";
import type { ImageVulnerability, SecurityOverview } from "./types";

function image(overrides: Partial<ImageVulnerability> = {}): ImageVulnerability {
  return {
    namespace: "default",
    workloadKind: "Deployment",
    workloadName: "api",
    container: "api",
    image: "registry.example/api:1.0.0",
    digest: "sha256:abcdef",
    reportName: "api-report",
    counts: { critical: 1, high: 2, medium: 0, low: 3, unknown: 0, fixed: 1 },
    vulnerabilities: [
      { id: "CVE-1", severity: "critical", package: "glibc", installedVersion: "2.39", fixedVersion: "2.40", title: "glibc issue", link: "" },
      { id: "CVE-2", severity: "high", package: "openssl", installedVersion: "3.0.1", fixedVersion: "", title: "openssl issue", link: "" },
    ],
    ...overrides,
  };
}

const overview: SecurityOverview = {
  trivy: {
    installed: true,
    vulnerabilityReports: 1,
    images: [image()],
    resourceChecks: [
      {
        namespace: "default",
        kind: "ReplicaSet",
        name: "api-7d9c",
        checkId: "KSV001",
        title: "Privileged container",
        severity: "HIGH",
        message: "Container api should not be privileged",
        category: "config",
        remediation: "Drop privileged.",
      },
    ],
    roleChecks: [
      {
        namespace: "",
        kind: "ClusterRole",
        name: "wild",
        checkId: "KSV045",
        title: "Wildcard permissions",
        severity: "CRITICAL",
        message: "Role wild grants wildcard verbs",
        category: "rbac",
        remediation: "",
      },
    ],
    errors: [],
  },
  posture: {
    findings: [
      {
        id: "workload:Deployment:default/api/api:privileged",
        category: "workload",
        severity: "high",
        namespace: "default",
        resourceKind: "Deployment",
        resourceName: "api",
        title: "Privileged container",
        detail: "Container api runs privileged.",
      },
    ],
    errors: [],
  },
};

describe("security model", () => {
  it("normalizes and displays severities", () => {
    expect(normalizeSeverity(" CRITICAL ")).toBe("critical");
    expect(normalizeSeverity("moderate")).toBe("medium");
    expect(normalizeSeverity("bogus")).toBe("unknown");
    expect(displaySeverity("high")).toBe("High");
    expect(severityRank("critical")).toBeLessThan(severityRank("low"));
    expect(severityRank("unknown")).toBeGreaterThan(severityRank("low"));
  });

  it("sums image severity counts and fixed counts", () => {
    const result = imageTotals([image(), image({ counts: { critical: 0, high: 1, medium: 2, low: 0, unknown: 1, fixed: 4 } })]);
    expect(result.totals).toEqual({ critical: 1, high: 3, medium: 2, low: 3, unknown: 1 });
    expect(result.fixed).toBe(5);
  });

  it("merges built-in posture findings with Trivy audit checks sorted by severity", () => {
    const rows = buildPostureRows(overview);
    expect(rows.map((row) => row.severity)).toEqual(["critical", "high", "high"]);
    expect(rows[0]).toMatchObject({ source: "trivy", category: "trivy-rbac", checkId: "KSV045" });
    expect(rows.some((row) => row.source === "builtin" && row.resourceName === "api")).toBe(true);
    expect(rows.some((row) => row.source === "trivy" && row.category === "trivy-resource")).toBe(true);
    const totals = postureTotals(rows);
    expect(totals).toMatchObject({ critical: 1, high: 2, medium: 0, low: 0 });
    expect(combineTotals({ ...totals }, totals)).toMatchObject({ critical: 2, high: 4 });
  });

  it("filters images and posture rows by search and severity", () => {
    const images = [
      image(),
      image({ namespace: "team-b", workloadName: "worker", image: "registry.example/worker:2.0.0", reportName: "worker-report", counts: { critical: 0, high: 0, medium: 1, low: 0, unknown: 0, fixed: 0 }, vulnerabilities: [] }),
    ];
    expect(filterImages(images, "", null)).toHaveLength(2);
    expect(filterImages(images, "worker", null).map((item) => item.workloadName)).toEqual(["worker"]);
    expect(filterImages(images, "CVE-1", null).map((item) => item.workloadName)).toEqual(["api"]);
    expect(filterImages(images, "", "medium").map((item) => item.workloadName)).toEqual(["worker"]);

    const rows = buildPostureRows(overview);
    expect(filterPostureRows(rows, "wildcard", null)).toHaveLength(1);
    expect(filterPostureRows(rows, "default", null).every((row) => row.namespace === "default")).toBe(true);
    expect(filterPostureRows(rows, "", "critical").map((row) => row.checkId)).toEqual(["KSV045"]);
  });
});
