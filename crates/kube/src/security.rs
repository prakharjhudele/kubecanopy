//! `k8s.securityOverview` — read-only security posture checks and Trivy Operator
//! vulnerability reports for one cluster.
//!
//! Two independent sources feed the Security page:
//!
//! * **Trivy Operator reports** (`aquasecurity.github.io/v1alpha1`):
//!   `VulnerabilityReport` for image CVEs, plus failed checks from
//!   `ConfigAuditReport` and `RbacAssessmentReport` when the CRDs exist. A
//!   missing CRD is reported as `installed: false` rather than an error, so
//!   the page can show setup guidance and still render built-in posture
//!   findings.
//! * **Built-in posture checks** over workload pod templates and RBAC objects:
//!   privileged containers, host namespaces/volumes, root/privilege-escalation
//!   settings, unpinned images, wildcard/escalation/secret/RBAC-write rules and
//!   broad or cluster-admin bindings. These work without anything installed in
//!   the cluster.
//!
//! Every source is best-effort: a failed or forbidden list is recorded in
//! `errors` and the other sources still answer.

use std::fmt::Debug;
use std::sync::Arc;

use k8s_openapi::api::apps::v1::{DaemonSet, Deployment, StatefulSet};
use k8s_openapi::api::batch::v1::{CronJob, Job};
use k8s_openapi::api::core::v1::{Container, PodSpec, PodTemplateSpec, SecurityContext};
use k8s_openapi::api::rbac::v1::{
    ClusterRole, ClusterRoleBinding, PolicyRule, Role, RoleBinding, Subject,
};
use kube::api::{Api, ListParams};
use kube::core::{ApiResource, DynamicObject};
use kube::{Client, Resource};
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use srelens_capability::{Annotations, Capability, CapabilityError};

use crate::client_cache::ClientCache;
use crate::connect::request_timeout;

const TRIVY_GROUP: &str = "aquasecurity.github.io";
const TRIVY_VERSION: &str = "v1alpha1";
const MAX_REPORTS: u32 = 500;
const MAX_VULNERABILITIES_PER_IMAGE: usize = 25;
const MAX_AUDIT_CHECKS: usize = 500;

#[derive(Debug, Deserialize, JsonSchema)]
pub struct SecurityOverviewIn {
    pub context: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SeverityCounts {
    pub critical: u32,
    pub high: u32,
    pub medium: u32,
    pub low: u32,
    pub unknown: u32,
    pub fixed: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VulnerabilityFinding {
    pub id: String,
    pub severity: String,
    pub package: String,
    pub installed_version: String,
    pub fixed_version: String,
    pub title: String,
    pub link: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImageVulnerability {
    pub namespace: String,
    pub workload_kind: String,
    pub workload_name: String,
    pub container: String,
    pub image: String,
    pub digest: String,
    pub report_name: String,
    pub counts: SeverityCounts,
    pub vulnerabilities: Vec<VulnerabilityFinding>,
}

#[derive(Debug, Clone, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditCheck {
    pub namespace: String,
    pub kind: String,
    pub name: String,
    pub check_id: String,
    pub title: String,
    pub severity: String,
    pub message: String,
    pub category: String,
    pub remediation: String,
}

#[derive(Debug, Clone, Default, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrivyOverview {
    pub installed: bool,
    pub vulnerability_reports: u32,
    pub images: Vec<ImageVulnerability>,
    pub resource_checks: Vec<AuditCheck>,
    pub role_checks: Vec<AuditCheck>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PostureFinding {
    pub id: String,
    /// `workload` or `rbac`
    pub category: String,
    pub severity: String,
    pub namespace: String,
    pub resource_kind: String,
    pub resource_name: String,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, Default, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PostureOverview {
    pub findings: Vec<PostureFinding>,
    pub errors: Vec<String>,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecurityOverviewOut {
    pub trivy: TrivyOverview,
    pub posture: PostureOverview,
}

/// `k8s.securityOverview` — Trivy Operator reports and built-in posture checks.
pub fn security_overview_capability(cache: Arc<ClientCache>) -> Capability {
    Capability::typed::<SecurityOverviewIn, SecurityOverviewOut, _, _>(
        "k8s.securityOverview",
        "security posture checks and Trivy Operator vulnerability reports for a cluster (read-only)",
        Annotations::READ_ONLY,
        move |input: SecurityOverviewIn| {
            let cache = cache.clone();
            async move {
                let client = cache
                    .get(&input.context)
                    .await
                    .map_err(CapabilityError::Handler)?;
                let (trivy, posture) = tokio::join!(load_trivy(&client), load_posture(&client));

                Ok(SecurityOverviewOut { trivy, posture })
            }
        },
    )
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

fn severity(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "critical" => "critical",
        "high" => "high",
        "medium" | "moderate" => "medium",
        "low" => "low",
        "unknown" => "unknown",
        _ => "unknown",
    }
    .to_string()
}

fn severity_rank(raw: &str) -> u8 {
    match raw {
        "critical" => 0,
        "high" => 1,
        "medium" => 2,
        "low" => 3,
        _ => 4,
    }
}

fn value_str<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn value_u32(value: &Value, key: &str) -> Option<u32> {
    value
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
}

async fn list_all<T>(client: &Client) -> Result<Vec<T>, String>
where
    T: Clone + Debug + DeserializeOwned + Resource<DynamicType = ()>,
{
    let api: Api<T> = Api::all(client.clone());
    tokio::time::timeout(request_timeout(), api.list(&ListParams::default()))
        .await
        .map_err(|_| "timed out".to_string())?
        .map(|list| list.items)
        .map_err(|error| error.to_string())
}

// ---------------------------------------------------------------------------
// Trivy Operator reports
// ---------------------------------------------------------------------------

enum ReportListError {
    NotFound,
    Other(String),
}

fn trivy_api(client: &Client, kind: &str, plural: &str) -> Api<DynamicObject> {
    let resource = ApiResource {
        group: TRIVY_GROUP.to_string(),
        version: TRIVY_VERSION.to_string(),
        api_version: format!("{TRIVY_GROUP}/{TRIVY_VERSION}"),
        kind: kind.to_string(),
        plural: plural.to_string(),
    };

    Api::all_with(client.clone(), &resource)
}

async fn list_trivy_reports(
    client: &Client,
    kind: &str,
    plural: &str,
) -> Result<Vec<DynamicObject>, ReportListError> {
    let api = trivy_api(client, kind, plural);
    let params = ListParams::default().limit(MAX_REPORTS);
    match tokio::time::timeout(request_timeout(), api.list(&params)).await {
        Ok(Ok(list)) => Ok(list.items),
        Ok(Err(kube::Error::Api(response))) if response.code == 404 => {
            Err(ReportListError::NotFound)
        }
        Ok(Err(error)) => Err(ReportListError::Other(format!("{kind}: {error}"))),
        Err(_) => Err(ReportListError::Other(format!("{kind}: timed out"))),
    }
}

fn report_body(report: &DynamicObject) -> &Value {
    report
        .data
        .get("report")
        .or_else(|| {
            report
                .data
                .get("status")
                .and_then(|status| status.get("report"))
        })
        .unwrap_or(&report.data)
}

fn report_label<'a>(report: &'a DynamicObject, key: &str) -> &'a str {
    report
        .metadata
        .labels
        .as_ref()
        .and_then(|labels| labels.get(key))
        .map(String::as_str)
        .unwrap_or("")
}

fn report_resource_identity(
    report: &DynamicObject,
    default_kind: &str,
) -> (String, String, String) {
    let namespace = report.metadata.namespace.clone().unwrap_or_default();
    let label_kind = report_label(report, "trivy-operator.resource.kind");
    let label_name = report_label(report, "trivy-operator.resource.name");
    let label_namespace = report_label(report, "trivy-operator.resource.namespace");
    let owner = report
        .metadata
        .owner_references
        .as_ref()
        .and_then(|owners| owners.first());
    let kind = if !label_kind.is_empty() {
        label_kind.to_string()
    } else if let Some(owner) = owner {
        owner.kind.clone()
    } else {
        default_kind.to_string()
    };
    let name = if !label_name.is_empty() {
        label_name.to_string()
    } else if let Some(owner) = owner {
        owner.name.clone()
    } else {
        report.metadata.name.clone().unwrap_or_default()
    };
    let namespace = if !label_namespace.is_empty() {
        label_namespace.to_string()
    } else {
        namespace
    };

    (namespace, kind, name)
}

fn parse_vulnerability_report(report: &DynamicObject) -> Option<ImageVulnerability> {
    let body = report_body(report);
    let artifact = body.get("artifact").unwrap_or(&Value::Null);
    let repository = value_str(artifact, "repository");
    let tag = value_str(artifact, "tag");
    let digest = value_str(artifact, "digest");
    let mut image = repository.to_string();
    if !image.is_empty() && !tag.is_empty() && tag != "<none>" {
        image.push(':');
        image.push_str(tag);
    }
    if image.is_empty() {
        image = value_str(artifact, "image").to_string();
    }
    if image.is_empty() {
        image = value_str(body, "image").to_string();
    }
    if image.is_empty() {
        image = "<unknown image>".to_string();
    }

    let (namespace, workload_kind, workload_name) =
        report_resource_identity(report, "Workload");
    let container = report_label(report, "trivy-operator.container.name").to_string();

    let mut vulnerabilities = Vec::new();
    let mut computed = SeverityCounts::default();
    for item in body
        .get("vulnerabilities")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let id = first_str(item, &["vulnerabilityID", "vulnerabilityId", "id"]);
        if id.is_empty() {
            continue;
        }
        let raw_severity = first_str(item, &["severity"]);
        let normalized = severity(raw_severity);
        match normalized.as_str() {
            "critical" => computed.critical += 1,
            "high" => computed.high += 1,
            "medium" => computed.medium += 1,
            "low" => computed.low += 1,
            _ => computed.unknown += 1,
        }
        let fixed_version = first_str(item, &["fixedVersion", "fixed_version"]);
        if !fixed_version.is_empty() {
            computed.fixed += 1;
        }
        vulnerabilities.push(VulnerabilityFinding {
            id: id.to_string(),
            severity: normalized,
            package: first_str(item, &["resource", "package", "pkgName"]).to_string(),
            installed_version: first_str(item, &["installedVersion", "installed_version"])
                .to_string(),
            fixed_version: fixed_version.to_string(),
            title: first_str(item, &["title"]).to_string(),
            link: first_str(item, &["primaryLink", "primary_link"]).to_string(),
        });
    }

    let summary = body.get("summary").unwrap_or(&Value::Null);
    let summary_count = |camel: &str, snake: &str| {
        value_u32(summary, camel)
            .or_else(|| value_u32(summary, snake))
            .unwrap_or(0)
    };
    let has_summary = summary.is_object()
        && (summary.get("criticalCount").is_some()
            || summary.get("highCount").is_some()
            || summary.get("mediumCount").is_some()
            || summary.get("lowCount").is_some());
    let mut counts = if has_summary {
        SeverityCounts {
            critical: summary_count("criticalCount", "critical_count"),
            high: summary_count("highCount", "high_count"),
            medium: summary_count("mediumCount", "medium_count"),
            low: summary_count("lowCount", "low_count"),
            unknown: summary_count("unknownCount", "unknown_count"),
            fixed: summary_count("fixedCount", "fixed_count"),
        }
    } else {
        computed.clone()
    };
    if has_summary && counts.fixed == 0 {
        counts.fixed = computed.fixed;
    }

    vulnerabilities.sort_by(|a, b| {
        severity_rank(&a.severity)
            .cmp(&severity_rank(&b.severity))
            .then_with(|| a.id.cmp(&b.id))
    });
    vulnerabilities.truncate(MAX_VULNERABILITIES_PER_IMAGE);

    Some(ImageVulnerability {
        namespace,
        workload_kind,
        workload_name,
        container,
        image,
        digest: digest.to_string(),
        report_name: report.metadata.name.clone().unwrap_or_default(),
        counts,
        vulnerabilities,
    })
}

fn first_str<'a>(value: &'a Value, keys: &[&str]) -> &'a str {
    for key in keys {
        if let Some(text) = value.get(*key).and_then(Value::as_str) {
            if !text.is_empty() {
                return text;
            }
        }
    }
    ""
}

fn parse_audit_report(
    report: &DynamicObject,
    category: &str,
    default_kind: &str,
    checks: &mut Vec<AuditCheck>,
) {
    let body = report_body(report);
    let (namespace, kind, name) = report_resource_identity(report, default_kind);
    for check in body
        .get("checks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if check.get("success").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let check_id = first_str(check, &["checkID", "checkId", "id"]);
        let title = first_str(check, &["title"]);
        if check_id.is_empty() && title.is_empty() {
            continue;
        }
        let messages = check
            .get("messages")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("; ")
            })
            .filter(|text| !text.is_empty())
            .unwrap_or_else(|| first_str(check, &["message"]).to_string());

        checks.push(AuditCheck {
            namespace: namespace.clone(),
            kind: kind.clone(),
            name: name.clone(),
            check_id: check_id.to_string(),
            title: title.to_string(),
            severity: severity(first_str(check, &["severity"])),
            message: messages,
            category: category.to_string(),
            remediation: first_str(check, &["remediation"]).to_string(),
        });
    }
}

fn sort_audit_checks(checks: &mut Vec<AuditCheck>) {
    checks.sort_by(|a, b| {
        severity_rank(&a.severity)
            .cmp(&severity_rank(&b.severity))
            .then_with(|| a.namespace.cmp(&b.namespace))
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.check_id.cmp(&b.check_id))
    });
    checks.truncate(MAX_AUDIT_CHECKS);
}

async fn load_trivy(client: &Client) -> TrivyOverview {
    let mut overview = TrivyOverview::default();

    let reports = match list_trivy_reports(client, "VulnerabilityReport", "vulnerabilityreports")
        .await
    {
        Ok(reports) => reports,
        Err(ReportListError::NotFound) => return overview,
        Err(ReportListError::Other(error)) => {
            overview.installed = true;
            overview.errors.push(error);
            return overview;
        }
    };
    overview.installed = true;
    overview.vulnerability_reports = reports.len() as u32;
    for report in &reports {
        if let Some(image) = parse_vulnerability_report(report) {
            overview.images.push(image);
        }
    }
    overview.images.sort_by(|a, b| {
        b.counts
            .critical
            .cmp(&a.counts.critical)
            .then_with(|| b.counts.high.cmp(&a.counts.high))
            .then_with(|| b.counts.high.cmp(&a.counts.high))
            .then_with(|| b.counts.medium.cmp(&a.counts.medium))
            .then_with(|| b.counts.low.cmp(&a.counts.low))
            .then_with(|| a.namespace.cmp(&b.namespace))
            .then_with(|| a.workload_name.cmp(&b.workload_name))
            .then_with(|| a.container.cmp(&b.container))
    });

    for (kind, plural, category) in [
        ("ConfigAuditReport", "configauditreports", "config"),
        ("RbacAssessmentReport", "rbacassessmentreports", "rbac"),
    ] {
        let mut checks = Vec::new();
        match list_trivy_reports(client, kind, plural).await {
            Ok(items) => {
                for report in &items {
                    let default_kind = if category == "rbac" { "Role" } else { "Workload" };
                    parse_audit_report(report, category, default_kind, &mut checks);
                }
            }
            Err(ReportListError::NotFound) => {}
            Err(ReportListError::Other(error)) => overview.errors.push(error),
        }
        sort_audit_checks(&mut checks);
        if category == "config" {
            overview.resource_checks = checks;
        } else {
            overview.role_checks = checks;
        }
    }

    overview
}

// ---------------------------------------------------------------------------
// Built-in posture checks
// ---------------------------------------------------------------------------

fn finding(
    id: &str,
    category: &str,
    severity: &str,
    namespace: &str,
    kind: &str,
    name: &str,
    title: &str,
    detail: String,
) -> PostureFinding {
    PostureFinding {
        id: id.to_string(),
        category: category.to_string(),
        severity: severity.to_string(),
        namespace: namespace.to_string(),
        resource_kind: kind.to_string(),
        resource_name: name.to_string(),
        title: title.to_string(),
        detail,
    }
}

fn scan_container(
    kind: &str,
    namespace: &str,
    workload: &str,
    container: &Container,
    pod_security: Option<&k8s_openapi::api::core::v1::PodSecurityContext>,
    findings: &mut Vec<PostureFinding>,
) {
    let name = container.name.as_str();
    let security: Option<&SecurityContext> = container.security_context.as_ref();
    let pod_user = pod_security.and_then(|context| context.run_as_user);
    let pod_non_root = pod_security.and_then(|context| context.run_as_non_root);
    let base = format!("{namespace}/{workload}/{name}");

    if security.and_then(|context| context.privileged) == Some(true) {
        findings.push(finding(
            &format!("workload:{kind}:{base}:privileged"),
            "workload",
            "high",
            namespace,
            kind,
            workload,
            "Privileged container",
            format!("Container \"{name}\" runs with privileged: true."),
        ));
    }

    let added_capabilities = security
        .and_then(|context| context.capabilities.as_ref())
        .and_then(|capabilities| capabilities.add.clone())
        .unwrap_or_default();
    if !added_capabilities.is_empty() {
        let dangerous = added_capabilities.iter().any(|capability| {
            matches!(
                capability.to_ascii_uppercase().as_str(),
                "ALL" | "SYS_ADMIN" | "NET_ADMIN" | "SYS_PTRACE" | "SYS_MODULE"
            )
        });
        findings.push(finding(
            &format!("workload:{kind}:{base}:capabilities"),
            "workload",
            if dangerous { "high" } else { "medium" },
            namespace,
            kind,
            workload,
            "Added Linux capabilities",
            format!(
                "Container \"{name}\" adds capabilities: {}.",
                added_capabilities.join(", ")
            ),
        ));
    }

    let effective_user = security.and_then(|context| context.run_as_user).or(pod_user);
    let effective_non_root = security
        .and_then(|context| context.run_as_non_root)
        .or(pod_non_root);
    if effective_user == Some(0) {
        findings.push(finding(
            &format!("workload:{kind}:{base}:root"),
            "workload",
            "high",
            namespace,
            kind,
            workload,
            "Container runs as root",
            format!("Container \"{name}\" runs with UID 0."),
        ));
    } else if effective_non_root != Some(true) && effective_user.is_none() {
        findings.push(finding(
            &format!("workload:{kind}:{base}:non-root"),
            "workload",
            "low",
            namespace,
            kind,
            workload,
            "Run as non-root is not enforced",
            format!(
                "Container \"{name}\" does not set runAsNonRoot: true or a non-zero runAsUser."
            ),
        ));
    }

    let escalation = security.and_then(|context| context.allow_privilege_escalation);
    if escalation == Some(true) {
        findings.push(finding(
            &format!("workload:{kind}:{base}:escalation"),
            "workload",
            "high",
            namespace,
            kind,
            workload,
            "Privilege escalation allowed",
            format!("Container \"{name}\" sets allowPrivilegeEscalation: true."),
        ));
    } else if escalation.is_none() {
        findings.push(finding(
            &format!("workload:{kind}:{base}:escalation-default"),
            "workload",
            "low",
            namespace,
            kind,
            workload,
            "Privilege escalation is not disabled",
            format!(
                "Container \"{name}\" leaves allowPrivilegeEscalation unset, which Kubernetes defaults to true."
            ),
        ));
    }

    if let Some(image) = container.image.as_deref() {
        let without_digest = image.split('@').next().unwrap_or(image);
        let last_segment = without_digest.rsplit('/').next().unwrap_or(without_digest);
        let tag = last_segment.split_once(':').map(|(_, tag)| tag);
        let pinned_digest = image.contains('@');
        let unpinned = !pinned_digest
            && match tag {
                None => true,
                Some(tag) => tag.is_empty() || tag == "latest",
            };
        if unpinned {
            findings.push(finding(
                &format!("workload:{kind}:{base}:image-tag"),
                "workload",
                "low",
                namespace,
                kind,
                workload,
                "Image uses an unpinned tag",
                format!("Container \"{name}\" uses image \"{image}\"."),
            ));
        }
    }
}

fn scan_pod_spec(
    kind: &str,
    namespace: &str,
    name: &str,
    spec: &PodSpec,
    findings: &mut Vec<PostureFinding>,
) {
    let pod_security = spec.security_context.as_ref();
    for (flag, field, label, severity) in [
        (spec.host_network, "hostNetwork", "host network", "medium"),
        (spec.host_pid, "hostPID", "host PID namespace", "medium"),
        (spec.host_ipc, "hostIPC", "host IPC namespace", "medium"),
    ] {
        if flag == Some(true) {
            findings.push(finding(
                &format!(
                    "workload:{kind}:{namespace}/{name}:{}",
                    field.to_ascii_lowercase()
                ),
                "workload",
                severity,
                namespace,
                kind,
                name,
                &format!("Pod uses {label}"),
                format!("Pod template sets {field}: true."),
            ));
        }
    }

    for volume in spec.volumes.iter().flatten() {
        if let Some(host_path) = &volume.host_path {
            findings.push(finding(
                &format!(
                    "workload:{kind}:{namespace}/{name}:hostpath:{}",
                    volume.name
                ),
                "workload",
                "high",
                namespace,
                kind,
                name,
                "HostPath volume mounted",
                format!(
                    "Volume \"{}\" mounts host path \"{}\".",
                    volume.name, host_path.path
                ),
            ));
        }
    }

    for container in spec
        .containers
        .iter()
        .chain(spec.init_containers.iter().flatten())
    {
        scan_container(
            kind,
            namespace,
            name,
            container,
            pod_security,
            findings,
        );
    }
}

fn scan_template(
    kind: &str,
    namespace: &str,
    name: &str,
    template: Option<&PodTemplateSpec>,
    findings: &mut Vec<PostureFinding>,
) {
    if let Some(spec) = template.and_then(|template| template.spec.as_ref()) {
        scan_pod_spec(kind, namespace, name, spec, findings);
    }
}

fn rule_summary(rule: &PolicyRule) -> String {
    let verbs = rule.verbs.join(",");
    let resources = rule
        .resources
        .as_ref()
        .map(|items| items.join(","))
        .unwrap_or_else(|| "-".to_string());
    format!("verbs=[{verbs}] resources=[{resources}]")
}

fn scan_rules(
    rules: &[PolicyRule],
    kind: &str,
    namespace: &str,
    name: &str,
    findings: &mut Vec<PostureFinding>,
) {
    let mut wildcard = Vec::new();
    let mut escalate = Vec::new();
    let mut exec = Vec::new();
    let mut secrets = Vec::new();
    let mut rbac_write = Vec::new();
    let base = if namespace.is_empty() {
        name.to_string()
    } else {
        format!("{namespace}/{name}")
    };

    for rule in rules {
        let verbs: Vec<&str> = rule.verbs.iter().map(String::as_str).collect();
        let resources: Vec<&str> = rule
            .resources
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(String::as_str)
            .collect();
        let has_verb = |wanted: &[&str]| {
            verbs
                .iter()
                .any(|verb| *verb == "*" || wanted.contains(verb))
        };
        let has_resource = |wanted: &[&str]| {
            resources
                .iter()
                .any(|resource| *resource == "*" || wanted.contains(resource))
        };

        if verbs.iter().any(|verb| *verb == "*") || resources.iter().any(|res| *res == "*") {
            wildcard.push(rule_summary(rule));
        }
        if has_verb(&["escalate", "bind", "impersonate"]) {
            escalate.push(rule_summary(rule));
        }
        if resources
            .iter()
            .any(|resource| matches!(*resource, "pods/exec" | "pods/attach" | "pods/portforward"))
            && has_verb(&["create"])
        {
            exec.push(rule_summary(rule));
        }
        if has_resource(&["secrets"]) && has_verb(&["get", "list", "watch"]) {
            secrets.push(rule_summary(rule));
        }
        if has_resource(&[
            "roles",
            "rolebindings",
            "clusterroles",
            "clusterrolebindings",
        ]) && has_verb(&["create", "update", "patch", "delete", "escalate", "bind"])
        {
            rbac_write.push(rule_summary(rule));
        }
    }

    for (flag, title, severity, suffix) in [
        (wildcard, "Wildcard RBAC permissions", "high", "wildcard"),
        (
            escalate,
            "RBAC privilege-escalation verbs",
            "high",
            "escalate",
        ),
        (exec, "Can exec or attach to pods", "high", "exec"),
        (secrets, "Can read Secrets", "medium", "secrets"),
        (rbac_write, "Can modify RBAC objects", "high", "rbac-write"),
    ] {
        if flag.is_empty() {
            continue;
        }
        findings.push(finding(
            &format!(
                "rbac:{kind}:{base}:{suffix}",
                kind = kind.to_ascii_lowercase()
            ),
            "rbac",
            severity,
            namespace,
            kind,
            name,
            title,
            format!("Rules: {}", flag.join("; ")),
        ));
    }
}

fn subject_label(subject: &Subject) -> String {
    let kind = if subject.kind.is_empty() {
        "Subject"
    } else {
        subject.kind.as_str()
    };
    let namespace = subject
        .namespace
        .as_deref()
        .filter(|namespace| !namespace.is_empty())
        .map(|namespace| format!("{namespace}/"))
        .unwrap_or_default();
    format!("{kind} {namespace}{}", subject.name.as_str())
}

fn scan_binding(
    binding_kind: &str,
    namespace: &str,
    name: &str,
    role_kind: &str,
    role_name: &str,
    subjects: &[Subject],
    findings: &mut Vec<PostureFinding>,
) {
    let base = if namespace.is_empty() {
        name.to_string()
    } else {
        format!("{namespace}/{name}")
    };
    let subject_list = subjects
        .iter()
        .map(subject_label)
        .collect::<Vec<_>>()
        .join(", ");
    if role_name == "cluster-admin" && role_kind == "ClusterRole" {
        findings.push(finding(
            &format!(
                "rbac:{binding}:{base}:cluster-admin",
                binding = binding_kind.to_ascii_lowercase()
            ),
            "rbac",
            "high",
            namespace,
            binding_kind,
            name,
            "Binds cluster-admin",
            format!("Grants ClusterRole/cluster-admin to {subject_list}."),
        ));
    }
    for subject in subjects {
        let broad = subject.kind == "Group"
            && matches!(
                subject.name.as_str(),
                "system:authenticated" | "system:unauthenticated"
            );
        if broad {
            findings.push(finding(
                &format!(
                    "rbac:{binding}:{base}:broad-subject",
                    binding = binding_kind.to_ascii_lowercase()
                ),
                "rbac",
                "high",
                namespace,
                binding_kind,
                name,
                "Binds a broad group",
                format!(
                    "Grants {role_kind}/{role_name} to {}.",
                    subject_label(subject)
                ),
            ));
            break;
        }
    }
}

async fn load_posture(client: &Client) -> PostureOverview {
    let mut overview = PostureOverview::default();
    let mut findings = Vec::new();

    // Workload pod templates. Listing workload objects (not every pod) avoids
    // downloading thousands of pod bodies on large clusters while still
    // covering scaled-to-zero workloads.
    match list_all::<Deployment>(client).await {
        Ok(items) => {
            for item in items {
                let namespace = item.metadata.namespace.clone().unwrap_or_default();
                let name = item.metadata.name.clone().unwrap_or_default();
                scan_template(
                    "Deployment",
                    &namespace,
                    &name,
                    item.spec.as_ref().map(|spec| &spec.template),
                    &mut findings,
                );
            }
        }
        Err(error) => overview
            .errors
            .push(format!("Could not list Deployments: {error}")),
    }
    match list_all::<StatefulSet>(client).await {
        Ok(items) => {
            for item in items {
                let namespace = item.metadata.namespace.clone().unwrap_or_default();
                let name = item.metadata.name.clone().unwrap_or_default();
                scan_template(
                    "StatefulSet",
                    &namespace,
                    &name,
                    item.spec.as_ref().map(|spec| &spec.template),
                    &mut findings,
                );
            }
        }
        Err(error) => overview
            .errors
            .push(format!("Could not list StatefulSets: {error}")),
    }
    match list_all::<DaemonSet>(client).await {
        Ok(items) => {
            for item in items {
                let namespace = item.metadata.namespace.clone().unwrap_or_default();
                let name = item.metadata.name.clone().unwrap_or_default();
                scan_template(
                    "DaemonSet",
                    &namespace,
                    &name,
                    item.spec.as_ref().map(|spec| &spec.template),
                    &mut findings,
                );
            }
        }
        Err(error) => overview
            .errors
            .push(format!("Could not list DaemonSets: {error}")),
    }
    match list_all::<CronJob>(client).await {
        Ok(items) => {
            for item in items {
                let namespace = item.metadata.namespace.clone().unwrap_or_default();
                let name = item.metadata.name.clone().unwrap_or_default();
                let template = item
                    .spec
                    .as_ref()
                    .and_then(|spec| spec.job_template.spec.as_ref())
                    .map(|job| &job.template);
                scan_template("CronJob", &namespace, &name, template, &mut findings);
            }
        }
        Err(error) => overview
            .errors
            .push(format!("Could not list CronJobs: {error}")),
    }
    match list_all::<Job>(client).await {
        Ok(items) => {
            for item in items {
                let owned_by_cronjob = item
                    .metadata
                    .owner_references
                    .as_ref()
                    .is_some_and(|owners| owners.iter().any(|owner| owner.kind == "CronJob"));
                if owned_by_cronjob {
                    continue;
                }
                let namespace = item.metadata.namespace.clone().unwrap_or_default();
                let name = item.metadata.name.clone().unwrap_or_default();
                scan_template(
                    "Job",
                    &namespace,
                    &name,
                    item.spec.as_ref().map(|spec| &spec.template),
                    &mut findings,
                );
            }
        }
        Err(error) => overview
            .errors
            .push(format!("Could not list Jobs: {error}")),
    }

    // RBAC.
    match list_all::<Role>(client).await {
        Ok(items) => {
            for item in items {
                let namespace = item.metadata.namespace.clone().unwrap_or_default();
                let name = item.metadata.name.clone().unwrap_or_default();
                scan_rules(
                    item.rules.as_deref().unwrap_or(&[]),
                    "Role",
                    &namespace,
                    &name,
                    &mut findings,
                );
            }
        }
        Err(error) => overview
            .errors
            .push(format!("Could not list Roles: {error}")),
    }
    match list_all::<ClusterRole>(client).await {
        Ok(items) => {
            for item in items {
                let name = item.metadata.name.clone().unwrap_or_default();
                scan_rules(
                    item.rules.as_deref().unwrap_or(&[]),
                    "ClusterRole",
                    "",
                    &name,
                    &mut findings,
                );
            }
        }
        Err(error) => overview
            .errors
            .push(format!("Could not list ClusterRoles: {error}")),
    }
    match list_all::<RoleBinding>(client).await {
        Ok(items) => {
            for item in items {
                let namespace = item.metadata.namespace.clone().unwrap_or_default();
                let name = item.metadata.name.clone().unwrap_or_default();
                scan_binding(
                    "RoleBinding",
                    &namespace,
                    &name,
                    &item.role_ref.kind,
                    &item.role_ref.name,
                    item.subjects.as_deref().unwrap_or(&[]),
                    &mut findings,
                );
            }
        }
        Err(error) => overview
            .errors
            .push(format!("Could not list RoleBindings: {error}")),
    }
    match list_all::<ClusterRoleBinding>(client).await {
        Ok(items) => {
            for item in items {
                let name = item.metadata.name.clone().unwrap_or_default();
                scan_binding(
                    "ClusterRoleBinding",
                    "",
                    &name,
                    &item.role_ref.kind,
                    &item.role_ref.name,
                    item.subjects.as_deref().unwrap_or(&[]),
                    &mut findings,
                );
            }
        }
        Err(error) => overview
            .errors
            .push(format!("Could not list ClusterRoleBindings: {error}")),
    }

    findings.sort_by(|a, b| {
        severity_rank(&a.severity)
            .cmp(&severity_rank(&b.severity))
            .then_with(|| a.category.cmp(&b.category))
            .then_with(|| a.namespace.cmp(&b.namespace))
            .then_with(|| a.resource_kind.cmp(&b.resource_kind))
            .then_with(|| a.resource_name.cmp(&b.resource_name))
            .then_with(|| a.title.cmp(&b.title))
            .then_with(|| a.detail.cmp(&b.detail))
    });
    findings.dedup_by(|a, b| a.id == b.id);
    overview.findings = findings;

    overview
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn capability_is_read_only() {
        let cache = ClientCache::new(std::path::PathBuf::from("/x"));
        let cap = security_overview_capability(cache);
        assert_eq!(cap.id, "k8s.securityOverview");
        assert!(cap.annotations.read_only);
        assert!(!cap.annotations.requires_confirm);
    }

    #[test]
    fn parses_a_trivy_vulnerability_report_into_image_counts_and_findings() {
        let report: DynamicObject = serde_json::from_value(json!({
            "apiVersion": "aquasecurity.github.io/v1alpha1",
            "kind": "VulnerabilityReport",
            "metadata": {
                "name": "replicaset-api-7d9c-report",
                "namespace": "team-a",
                "labels": {
                    "trivy-operator.resource.kind": "ReplicaSet",
                    "trivy-operator.resource.name": "api-7d9c",
                    "trivy-operator.container.name": "api"
                }
            },
            "report": {
                "artifact": { "repository": "library/api", "tag": "1.4.2", "digest": "sha256:abcdef" },
                "summary": { "criticalCount": 1, "highCount": 1, "mediumCount": 0, "lowCount": 0, "unknownCount": 0, "fixedCount": 1 },
                "vulnerabilities": [
                    { "vulnerabilityID": "CVE-2026-0002", "severity": "HIGH", "resource": "openssl", "installedVersion": "3.0.1", "fixedVersion": "3.0.2", "title": "OpenSSL issue", "primaryLink": "https://example.test/cve-2" },
                    { "vulnerabilityID": "CVE-2026-0001", "severity": "CRITICAL", "resource": "glibc", "installedVersion": "2.39", "fixedVersion": "", "title": "glibc issue", "primaryLink": "https://example.test/cve-1" }
                ]
            }
        }))
        .unwrap();

        let image = parse_vulnerability_report(&report).expect("report parses");
        assert_eq!(image.namespace, "team-a");
        assert_eq!(image.workload_kind, "ReplicaSet");
        assert_eq!(image.workload_name, "api-7d9c");
        assert_eq!(image.container, "api");
        assert_eq!(image.image, "library/api:1.4.2");
        assert_eq!(image.digest, "sha256:abcdef");
        assert_eq!(image.counts.critical, 1);
        assert_eq!(image.counts.high, 1);
        assert_eq!(image.counts.fixed, 1);
        assert_eq!(image.vulnerabilities[0].id, "CVE-2026-0001");
        assert_eq!(image.vulnerabilities[0].severity, "critical");
        assert_eq!(image.vulnerabilities[1].id, "CVE-2026-0002");
    }

    #[test]
    fn counts_vulnerabilities_when_summary_is_missing() {
        let report: DynamicObject = serde_json::from_value(json!({
            "apiVersion": "aquasecurity.github.io/v1alpha1",
            "kind": "VulnerabilityReport",
            "metadata": { "name": "standalone-report", "namespace": "default" },
            "report": {
                "artifact": { "repository": "nginx", "tag": "latest" },
                "vulnerabilities": [
                    { "vulnerabilityID": "CVE-1", "severity": "MEDIUM", "resource": "pkg", "installedVersion": "1", "fixedVersion": "2" },
                    { "vulnerabilityID": "CVE-2", "severity": "LOW", "resource": "pkg2", "installedVersion": "1" }
                ]
            }
        }))
        .unwrap();
        let image = parse_vulnerability_report(&report).unwrap();
        assert_eq!(image.counts.medium, 1);
        assert_eq!(image.counts.low, 1);
        assert_eq!(image.counts.fixed, 1);
        assert_eq!(image.workload_kind, "Workload");
        assert_eq!(image.workload_name, "standalone-report");
    }

    #[test]
    fn parses_failed_checks_from_trivy_audit_reports() {
        let report: DynamicObject = serde_json::from_value(json!({
            "apiVersion": "aquasecurity.github.io/v1alpha1",
            "kind": "ConfigAuditReport",
            "metadata": {
                "name": "replicaset-api-report",
                "namespace": "default",
                "labels": { "trivy-operator.resource.kind": "ReplicaSet", "trivy-operator.resource.name": "api-7d9c" }
            },
            "report": {
                "checks": [
                    { "checkID": "KSV001", "title": "Privileged container", "severity": "HIGH", "success": false, "messages": ["Container api should not be privileged"], "remediation": "Drop privileged." },
                    { "checkID": "KSV002", "title": "Passing check", "severity": "LOW", "success": true }
                ]
            }
        }))
        .unwrap();
        let mut checks = Vec::new();
        parse_audit_report(&report, "config", "Workload", &mut checks);
        assert_eq!(checks.len(), 1);
        assert_eq!(checks[0].check_id, "KSV001");
        assert_eq!(checks[0].severity, "high");
        assert_eq!(checks[0].kind, "ReplicaSet");
        assert_eq!(checks[0].name, "api-7d9c");
        assert!(checks[0].message.contains("should not be privileged"));
    }

    #[test]
    fn flags_privileged_hostpath_root_escalation_and_unpinned_images() {
        let spec: PodSpec = serde_json::from_value(json!({
            "hostNetwork": true,
            "volumes": [{ "name": "host", "hostPath": { "path": "/var/run/docker.sock" } }],
            "containers": [{
                "name": "api",
                "image": "registry.example/api:latest",
                "securityContext": {
                    "privileged": true,
                    "allowPrivilegeEscalation": true,
                    "runAsUser": 0,
                    "capabilities": { "add": ["SYS_ADMIN"] }
                }
            }, {
                "name": "ok",
                "image": "registry.example/worker:1.2.3@sha256:abc",
                "securityContext": {
                    "runAsNonRoot": true,
                    "allowPrivilegeEscalation": false
                }
            }]
        }))
        .unwrap();
        let mut findings = Vec::new();
        scan_pod_spec("Deployment", "default", "api", &spec, &mut findings);
        let ids: Vec<&str> = findings.iter().map(|item| item.id.as_str()).collect();
        assert!(ids.contains(&"workload:Deployment:default/api:hostnetwork"));
        assert!(ids.contains(&"workload:Deployment:default/api:hostpath:host"));
        assert!(ids.contains(&"workload:Deployment:default/api/api:privileged"));
        assert!(ids.contains(&"workload:Deployment:default/api/api:capabilities"));
        assert!(ids.contains(&"workload:Deployment:default/api/api:root"));
        assert!(ids.contains(&"workload:Deployment:default/api/api:escalation"));
        assert!(ids.contains(&"workload:Deployment:default/api/api:image-tag"));
        // The well-configured container produces no findings.
        assert!(!ids.iter().any(|id| id.contains("/ok:")));
    }

    #[test]
    fn flags_risky_rbac_rules_and_bindings() {
        let rules: Vec<PolicyRule> = serde_json::from_value(json!([
            { "verbs": ["*"], "resources": ["*"], "apiGroups": ["*"] },
            { "verbs": ["create"], "resources": ["pods/exec"] },
            { "verbs": ["get", "list"], "resources": ["secrets"] },
            { "verbs": ["create"], "resources": ["clusterrolebindings"] }
        ]))
        .unwrap();
        let mut findings = Vec::new();
        scan_rules(&rules, "ClusterRole", "", "danger", &mut findings);
        let ids: Vec<&str> = findings.iter().map(|item| item.id.as_str()).collect();
        assert!(ids.contains(&"rbac:clusterrole:danger:wildcard"));
        assert!(ids.contains(&"rbac:clusterrole:danger:exec"));
        assert!(ids.contains(&"rbac:clusterrole:danger:secrets"));
        assert!(ids.contains(&"rbac:clusterrole:danger:rbac-write"));

        let subjects: Vec<Subject> = serde_json::from_value(json!([
            { "kind": "Group", "name": "system:authenticated", "apiGroup": "rbac.authorization.k8s.io" },
            { "kind": "User", "name": "alice" }
        ]))
        .unwrap();
        let mut binding_findings = Vec::new();
        scan_binding(
            "ClusterRoleBinding",
            "",
            "admins",
            "ClusterRole",
            "cluster-admin",
            &subjects,
            &mut binding_findings,
        );
        let ids: Vec<&str> = binding_findings
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        assert!(ids.contains(&"rbac:clusterrolebinding:admins:cluster-admin"));
        assert!(ids.contains(&"rbac:clusterrolebinding:admins:broad-subject"));
        assert!(binding_findings
            .iter()
            .any(|item| item.detail.contains("system:authenticated")));
    }

    #[test]
    fn severity_ranking_puts_critical_first() {
        assert!(severity_rank("critical") < severity_rank("high"));
        assert!(severity_rank("high") < severity_rank("medium"));
        assert!(severity_rank("medium") < severity_rank("low"));
        assert!(severity_rank("low") < severity_rank("unknown"));
    }
}
