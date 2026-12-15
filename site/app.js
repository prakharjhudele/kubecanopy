const REPO = "prakharjhudele/kubecanopy";
const RELEASES_URL = `https://github.com/${REPO}/releases`;
const LATEST_URL = `${RELEASES_URL}/latest`;
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`;

const state = document.getElementById("release-state");
const cards = [...document.querySelectorAll(".download-card")];

function formatBytes(bytes) {
  if (!bytes || bytes < 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 || value >= 10 ? 0 : 1)} ${units[unit]}`;
}

function pickAsset(assets, patterns) {
  return assets.find((asset) => patterns.some((pattern) => pattern.test(asset.name)));
}

function setLinks(assets) {
  const map = {
    "macos-arm64": pickAsset(assets, [/aarch64.*\.dmg$/i, /arm64.*\.dmg$/i]),
    "macos-x64": pickAsset(assets, [/(?:x64|x86_64).*\.dmg$/i, /intel.*\.dmg$/i]),
    "windows-exe": pickAsset(assets, [/setup.*\.exe$/i, /\.exe$/i]),
    "windows-msi": pickAsset(assets, [/\.msi$/i]),
    "linux-appimage": pickAsset(assets, [/\.appimage$/i]),
    "linux-deb": pickAsset(assets, [/\.deb$/i]),
    "linux-rpm": pickAsset(assets, [/\.rpm$/i]),
  };

  for (const [key, asset] of Object.entries(map)) {
    if (!asset) continue;
    document.querySelectorAll(`[data-asset="${key}"]`).forEach((link) => {
      link.href = asset.browser_download_url;
      link.title = `${asset.name} (${formatBytes(asset.size)})`;
      link.setAttribute("download", "");
    });
  }
}

function showRelease(release) {
  if (!state) return;
  const published = release.published_at
    ? new Date(release.published_at).toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      })
    : "";
  state.textContent = `Latest release: ${release.tag_name}${published ? ` · ${published}` : ""}`;
  const notes = document.createElement("a");
  notes.href = release.html_url;
  notes.textContent = "Release notes";
  state.append(" · ", notes);
}

function showNoRelease() {
  if (!state) return;
  state.textContent = "No release published yet. ";
  const source = document.createElement("a");
  source.href = `https://github.com/${REPO}#run-from-source`;
  source.textContent = "Build from source";
  const watch = document.createElement("a");
  watch.href = `https://github.com/${REPO}`;
  watch.textContent = "watch the repository";
  state.append(source, " or ", watch, ".");
}

function showFallback() {
  if (!state) return;
  state.textContent = "Downloads are published on GitHub Releases. ";
  const releases = document.createElement("a");
  releases.href = RELEASES_URL;
  releases.textContent = "Browse releases";
  state.append(releases, ".");
}

async function loadRelease() {
  try {
    const response = await fetch(RELEASES_API, {
      headers: {
        Accept: "application/vnd.github+json",
      },
    });
    if (response.status === 404) {
      showNoRelease();
      return;
    }
    if (!response.ok) {
      throw new Error(`GitHub returned ${response.status}`);
    }
    const release = await response.json();
    const assets = Array.isArray(release.assets) ? release.assets : [];
    setLinks(assets);
    showRelease(release);
  } catch {
    showFallback();
  }
}

// Only one platform menu stays open, and Escape closes it.
cards.forEach((card) => {
  card.addEventListener("toggle", () => {
    if (card.open) {
      cards.forEach((other) => {
        if (other !== card) other.open = false;
      });
    }
  });
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    cards.forEach((card) => {
      card.open = false;
    });
  }
});

// Mark the obvious desktop platform; macOS users still choose their chip.
const userAgent = navigator.userAgent;
let platform = "linux";
if (/Mac|iPhone|iPad/.test(userAgent)) {
  platform = "macos";
} else if (/Win/.test(userAgent)) {
  platform = "windows";
}
const currentCard = document.querySelector(`.download-card[data-platform="${platform}"]`);
if (currentCard) {
  currentCard.classList.add("recommended");
  const label = currentCard.querySelector(".platform-copy small");
  if (label) label.textContent = `${label.textContent} · recommended`;
}

loadRelease();