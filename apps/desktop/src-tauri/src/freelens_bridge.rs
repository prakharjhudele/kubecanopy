//! Tauri bridge for the Freelens renderer (srelens-freelens fork).
//!
//! The Freelens UI reaches a cluster through the Kubernetes REST API shape
//! (KubeJsonApi), which in Freelens was answered by freelens-proxy inside the
//! Electron main process. These commands answer the same requests from the
//! srelens backend: read-only GETs, watches and pod log follow streams through
//! the shared ClientCache (the same kubeconfig credentials every capability
//! uses).
//!
//! Writes are deliberately not proxied here: mutations belong to srelens
//! capabilities so they stay audited and confirmation-gated. The renderer
//! bridge answers non-GET requests with "not bridged yet" (HTTP 501).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures::stream::BoxStream;
use futures::{AsyncBufReadExt, StreamExt};
use http::Request;
use kube::api::{Api, ApiResource, DynamicObject, LogParams};
use kube::runtime::watcher::{self, Config as WatcherConfig, Event};
use kube::runtime::WatchStreamExt;
use serde_json::{json, Value};
use srelens_kube::client_cache::ClientCache;
use srelens_kube::connect::request_timeout;
use srelens_kube::k8s_openapi::api::core::v1::Pod;
use tauri::ipc::Channel;
use tauri::State;

/// One answer in the shape the renderer's fetch bridge turns into a Response.
#[derive(Debug, serde::Serialize)]
pub struct KubeResponse {
    status: u16,
    body: Value,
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
        other => Err(other.to_string()),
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

/// Reads one Kubernetes API path (list or single object) with the srelens
/// client cache. Read-only: anything with side effects is refused.
#[tauri::command]
pub async fn freelens_kube_get(
    context: String,
    path: String,
    cache: State<'_, Arc<ClientCache>>,
) -> Result<KubeResponse, String> {
    validate_api_path(&path)?;

    let pathname = path.split('?').next().unwrap_or(&path);
    let query = path.split_once('?').map(|(_, q)| q).unwrap_or("");
    let wants_watch = query.split('&').any(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        key == "watch" && !matches!(value, "" | "false" | "0")
    });

    if wants_watch {
        return Ok(failure(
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
        return Ok(failure(
            400,
            "pod logs are served by k8s.podLogs / freelens_kube_logs",
            "BadRequest",
        ));
    }

    let request = Request::get(&path)
        .body(Vec::new())
        .map_err(|e| format!("invalid request path: {e}"))?;

    match tokio::time::timeout(request_timeout(), client.request::<Value>(request)).await {
        Ok(Ok(body)) => Ok(KubeResponse { status: 200, body }),
        Ok(Err(error)) => kube_error_response(error),
        Err(_) => Ok(failure(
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

    if let Some(query) = query {
        for pair in query.split('&') {
            let (raw_key, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
            let key = percent_decode(raw_key);
            let value = percent_decode(raw_value);
            match key.as_str() {
                "labelSelector" if !value.is_empty() => label_selector = Some(value),
                "fieldSelector" if !value.is_empty() => field_selector = Some(value),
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

/// Streams watch events for any Kubernetes resource as
/// `{"type": "ADDED"|"MODIFIED"|"DELETED", "object": …}` frames on the
/// channel. The stream ends with `{"type": "ERROR", "message": …}` when the
/// cluster watch fails; the Freelens store reconnects with its own backoff.
#[tauri::command]
pub async fn freelens_kube_watch(
    context: String,
    path: String,
    channel: String,
    on_event: Channel<Value>,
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

    let mut config = WatcherConfig::default();
    if let Some(selector) = target.label_selector.as_deref() {
        config = config.labels(selector);
    }
    if let Some(selector) = target.field_selector.as_deref() {
        config = config.fields(selector);
    }

    let handle = tauri::async_runtime::spawn(async move {
        let mut stream: BoxStream<'_, Result<Event<DynamicObject>, watcher::Error>> =
            watcher::watcher(api, config).default_backoff().boxed();

        while let Some(item) = stream.next().await {
            let frame = match item {
                Ok(Event::Init) | Ok(Event::InitDone) => continue,
                Ok(Event::InitApply(object)) => {
                    json!({ "type": "ADDED", "object": serde_json::to_value(&object).unwrap_or(Value::Null) })
                }
                Ok(Event::Apply(object)) => {
                    json!({ "type": "MODIFIED", "object": serde_json::to_value(&object).unwrap_or(Value::Null) })
                }
                Ok(Event::Delete(object)) => {
                    json!({ "type": "DELETED", "object": serde_json::to_value(&object).unwrap_or(Value::Null) })
                }
                Err(error) => {
                    let _ = on_event.send(json!({ "type": "ERROR", "message": error.to_string() }));
                    break;
                }
            };

            if on_event.send(frame).is_err() {
                break;
            }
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
        Err(other) => Err(other.to_string()),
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
        .map_err(|e| e.to_string())?;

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
                    let _ = on_event.send(json!({ "kind": "error", "message": error.to_string() }));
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

#[cfg(test)]
mod tests {
    use super::*;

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
            }
        );
        assert_eq!(
            parse_watch_target("/apis/apps/v1/deployments?watch=1").unwrap(),
            WatchTarget {
                group: "apps".into(),
                version: "v1".into(),
                namespace: None,
                plural: "deployments".into(),
                label_selector: None,
                field_selector: None,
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
    fn api_resource_builds_the_group_version() {
        let core = api_resource("", "v1", "pods");
        assert_eq!(core.api_version, "v1");
        let apps = api_resource("apps", "v1", "deployments");
        assert_eq!(apps.api_version, "apps/v1");
        assert_eq!(apps.plural, "deployments");
    }
}
