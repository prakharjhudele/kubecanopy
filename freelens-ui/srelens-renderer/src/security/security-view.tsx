import { Icon } from "@freelensapp/icon";
import { Spinner } from "@freelensapp/spinner";
import { TabLayout } from "@freelens-core/renderer/components/layout/tab-layout";
import { useCallback, useEffect, useMemo, useState } from "react";
import { loadSecurityOverview } from "./api";
import { securityClusterId } from "./context";
import {
  buildPostureRows,
  combineTotals,
  displaySeverity,
  filterImages,
  filterPostureRows,
  imageTotals,
  imageVulnerabilityTotal,
  normalizeSeverity,
  postureTotals,
} from "./model";
import type { FilterSeverity, ImageVulnerability, SecurityOverview, SeverityCounts } from "./types";
import "./security-view.css";

const SEVERITIES: FilterSeverity[] = ["critical", "high", "medium", "low"];
const TRIVY_INSTALL_COMMAND =
  "kubectl apply -f https://raw.githubusercontent.com/aquasecurity/trivy-operator/main/deploy/static/trivy-operator.yaml";

export interface SecurityPageProps {
  clusterId?: string;
  loader?: (clusterId: string) => Promise<SecurityOverview>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function severityBadge(rawSeverity: string) {
  const normalized = normalizeSeverity(rawSeverity);

  return (
    <span className={`SecurityView-badge SecurityView-badge--${normalized}`}>
      {displaySeverity(rawSeverity)}
    </span>
  );
}

function countChips(counts: SeverityCounts, fixed = 0) {
  const chips: [FilterSeverity, number][] = [
    ["critical", counts.critical],
    ["high", counts.high],
    ["medium", counts.medium],
    ["low", counts.low],
  ];
  const visible = chips.filter(([, count]) => count > 0);
  const unknown = counts.unknown > 0 ? ` · ${counts.unknown} unknown` : "";

  if (visible.length === 0 && fixed === 0) {
    return (
      <span className="SecurityView-clean">
        <Icon material="check_circle" /> Clean{unknown}
      </span>
    );
  }

  return (
    <span className="SecurityView-countChips">
      {visible.map(([severity, count]) => (
        <span
          key={severity}
          className={`SecurityView-chip SecurityView-chip--${severity}`}
          title={`${count} ${severity}`}
        >
          {severity.charAt(0).toUpperCase()}
          <strong>{count}</strong>
        </span>
      ))}
      {counts.unknown > 0 && (
        <span className="SecurityView-chip SecurityView-chip--unknown" title={`${counts.unknown} unknown`}>
          ?<strong>{counts.unknown}</strong>
        </span>
      )}
      {fixed > 0 && (
        <span className="SecurityView-chip SecurityView-chip--fixed" title={`${fixed} fixed`}>
          Fixed <strong>{fixed}</strong>
        </span>
      )}
    </span>
  );
}

export function SecurityPage({ clusterId = securityClusterId(), loader = loadSecurityOverview }: SecurityPageProps) {
  const [data, setData] = useState<SecurityOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"images" | "posture">("images");
  const [search, setSearch] = useState("");
  const [severityFilter, setSeverityFilter] = useState<FilterSeverity | null>(null);
  const [expandedImage, setExpandedImage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!clusterId) {
      setError("No cluster context is attached to this frame.");
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);

    try {
      setData(await loader(clusterId));
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [clusterId, loader]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const images = useMemo(() => data?.trivy.images ?? [], [data]);
  const imageSummary = useMemo(() => imageTotals(images), [images]);
  const postureRows = useMemo(() => (data ? buildPostureRows(data) : []), [data]);
  const postureSummary = useMemo(() => postureTotals(postureRows), [postureRows]);
  const totals = combineTotals(imageSummary.totals, postureSummary);
  const filteredImages = useMemo(
    () => filterImages(images, search, severityFilter),
    [images, search, severityFilter],
  );
  const filteredPosture = useMemo(
    () => filterPostureRows(postureRows, search, severityFilter),
    [postureRows, search, severityFilter],
  );
  const warnings = [...(data?.posture.errors ?? []), ...(data?.trivy.errors ?? [])];
  const trivyInstalled = data?.trivy.installed ?? false;

  const toggleSeverity = (severity: FilterSeverity) => {
    setSeverityFilter((current) => (current === severity ? null : severity));
  };

  const renderSummary = () => (
    <section className="SecurityView-summary" aria-label="Findings by severity">
      {SEVERITIES.map((severity) => {
        const imageCount = imageSummary.totals[severity];
        const postureCount = postureSummary[severity];
        const active = severityFilter === severity;

        return (
          <button
            key={severity}
            type="button"
            className={`SecurityView-summaryCard SecurityView-summaryCard--${severity}${active ? " is-active" : ""}`}
            data-testid={`security-summary-${severity}`}
            aria-pressed={active}
            onClick={() => toggleSeverity(severity)}
          >
            <span className="SecurityView-summaryLabel">{displaySeverity(severity)}</span>
            <span className="SecurityView-summaryCount">{totals[severity]}</span>
            <span className="SecurityView-summaryBreakdown">
              {imageCount} image {imageCount === 1 ? "CVE" : "CVEs"} · {postureCount} posture
            </span>
          </button>
        );
      })}
    </section>
  );

  const renderTrivySetup = () => (
    <div className="SecurityView-panel SecurityView-setup" data-testid="security-trivy-missing">
      <div className="SecurityView-panelIcon">
        <Icon material="security" />
      </div>
      <div>
        <h2>Trivy Operator is not installed</h2>
        <p>
          KubeCanopy reads image vulnerabilities from Trivy Operator reports in this cluster. Install Trivy
          Operator to populate this tab; the built-in posture checks are already available under{" "}
          <strong>Posture</strong>.
        </p>
        <div className="SecurityView-command">
          <code>{TRIVY_INSTALL_COMMAND}</code>
        </div>
        <p className="SecurityView-muted">
          After the operator completes its first scans, select <strong>Refresh</strong>. Reports stay in the
          cluster; KubeCanopy only reads them.
        </p>
      </div>
    </div>
  );

  const renderImages = () => {
    if (!trivyInstalled) {
      return renderTrivySetup();
    }

    if (filteredImages.length === 0) {
      const noReports = images.length === 0;

      return (
        <div className="SecurityView-empty" data-testid="security-images-empty">
          <Icon material={noReports ? "hourglass_empty" : "filter_alt_off"} />
          <div>
            {noReports
              ? "Trivy Operator is installed, but no vulnerability reports have been published yet."
              : "No images match the current search or severity filter."}
          </div>
        </div>
      );
    }

    return (
      <div className="SecurityView-imageList" data-testid="security-images">
        {filteredImages.map((image: ImageVulnerability) => {
          const key = `${image.namespace}/${image.reportName}/${image.container}`;
          const open = expandedImage === key;
          const total = imageVulnerabilityTotal(image);
          const meta = [
            `${image.workloadKind} ${image.workloadName}`.trim(),
            image.container,
            image.namespace || "cluster",
          ].filter(Boolean);

          return (
            <div className={`SecurityView-imageCard${open ? " is-open" : ""}`} key={key} data-testid="security-image-row">
              <button
                type="button"
                className="SecurityView-imageHeader"
                aria-expanded={open}
                onClick={() => setExpandedImage(open ? null : key)}
              >
                <span className="SecurityView-chevron">
                  <Icon material={open ? "expand_less" : "expand_more"} />
                </span>
                <span className="SecurityView-imageMain">
                  <span className="SecurityView-imageName" title={image.image}>
                    {image.image}
                  </span>
                  <span className="SecurityView-imageMeta">{meta.join(" · ")}</span>
                </span>
                <span className="SecurityView-imageCounts">
                  {countChips(image.counts, image.counts.fixed)}
                </span>
              </button>
              {open && (
                <div className="SecurityView-imageBody">
                  <div className="SecurityView-reportMeta">
                    <span>
                      Report <code>{image.reportName || "—"}</code>
                    </span>
                    {image.digest && (
                      <span title={image.digest}>
                        Digest <code>{image.digest.length > 28 ? image.digest.slice(0, 28) + "…" : image.digest}</code>
                      </span>
                    )}
                    <span>{total} total</span>
                  </div>
                  {image.vulnerabilities.length === 0 ? (
                    <div className="SecurityView-muted">No vulnerabilities recorded in this report.</div>
                  ) : (
                    <div className="SecurityView-tableWrap">
                      <table className="SecurityView-table SecurityView-vulnTable">
                        <thead>
                          <tr>
                            <th>Severity</th>
                            <th>Vulnerability</th>
                            <th>Package</th>
                            <th>Installed</th>
                            <th>Fixed</th>
                          </tr>
                        </thead>
                        <tbody>
                          {image.vulnerabilities.map((vulnerability) => (
                            <tr key={`${vulnerability.id}-${vulnerability.package}`}>
                              <td>{severityBadge(vulnerability.severity)}</td>
                              <td>
                                <div className="SecurityView-vulnId">{vulnerability.id}</div>
                                {vulnerability.title && (
                                  <div className="SecurityView-vulnTitle">{vulnerability.title}</div>
                                )}
                              </td>
                              <td>{vulnerability.package || "—"}</td>
                              <td>{vulnerability.installedVersion || "—"}</td>
                              <td>{vulnerability.fixedVersion || "—"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {total > image.vulnerabilities.length && (
                    <div className="SecurityView-muted">
                      Showing the {image.vulnerabilities.length} highest-severity findings of {total}.
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const renderPosture = () => {
    if (filteredPosture.length === 0) {
      return (
        <div className="SecurityView-empty" data-testid="security-posture-empty">
          <Icon material={postureRows.length === 0 ? "verified_user" : "filter_alt_off"} />
          <div>
            {postureRows.length === 0
              ? "No posture findings were detected in workloads or RBAC."
              : "No posture findings match the current search or severity filter."}
          </div>
        </div>
      );
    }

    return (
      <div className="SecurityView-tableWrap" data-testid="security-posture">
        <table className="SecurityView-table SecurityView-postureTable">
          <thead>
            <tr>
              <th>Severity</th>
              <th>Finding</th>
              <th>Resource</th>
              <th>Namespace</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {filteredPosture.map((row) => (
              <tr key={row.id} data-testid="security-posture-row">
                <td className="SecurityView-severityCell">{severityBadge(row.severity)}</td>
                <td>
                  <div className="SecurityView-findingTitle">
                    {row.title}
                    {row.checkId && <span className="SecurityView-checkId">{row.checkId}</span>}
                  </div>
                  {row.detail && <div className="SecurityView-findingDetail">{row.detail}</div>}
                  {row.remediation && (
                    <div className="SecurityView-findingDetail">
                      <strong>Remediation:</strong> {row.remediation}
                    </div>
                  )}
                </td>
                <td>
                  <span className="SecurityView-resourceKind">{row.resourceKind}</span>{" "}
                  <span className="SecurityView-resourceName">{row.resourceName}</span>
                </td>
                <td>{row.namespace || "—"}</td>
                <td>
                  <span className="SecurityView-sourceTag">
                    {row.source === "trivy" ? "Trivy" : "Built-in"}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <TabLayout scrollable>
      <div className="SecurityView" data-testid="security-page">
        <header className="SecurityView-header">
          <div className="SecurityView-heading">
            <span className="SecurityView-headerIcon">
              <Icon material="security" />
            </span>
            <div>
              <h1>Security</h1>
              <p>Image vulnerabilities from Trivy Operator and posture findings for workloads and RBAC.</p>
            </div>
          </div>
          <button
            type="button"
            className="SecurityView-refresh"
            data-testid="security-refresh"
            disabled={loading}
            onClick={() => void refresh()}
          >
            <Icon material="refresh" />
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </header>

        {error && (
          <div className="SecurityView-error" role="alert" data-testid="security-error">
            <Icon material="error_outline" />
            <div className="SecurityView-errorBody">
              <strong>Could not load security overview</strong>
              <span>{error}</span>
            </div>
            <button type="button" onClick={() => void refresh()} disabled={loading}>
              Retry
            </button>
          </div>
        )}

        {loading && !data ? (
          <div className="SecurityView-loading">
            <Spinner />
            <span>Loading security overview…</span>
          </div>
        ) : data ? (
          <>
            {renderSummary()}

            {warnings.length > 0 && (
              <div className="SecurityView-warnings" data-testid="security-warnings">
                <Icon material="warning_amber" />
                <div>
                  <strong>Some sources could not be read</strong>
                  <ul>
                    {warnings.slice(0, 6).map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            <div className="SecurityView-toolbar">
              <div className="SecurityView-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "images"}
                  className={`SecurityView-tab${tab === "images" ? " is-active" : ""}`}
                  data-testid="security-tab-images"
                  onClick={() => setTab("images")}
                >
                  Images
                  <span className="SecurityView-tabCount">{images.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "posture"}
                  className={`SecurityView-tab${tab === "posture" ? " is-active" : ""}`}
                  data-testid="security-tab-posture"
                  onClick={() => setTab("posture")}
                >
                  Posture
                  <span className="SecurityView-tabCount">{postureRows.length}</span>
                </button>
              </div>
              <label className="SecurityView-search">
                <Icon material="search" />
                <input
                  type="search"
                  value={search}
                  data-testid="security-search"
                  placeholder={tab === "images" ? "Search images, workloads, CVEs…" : "Search findings, resources…"}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              {severityFilter && (
                <button
                  type="button"
                  className="SecurityView-clearFilter"
                  onClick={() => setSeverityFilter(null)}
                >
                  {displaySeverity(severityFilter)} only
                  <Icon material="close" />
                </button>
              )}
            </div>

            {tab === "images" ? renderImages() : renderPosture()}

            <footer className="SecurityView-footer">
              Built-in posture checks run against workload templates and RBAC objects. Image CVEs and Trivy audit
              checks are read from Trivy Operator reports when the operator is installed.
            </footer>
          </>
        ) : null}
      </div>
    </TabLayout>
  );
}
