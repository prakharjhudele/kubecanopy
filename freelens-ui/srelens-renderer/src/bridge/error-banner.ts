// Visible error banner for failed cluster/kubeconfig requests. Freelens's
// KubeObjectStore logs load failures to the console and leaves the view on a
// spinner, which reads as a blank cluster screen in a release build without
// devtools. Showing the Kubernetes/bridge error text in the page makes the
// actual cause visible (and copyable for a bug report).

export interface BridgeErrorAction {
  label: string;
  run: () => void | Promise<void>;
}

export interface BridgeErrorEntry {
  key: string;
  title: string;
  detail: string;
  count: number;
  action?: BridgeErrorAction;
}

const errors: BridgeErrorEntry[] = [];

// Exposed for diagnostics/tests (both the root frame and cluster iframes).
if (typeof globalThis !== "undefined") {
  (globalThis as { __KUBECANOPY_BRIDGE_ERRORS__?: BridgeErrorEntry[] }).__KUBECANOPY_BRIDGE_ERRORS__ = errors;
}

function bannerParent(): HTMLElement | undefined {
  if (typeof document === "undefined") return undefined;
  return document.body ?? document.documentElement ?? undefined;
}

function button(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.style.cssText =
    "appearance:none;background:transparent;border:1px solid #f87171;color:#fecaca;border-radius:4px;" +
    "font:inherit;font-size:11px;line-height:1;padding:4px 6px;cursor:pointer;white-space:nowrap;";
  button.addEventListener("click", onClick);
  return button;
}

function render(): void {
  const parent = bannerParent();
  if (!parent) return;

  let banner = parent.querySelector<HTMLElement>('[data-testid="bridge-error-banner"]');

  if (errors.length === 0) {
    banner?.remove();
    return;
  }

  if (!banner) {
    banner = document.createElement("div");
    banner.setAttribute("data-testid", "bridge-error-banner");
    banner.setAttribute("role", "alert");
    banner.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;box-sizing:border-box;" +
      "width:min(560px,calc(100vw - 32px));max-height:45vh;overflow:auto;" +
      "background:#2a1012;color:#fee2e2;border:1px solid #b91c1c;border-radius:8px;" +
      "box-shadow:0 10px 30px rgba(0,0,0,.45);padding:10px 12px;" +
      "font:12px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;text-align:left;";
    parent.appendChild(banner);
  }

  banner.replaceChildren();

  const header = document.createElement("div");
  header.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:6px;";
  const heading = document.createElement("strong");
  heading.textContent = "Cluster request failed";
  const actions = document.createElement("span");
  actions.style.cssText = "display:flex;gap:6px;";

  const copy = button("Copy", "Copy error details", () => {
    const text = errors.map((entry) => entry.title + "\n" + entry.detail).join("\n\n");
    void globalThis.navigator?.clipboard?.writeText(text).catch(() => undefined);
  });
  copy.setAttribute("data-testid", "bridge-error-copy");
  const dismiss = button("Dismiss", "Dismiss error", () => {
    errors.length = 0;
    render();
  });
  dismiss.setAttribute("data-testid", "bridge-error-dismiss");
  actions.append(copy, dismiss);
  header.append(heading, actions);
  banner.appendChild(header);

  for (const entry of errors) {
    const row = document.createElement("div");
    row.style.cssText = "margin-top:6px;";
    const title = document.createElement("div");
    title.style.cssText = "font-weight:600;word-break:break-word;";
    title.textContent = entry.title + (entry.count > 1 ? " (x" + entry.count + ")" : "");
    const detail = document.createElement("div");
    detail.style.cssText = "color:#fecaca;white-space:pre-wrap;word-break:break-word;user-select:text;";
    detail.textContent = entry.detail;
    row.append(title, detail);

    if (entry.action) {
      const action = entry.action;
      const actionButton = button(action.label, action.label, () => {
        actionButton.disabled = true;
        actionButton.style.opacity = "0.6";
        Promise.resolve(action.run()).catch((error) => {
          console.error("[bridge] error action failed", error);
          actionButton.disabled = false;
          actionButton.style.opacity = "1";
        });
      });
      actionButton.setAttribute("data-testid", "bridge-error-action");
      actionButton.style.marginTop = "6px";
      actionButton.style.fontWeight = "600";
      actionButton.style.background = "#7f1d1d";
      actionButton.style.color = "#fff";
      actionButton.style.borderColor = "#fca5a5";
      row.appendChild(actionButton);
    }

    banner.appendChild(row);
  }
}

export function reportBridgeError(title: string, detail: string, action?: BridgeErrorAction): void {
  if (typeof document === "undefined") return;
  const key = title + "\n" + detail;
  const existing = errors.find((entry) => entry.key === key);

  if (existing) {
    existing.count += 1;
    if (action) existing.action = action;
  } else {
    errors.push({ key, title, detail, count: 1, action });
    while (errors.length > 3) errors.shift();
  }

  render();
}

export function clearBridgeErrors(): void {
  errors.length = 0;
  if (typeof document !== "undefined") {
    document.querySelector('[data-testid="bridge-error-banner"]')?.remove();
  }
}

export function currentBridgeErrors(): BridgeErrorEntry[] {
  return errors.map((entry) => ({ ...entry }));
}
