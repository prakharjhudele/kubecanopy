//! Tauri bridge for the Freelens renderer (srelens-freelens fork).
//!
//! The Freelens UI reaches a cluster through the Kubernetes REST API shape
//! (KubeJsonApi), which in Freelens was answered by freelens-proxy inside the
//! Electron main process. These commands answer the same requests from the
//! srelens backend: read-only GETs, watches and pod log follow streams through
//! the shared ClientCache (the same kubeconfig credentials every capability
//! uses).
//!
//! Writes are deliberately not proxied here: the renderer bridge translates
//! KubeApi mutations into srelens capabilities (src/bridge/mutations.ts) so
//! they stay audited and confirmation-gated. This module also carries the
//! read-only Prometheus range-query command and the local helm CLI helpers
//! used by the renderer's /api/* proxy routes.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures::{AsyncBufReadExt, StreamExt};
use http::Request;
use kube::api::{Api, ApiResource, DynamicObject, LogParams, WatchEvent, WatchParams};
use serde_json::{json, Value};
use srelens_kube::client_cache::ClientCache;
use srelens_kube::connect::request_timeout;
use srelens_kube::helm_cli::run_helm_local;
use srelens_kube::k8s_openapi::api::core::v1::Pod;
use tauri::ipc::Channel;
use tauri::State;

/// One answer in the shape the renderer's fetch bridge turns into a Response.
#[derive(Debug, serde::Serialize)]
pub struct KubeResponse {
    status: u16,
    body: Value,
}

/// Raw JSON answer for bridge GETs. Keeping the API server's JSON as text
/// avoids parsing it into a Value in Rust and re-serialising it in the
/// renderer; the renderer's JSON parser is the only one that runs.
#[derive(Debug, serde::Serialize)]
pub struct KubeTextResponse {
    status: u16,
    body: String,
}

/// Running watch and log-follow tasks, keyed by the channel id the renderer
/// chose, so a cancelled fetch stream can stop what it started.
#[derive(Default)]
pub struct WatchTasks {
    tasks: Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
}

impl WatchTasks {
    fn insert(&self, channel: String, handle: tauri::async_runtime::JoinHandle<()>) {
        let previous = self.tasks.lock().unwrap().insert(channel, handle);
        if let Some(previous) = previous {
            previous.abort();
        }
    }

    fn stop(&self, channel: &str) {
        if let Some(handle) = self.tasks.lock().unwrap().remove(channel) {
            handle.abort();
        }
    }
}

fn failure(status: u16, message: &str, reason: &str) -> KubeResponse {
    KubeResponse {
        status,
        body: json!({
            "kind": "Status",
            "apiVersion": "v1",
            "metadata": {},
            "status": "Failure",
            "message": message,
            "reason": reason,
            "code": status,
        }),
    }
}

fn failure_text(status: u16, message: &str, reason: &str) -> KubeTextResponse {
    KubeTextResponse {
        status,
        body: json!({
            "kind": "Status",
            "apiVersion": "v1",
            "metadata": {},
            "status": "Failure",
            "message": message,
            "reason": reason,
            "code": status,
        })
        .to_string(),
    }
}

fn kube_error_response(error: kube::Error) -> Result<KubeResponse, String> {
    match error {
        kube::Error::Api(response) => Ok(KubeResponse {
            status: response.code,
            body: json!({
                "kind": "Status",
                "apiVersion": "v1",
                "metadata": {},
                "status": "Failure",
                "message": response.message,
                "reason": response.reason,
                "code": response.code,
            }),
        }),
        other => Err(srelens_kube::error_chain(&other)),
    }
}

fn kube_error_text_response(error: kube::Error) -> Result<KubeTextResponse, String> {
    match error {
        kube::Error::Api(response) => Ok(KubeTextResponse {
            status: response.code,
            body: json!({
                "kind": "Status",
                "apiVersion": "v1",
                "metadata": {},
                "status": "Failure",
                "message": response.message,
                "reason": response.reason,
                "code": response.code,
            })
            .to_string(),
        }),
        other => Err(srelens_kube::error_chain(&other)),
    }
}

/// Only Kubernetes API paths below /api or /apis may be requested; anything
/// else (absolute URLs, traversal, control characters) is refused.
fn validate_api_path(path: &str) -> Result<(), String> {
    let pathname = path.split('?').next().unwrap_or(path);
    let allowed = pathname.starts_with("/api/") || pathname.starts_with("/apis/");

    if !allowed {
        return Err(format!("not a Kubernetes API path: {path}"));
    }
    if path.contains("..")
        || path.contains("://")
        || path.contains('\\')
        || path.contains('\n')
        || path.contains('\r')
    {
        return Err("invalid characters in API path".to_string());
    }
    Ok(())
}

/// Freelens's main-process k8s requests default to a 30 s timeout; the srelens
/// capability budget defaults to 8 s and is meant for single-call tools. Use at
/// least the Freelens budget for the bridge's reads so a slow cluster's list
/// is not cut off before it answers.
fn bridge_read_timeout() -> std::time::Duration {
    request_timeout().max(std::time::Duration::from_secs(30))
}

/// Opt-in TLS-verification bypass for one cluster context, toggled from the
/// bridge error banner when the user accepts connecting despite a certificate
/// verification error (the preference is persisted by the renderer).
#[tauri::command]
pub async fn freelens_set_tls_insecure(
    context: String,
    insecure: bool,
    cache: State<'_, Arc<ClientCache>>,
) -> Result<(), String> {
    srelens_kube::connect::set_tls_insecure(&context, insecure);
    // A cached client keeps the TLS settings it was built with. Drop this
    // context's client/discovery so an automatic fallback (or re-enabling
    // verification) takes effect on the very next request without a reload.
    cache.invalidate(&context).await;
    Ok(())
}

/// Reads one Kubernetes API path (list or single object) with the srelens
/// client cache. Read-only: anything with side effects is refused.
#[tauri::command]
pub async fn freelens_kube_get(
    context: String,
    path: String,
    cache: State<'_, Arc<ClientCache>>,
) -> Result<KubeTextResponse, String> {
    validate_api_path(&path)?;

    let pathname = path.split('?').next().unwrap_or(&path);
    let query = path.split_once('?').map(|(_, q)| q).unwrap_or("");
    let wants_watch = query.split('&').any(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        key == "watch" && !matches!(value, "" | "false" | "0")
    });

    if wants_watch {
        return Ok(failure_text(
            400,
            "watch requests are served by freelens_kube_watch",
            "BadRequest",
        ));
    }

    let client = cache.get(&context).await?;

    // Logs are fetched through the pod logs capability wrapper on the JS side;
    // a bare path that ends in /log is still safe to fetch as JSON here only
    // when it is not a log stream, so leave /log paths to the dedicated command.
    if pathname.ends_with("/log") {
        return Ok(failure_text(
            400,
            "pod logs are served by k8s.podLogs / freelens_kube_logs",
            "BadRequest",
        ));
    }

    let request = Request::get(&path)
        .body(Vec::new())
        .map_err(|e| format!("invalid request path: {e}"))?;

    match tokio::time::timeout(bridge_read_timeout(), client.request_text(request)).await {
        Ok(Ok(body)) => Ok(KubeTextResponse { status: 200, body }),
        Ok(Err(error)) => kube_error_text_response(error),
        Err(_) => Ok(failure_text(
            504,
            "the cluster did not answer in time",
            "Timeout",
        )),
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                match (hi, lo) {
                    (Some(hi), Some(lo)) => {
                        out.push((hi * 16 + lo) as u8);
                        i += 3;
                    }
                    _ => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The pieces of a watch/list URL the generic object watcher needs.
#[derive(Debug, PartialEq)]
struct WatchTarget {
    group: String,
    version: String,
    namespace: Option<String>,
    plural: String,
    label_selector: Option<String>,
    field_selector: Option<String>,
    /// The list's resourceVersion. Resuming a watch from it makes Kubernetes
    /// send only changes after the list instead of replaying the collection.
    resource_version: Option<String>,
}

fn parse_watch_target(path: &str) -> Result<WatchTarget, String> {
    let (pathname, query) = match path.split_once('?') {
        Some((pathname, query)) => (pathname, Some(query)),
        None => (path, None),
    };
    let segments: Vec<&str> = pathname.trim_matches('/').split('/').collect();

    // Core:   api/v1/[namespaces/<ns>/]<plural>
    // Groups: apis/<group>/<version>/[namespaces/<ns>/]<plural>
    let (group, version, rest) = if segments.first() == Some(&"api") && segments.len() >= 3 {
        (String::new(), segments[1].to_string(), &segments[2..])
    } else if segments.first() == Some(&"apis") && segments.len() >= 4 {
        (
            segments[1].to_string(),
            segments[2].to_string(),
            &segments[3..],
        )
    } else {
        return Err(format!("not a watchable Kubernetes API path: {pathname}"));
    };

    let (namespace, plural) = match rest {
        [namespaces, ns, plural] if *namespaces == "namespaces" => {
            (Some((*ns).to_string()), (*plural).to_string())
        }
        [plural] => (None, (*plural).to_string()),
        _ => return Err(format!("unsupported watch path: {pathname}")),
    };

    if plural.is_empty() || plural.contains('/') {
        return Err(format!("unsupported watch path: {pathname}"));
    }

    let mut label_selector = None;
    let mut field_selector = None;
    let mut resource_version = None;

    if let Some(query) = query {
        for pair in query.split('&') {
            let (raw_key, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
            let key = percent_decode(raw_key);
            let value = percent_decode(raw_value);
            match key.as_str() {
                "labelSelector" if !value.is_empty() => label_selector = Some(value),
                "fieldSelector" if !value.is_empty() => field_selector = Some(value),
                "resourceVersion" if !value.is_empty() => resource_version = Some(value),
                _ => {}
            }
        }
    }

    Ok(WatchTarget {
        group,
        version,
        namespace,
        plural,
        label_selector,
        field_selector,
        resource_version,
    })
}

fn api_resource(group: &str, version: &str, plural: &str) -> ApiResource {
    ApiResource {
        group: group.to_string(),
        version: version.to_string(),
        api_version: if group.is_empty() {
            version.to_string()
        } else {
            format!("{group}/{version}")
        },
        kind: String::new(),
        plural: plural.to_string(),
    }
}

/// One watch event as the raw NDJSON line the renderer's KubeApi parses.
/// The "D" prefix distinguishes data lines from "E<message>" stream errors
/// and "C" clean ends in the bridge's string frame protocol.
fn watch_line(event: &WatchEvent<DynamicObject>) -> Result<String, String> {
    serde_json::to_string(event)
        .map(|line| format!("D{line}"))
        .map_err(|error| format!("could not encode watch event: {error}"))
}

fn watch_event_resource_version(event: &WatchEvent<DynamicObject>) -> Option<String> {
    match event {
        WatchEvent::Added(object) | WatchEvent::Modified(object) | WatchEvent::Deleted(object) => {
            object.metadata.resource_version.clone()
        }
        WatchEvent::Bookmark(bookmark) => Some(bookmark.metadata.resource_version.clone()),
        WatchEvent::Error(_) => None,
    }
}

/// Streams watch events for any Kubernetes resource as raw NDJSON lines on
/// the channel ("D" + `{"type": "ADDED"|"MODIFIED"|"DELETED"|"BOOKMARK",
/// "object": …}`), a terminal Kubernetes ERROR event followed by "C", or
/// "E<message>" when the watch cannot be read. The stream resumes from the
/// list's resourceVersion instead of listing the collection a second time.
#[tauri::command]
pub async fn freelens_kube_watch(
    context: String,
    path: String,
    channel: String,
    on_event: Channel<String>,
    cache: State<'_, Arc<ClientCache>>,
    tasks: State<'_, WatchTasks>,
) -> Result<String, String> {
    validate_api_path(&path)?;
    let target = parse_watch_target(&path)?;
    let client = cache.get(&context).await?;
    let resource = api_resource(&target.group, &target.version, &target.plural);
    let api: Api<DynamicObject> = match target.namespace.as_deref() {
        Some(namespace) => Api::namespaced_with(client, namespace, &resource),
        None => Api::all_with(client, &resource),
    };

    let mut watch_params = WatchParams::default();
    // Freelens's KubeApi does not request bookmarks, and its store logs a
    // missing-uid warning for every bookmark event; keep the same wire shape.
    watch_params.bookmarks = false;
    watch_params.label_selector = target.label_selector;
    watch_params.field_selector = target.field_selector;
    // The renderer passes the resourceVersion from the list it already loaded.
    // Watching from it gives only subsequent changes; without one, start from
    // "0" so the server sends current state like a fresh list-watch would.
    let start_version = target
        .resource_version
        .filter(|version| !version.is_empty())
        .unwrap_or_else(|| "0".to_string());

    let handle = tauri::async_runtime::spawn(async move {
        let mut resource_version = start_version;

        loop {
            let mut stream = match api.watch(&watch_params, &resource_version).await {
                Ok(stream) => Box::pin(stream),
                Err(kube::Error::Api(status)) => {
                    let event = WatchEvent::<DynamicObject>::Error(status);
                    if let Ok(line) = watch_line(&event) {
                        let _ = on_event.send(line);
                    }
                    let _ = on_event.send("C".to_string());
                    break;
                }
                Err(error) => {
                    let _ = on_event.send(format!("E{}", srelens_kube::error_chain(&error)));
                    break;
                }
            };

            let mut stop = false;

            while let Some(item) = stream.next().await {
                match item {
                    Ok(event) => {
                        if let Some(next_version) = watch_event_resource_version(&event) {
                            if !next_version.is_empty() {
                                resource_version = next_version;
                            }
                        }

                        let is_error = matches!(event, WatchEvent::Error(_));

                        match watch_line(&event) {
                            Ok(line) => {
                                if on_event.send(line).is_err() {
                                    return;
                                }
                            }
                            Err(message) => {
                                let _ = on_event.send(format!("E{message}"));
                                stop = true;
                                break;
                            }
                        }

                        if is_error {
                            let _ = on_event.send("C".to_string());
                            stop = true;
                            break;
                        }
                    }
                    Err(error) => {
                        let _ = on_event.send(format!("E{}", srelens_kube::error_chain(&error)));
                        stop = true;
                        break;
                    }
                }
            }

            if stop {
                break;
            }

            // The API server closes a watch after its timeout (or a proxy
            // cuts an idle stream). Resume from the last seen version; the
            // renderer's list state stays untouched because only changes
            // after that version are sent.
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
    });

    tasks.insert(channel.clone(), handle);
    Ok(channel)
}

/// Stops a watch started by `freelens_kube_watch`.
#[tauri::command]
pub fn freelens_kube_watch_stop(
    channel: String,
    tasks: State<'_, WatchTasks>,
) -> Result<(), String> {
    tasks.stop(&channel);
    Ok(())
}

/// The non-follow answer of a pod log read: status 200 with the log text, or
/// the Kubernetes status code with the API server's message.
#[derive(Debug, serde::Serialize)]
pub struct PodLogsResponse {
    status: u16,
    text: String,
}

/// Reads a pod's logs once (tailLines / sinceSeconds / sinceTime / previous /
/// timestamps), as the Kubernetes log endpoint returns them.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn freelens_pod_logs(
    context: String,
    namespace: String,
    pod: String,
    container: Option<String>,
    previous: Option<bool>,
    timestamps: Option<bool>,
    tail_lines: Option<i64>,
    since_seconds: Option<i64>,
    since_time: Option<String>,
    cache: State<'_, Arc<ClientCache>>,
) -> Result<PodLogsResponse, String> {
    let client = cache.get(&context).await?;
    let api: Api<Pod> = Api::namespaced(client, &namespace);
    let params = LogParams {
        container,
        previous: previous.unwrap_or(false),
        timestamps: timestamps.unwrap_or(false),
        tail_lines,
        since_seconds,
        since_time: since_time.and_then(|value| value.parse().ok()),
        follow: false,
        ..LogParams::default()
    };

    match api.logs(&pod, &params).await {
        Ok(text) => Ok(PodLogsResponse { status: 200, text }),
        Err(kube::Error::Api(response)) => Ok(PodLogsResponse {
            status: response.code,
            text: response.message,
        }),
        Err(other) => Err(srelens_kube::error_chain(&other)),
    }
}

/// Follows a pod's logs and streams raw text chunks on the channel as
/// `{"kind": "chunk", "text": …}`, ending with `{"kind": "end"}` or
/// `{"kind": "error", "message": …}`.
#[tauri::command]
pub async fn freelens_kube_logs(
    context: String,
    namespace: String,
    pod: String,
    channel: String,
    container: Option<String>,
    previous: Option<bool>,
    timestamps: Option<bool>,
    tail_lines: Option<i64>,
    since_seconds: Option<i64>,
    since_time: Option<String>,
    on_event: Channel<Value>,
    cache: State<'_, Arc<ClientCache>>,
    tasks: State<'_, WatchTasks>,
) -> Result<String, String> {
    let client = cache.get(&context).await?;
    let api: Api<Pod> = Api::namespaced(client, &namespace);
    let params = LogParams {
        container,
        previous: previous.unwrap_or(false),
        timestamps: timestamps.unwrap_or(false),
        tail_lines,
        since_seconds,
        since_time: since_time.and_then(|value| value.parse().ok()),
        follow: true,
        ..LogParams::default()
    };

    let stream = api
        .log_stream(&pod, &params)
        .await
        .map_err(|e| srelens_kube::error_chain(&e))?;

    let handle = tauri::async_runtime::spawn(async move {
        // kube's log stream is a futures AsyncBufRead; read what the API
        // server has flushed so far and pass it on as soon as it arrives.
        let mut stream: std::pin::Pin<Box<dyn futures::AsyncBufRead + Send>> = Box::pin(stream);

        loop {
            match stream.fill_buf().await {
                Ok([]) => {
                    let _ = on_event.send(json!({ "kind": "end" }));
                    break;
                }
                Ok(chunk) => {
                    let text = String::from_utf8_lossy(chunk).into_owned();
                    let used = chunk.len();
                    stream.consume_unpin(used);
                    if on_event
                        .send(json!({ "kind": "chunk", "text": text }))
                        .is_err()
                    {
                        break;
                    }
                }
                Err(error) => {
                    let _ = on_event.send(json!({
                        "kind": "error",
                        "message": srelens_kube::error_chain(&error)
                    }));
                    break;
                }
            }
        }
    });

    tasks.insert(channel.clone(), handle);
    Ok(channel)
}

/// Stops a log follow started by `freelens_kube_logs`.
#[tauri::command]
pub fn freelens_kube_logs_stop(
    channel: String,
    tasks: State<'_, WatchTasks>,
) -> Result<(), String> {
    tasks.stop(&channel);
    Ok(())
}

/// Percent-encode a query-string value (RFC 3986 unreserved characters pass
/// through). Hand-rolled for the same reason as srelens' own helper: PromQL
/// is full of braces, quotes and plus signs that form encoding would mangle.
fn encode_query_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len() * 2);
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn valid_k8s_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 253
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// The API server path that proxies a Prometheus range query to a Service.
/// Mirrors srelens' instant-query path, adding the range query endpoint and
/// its start/end/step parameters.
fn prometheus_range_path(
    namespace: &str,
    service: &str,
    port: u16,
    query: &str,
    start: &str,
    end: &str,
    step: &str,
) -> Result<String, String> {
    if !valid_k8s_segment(namespace) {
        return Err(format!("invalid namespace: {namespace}"));
    }
    if !valid_k8s_segment(service) {
        return Err(format!("invalid service name: {service}"));
    }
    if port == 0 {
        return Err("invalid service port: 0".to_string());
    }
    if start.is_empty() || end.is_empty() || step.is_empty() {
        return Err("start, end and step are required".to_string());
    }
    Ok(format!(
        "/api/v1/namespaces/{namespace}/services/{service}:{port}/proxy/api/v1/query_range?query={}&start={}&end={}&step={}",
        encode_query_value(query),
        encode_query_value(start),
        encode_query_value(end),
        encode_query_value(step),
    ))
}

/// Prometheus range query through the Kubernetes API server's Service proxy,
/// answered with Prometheus' own JSON (matrix) response. The Service to ask is
/// discovered with the `k8s.prometheusDiscover` capability on the renderer
/// side; this command only carries the query over the shared ClientCache.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn freelens_prometheus_range(
    context: String,
    namespace: String,
    service: String,
    port: u16,
    query: String,
    start: String,
    end: String,
    step: String,
    cache: State<'_, Arc<ClientCache>>,
) -> Result<KubeResponse, String> {
    let path = prometheus_range_path(&namespace, &service, port, &query, &start, &end, &step)?;
    let client = cache.get(&context).await?;
    let request = Request::get(&path)
        .body(Vec::new())
        .map_err(|e| format!("invalid metrics request path: {e}"))?;

    match tokio::time::timeout(bridge_read_timeout(), client.request::<Value>(request)).await {
        Ok(Ok(body)) => Ok(KubeResponse { status: 200, body }),
        Ok(Err(error)) => kube_error_response(error),
        Err(_) => Ok(failure(
            504,
            "the metrics backend did not answer in time",
            "Timeout",
        )),
    }
}

fn reject_flag_like(label: &str, value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err(format!("{label} must not be empty"));
    }
    if value.starts_with('-') {
        return Err(format!(
            "invalid {label} '{value}': must not start with '-'"
        ));
    }
    Ok(())
}

#[derive(Debug, serde::Deserialize)]
struct HelmSearchEntry {
    name: String,
    version: String,
    #[serde(default)]
    app_version: String,
    #[serde(default)]
    description: String,
}

/// Group `helm search repo --versions -o json` entries into Freelens' chart
/// cache shape: `{ repo: { chart: [rawChart, ...] } }`.
fn group_helm_search(output: &str) -> Result<Value, String> {
    let trimmed = output.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(json!({}));
    }
    let entries: Vec<HelmSearchEntry> = serde_json::from_str(trimmed)
        .map_err(|e| format!("helm search returned invalid JSON: {e}"))?;
    let mut grouped: serde_json::Map<String, Value> = serde_json::Map::new();
    for entry in entries {
        let Some((repo, chart)) = entry.name.split_once('/') else {
            continue;
        };
        if repo.is_empty() || chart.is_empty() {
            continue;
        }
        let raw = json!({
            "apiVersion": "v2",
            "name": chart,
            "version": entry.version,
            "repo": repo,
            // helm search repo carries no chart creation time; Freelens' chart
            // validator requires a non-empty string.
            "created": "1970-01-01T00:00:00Z",
            "appVersion": entry.app_version,
            "description": entry.description,
        });
        let repo_entry = grouped
            .entry(repo.to_string())
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        let Some(repo_map) = repo_entry.as_object_mut() else {
            continue;
        };
        let chart_entry = repo_map
            .entry(chart.to_string())
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Some(versions) = chart_entry.as_array_mut() {
            versions.push(raw);
        }
    }
    Ok(Value::Object(grouped))
}

/// Lists the local Helm chart repositories (`helm repo list -o json`).
#[tauri::command]
pub async fn freelens_helm_repo_list() -> Result<Value, String> {
    let args: Vec<String> = ["repo", "list", "--output", "json"]
        .into_iter()
        .map(str::to_string)
        .collect();
    let output = run_helm_local(&args).await?;
    let trimmed = output.trim();
    if trimmed.is_empty() {
        return Ok(json!([]));
    }
    let parsed: Value = serde_json::from_str(trimmed)
        .map_err(|e| format!("helm repo list returned invalid JSON: {e}"))?;
    let repos = match parsed {
        Value::Array(items) => Value::Array(items),
        Value::Object(mut map) => map.remove("repositories").unwrap_or_else(|| json!([])),
        _ => json!([]),
    };
    Ok(repos)
}

/// Every chart version available in the local Helm repositories, grouped as
/// `{ repo: { chart: [rawChart, ...] } }` for Freelens' Helm charts screens.
#[tauri::command]
pub async fn freelens_helm_repo_charts() -> Result<Value, String> {
    let args: Vec<String> = ["search", "repo", "--versions", "--output", "json"]
        .into_iter()
        .map(str::to_string)
        .collect();
    match run_helm_local(&args).await {
        Ok(output) => group_helm_search(&output),
        Err(error)
            if error.to_lowercase().contains("no repositories found")
                || error.to_lowercase().contains("no results found") =>
        {
            Ok(json!({}))
        }
        Err(error) => Err(error),
    }
}

/// `helm show values|readme <repo>/<chart> [--version <v>]` for a chart in a
/// configured repository. Returns the command's stdout as text.
#[tauri::command]
pub async fn freelens_helm_show(
    kind: String,
    chart: String,
    version: Option<String>,
) -> Result<String, String> {
    if kind != "values" && kind != "readme" {
        return Err(format!("unsupported helm show kind: {kind}"));
    }
    reject_flag_like("chart", &chart)?;
    if !chart.contains('/') {
        return Err(format!("chart must be repo/chart: {chart}"));
    }
    let mut args = vec!["show".to_string(), kind, chart];
    if let Some(version) = version.filter(|v| !v.is_empty()) {
        reject_flag_like("version", &version)?;
        args.push("--version".into());
        args.push(version);
    }
    run_helm_local(&args).await
}

/// Removes a chart repository from the local Helm configuration. There is no
/// srelens capability for this (it mutates the local helm config, not a
/// cluster); the command mirrors `helm repo remove`.
#[tauri::command]
pub async fn freelens_helm_repo_remove(name: String) -> Result<String, String> {
    reject_flag_like("repository name", &name)?;
    let args = vec!["repo".to_string(), "remove".to_string(), name];
    run_helm_local(&args).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_reads_use_at_least_freelens_thirty_second_budget() {
        assert!(bridge_read_timeout() >= std::time::Duration::from_secs(30));
    }

    #[test]
    fn api_paths_are_restricted_to_kubernetes_reads() {
        assert!(validate_api_path("/api/v1/namespaces/default/pods").is_ok());
        assert!(validate_api_path("/apis/apps/v1/deployments?limit=500").is_ok());
        assert!(validate_api_path("https://evil.example/api/v1/pods").is_err());
        assert!(validate_api_path("/api/../secrets").is_err());
        assert!(validate_api_path("/api/v1/pods\\..\\x").is_err());
        assert!(validate_api_path("/login").is_err());
    }

    #[test]
    fn watch_targets_parse_core_and_group_paths() {
        assert_eq!(
            parse_watch_target(
                "/api/v1/namespaces/default/pods?watch=true&labelSelector=app%3Dweb"
            )
            .unwrap(),
            WatchTarget {
                group: String::new(),
                version: "v1".into(),
                namespace: Some("default".into()),
                plural: "pods".into(),
                label_selector: Some("app=web".into()),
                field_selector: None,
                resource_version: None,
            }
        );
        assert_eq!(
            parse_watch_target(
                "/apis/apps/v1/deployments?watch=1&resourceVersion=12345&timeoutSeconds=600"
            )
            .unwrap(),
            WatchTarget {
                group: "apps".into(),
                version: "v1".into(),
                namespace: None,
                plural: "deployments".into(),
                label_selector: None,
                field_selector: None,
                resource_version: Some("12345".into()),
            }
        );
        assert_eq!(
            parse_watch_target("/api/v1/nodes?watch=true&fieldSelector=metadata.name%3Dnode-1")
                .unwrap()
                .field_selector,
            Some("metadata.name=node-1".into())
        );
        assert!(parse_watch_target("/apis/apps/v1/namespaces/default/deployments/web").is_err());
    }

    #[test]
    fn prometheus_range_path_encodes_query_and_rejects_bad_segments() {
        let path = prometheus_range_path(
            "monitoring",
            "kube-prometheus-stack-prometheus",
            9090,
            "sum(rate(container_cpu_usage_seconds_total{namespace=\"default\"}[5m])) by (pod)",
            "1700000000",
            "1700003600",
            "60",
        )
        .unwrap();
        assert!(path.starts_with("/api/v1/namespaces/monitoring/services/kube-prometheus-stack-prometheus:9090/proxy/api/v1/query_range?query="));
        assert!(path.contains("start=1700000000&end=1700003600&step=60"));
        assert!(path.contains("%7Bnamespace%3D%22default%22%7D"));
        assert!(prometheus_range_path("bad/ns", "svc", 9090, "up", "1", "2", "3").is_err());
        assert!(prometheus_range_path("ns", "svc", 0, "up", "1", "2", "3").is_err());
        assert!(prometheus_range_path("ns", "svc", 9090, "up", "", "2", "3").is_err());
    }

    #[test]
    fn helm_search_entries_group_by_repo_and_chart() {
        let grouped = group_helm_search(
            r#"[
                {"name":"bitnami/nginx","version":"15.0.0","app_version":"1.25.0","description":"web"},
                {"name":"bitnami/nginx","version":"14.0.0","app_version":"1.24.0","description":"web"},
                {"name":"bitnami/redis","version":"19.0.0","app_version":"7.2.0","description":"cache"},
                {"name":"malformed","version":"1.0.0"}
            ]"#,
        )
        .unwrap();
        assert_eq!(grouped["bitnami"]["nginx"].as_array().unwrap().len(), 2);
        assert_eq!(grouped["bitnami"]["nginx"][0]["version"], "15.0.0");
        assert_eq!(grouped["bitnami"]["nginx"][0]["appVersion"], "1.25.0");
        assert_eq!(grouped["bitnami"]["redis"][0]["repo"], "bitnami");
        assert!(grouped.get("malformed").is_none());
        assert_eq!(group_helm_search("").unwrap(), json!({}));
    }

    #[test]
    fn api_resource_builds_the_group_version() {
        let core = api_resource("", "v1", "pods");
        assert_eq!(core.api_version, "v1");
        let apps = api_resource("apps", "v1", "deployments");
        assert_eq!(apps.api_version, "apps/v1");
        assert_eq!(apps.plural, "deployments");
    }
}
