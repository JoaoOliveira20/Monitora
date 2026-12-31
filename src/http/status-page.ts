function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderStatusPageHtml(monitorName: string): string {
  const safeTitle = escapeHtml(monitorName);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle} — Service Status</title>
  <link rel="stylesheet" href="/assets/status.css">
</head>
<body>
  <div class="page-shell">
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true"></span>
        <div>
          <h1 class="brand-name" id="monitor-name">${safeTitle}</h1>
          <p class="brand-subtitle">Live Service Status &amp; Availability</p>
        </div>
      </div>
      <div class="topbar-actions">
        <span class="refresh-meta" id="last-updated" aria-live="polite">Loading status…</span>
        <button type="button" class="btn-refresh" id="refresh-button" aria-label="Refresh status now">
          Refresh
        </button>
      </div>
    </header>

    <div class="alert-banner hidden" id="error-banner" role="alert">
      <span id="error-banner-text">Unable to refresh status data.</span>
      <button type="button" class="btn-retry" id="retry-button">Try again</button>
    </div>

    <main id="main-content">
      <section class="hero-card status-unknown" id="hero-banner" aria-live="polite">
        <div class="hero-left">
          <span class="status-orb" id="hero-orb" aria-hidden="true"></span>
          <div>
            <p class="hero-eyebrow">System Health</p>
            <h2 class="hero-title" id="hero-title">Checking service availability…</h2>
          </div>
        </div>
        <div class="hero-stats" id="hero-stats">
          <div class="kpi-tile">
            <span class="kpi-label">24h Uptime</span>
            <strong class="kpi-value" id="kpi-24h">—</strong>
          </div>
          <div class="kpi-tile">
            <span class="kpi-label">7d Uptime</span>
            <strong class="kpi-value" id="kpi-7d">—</strong>
          </div>
          <div class="kpi-tile">
            <span class="kpi-label">30d Uptime</span>
            <strong class="kpi-value" id="kpi-30d">—</strong>
          </div>
          <div class="kpi-tile">
            <span class="kpi-label">Avg Latency</span>
            <strong class="kpi-value" id="kpi-latency">—</strong>
          </div>
        </div>
      </section>

      <section class="panel" aria-labelledby="services-heading">
        <div class="panel-header">
          <div>
            <h2 class="panel-title" id="services-heading">Monitored Services</h2>
            <p class="panel-subtitle">30-day daily availability history and real-time response metrics</p>
          </div>
          <div class="legend" aria-label="Status legend">
            <span class="legend-item"><span class="dot dot-operational"></span>Operational</span>
            <span class="legend-item"><span class="dot dot-degraded"></span>Degraded</span>
            <span class="legend-item"><span class="dot dot-outage"></span>Outage</span>
          </div>
        </div>
        <div class="services-list" id="services-list">
          <div class="skeleton-card"></div>
          <div class="skeleton-card"></div>
        </div>
      </section>

      <section class="panel" aria-labelledby="latency-heading">
        <div class="panel-header panel-header-wrap">
          <div>
            <h2 class="panel-title" id="latency-heading">Response Latency</h2>
            <p class="panel-subtitle" id="latency-subtitle">Select a service to inspect response time trends</p>
          </div>
          <div class="chart-controls">
            <label class="sr-only" for="service-select">Select service</label>
            <select id="service-select" class="control-select" aria-label="Select service for latency chart"></select>
            <div class="window-tabs" role="tablist" aria-label="Latency time range">
              <button type="button" class="window-tab active" data-hours="24" role="tab" aria-selected="true">24h</button>
              <button type="button" class="window-tab" data-hours="168" role="tab" aria-selected="false">7d</button>
              <button type="button" class="window-tab" data-hours="720" role="tab" aria-selected="false">30d</button>
            </div>
          </div>
        </div>
        <div class="latency-metrics" id="latency-metrics"></div>
        <div class="chart-container" id="chart-container">
          <p class="empty-state">Loading latency data…</p>
        </div>
      </section>

      <section class="panel" aria-labelledby="incidents-heading">
        <div class="panel-header">
          <div>
            <h2 class="panel-title" id="incidents-heading">Incident History</h2>
            <p class="panel-subtitle">Recent service disruptions and recovery timeline</p>
          </div>
        </div>
        <div class="incidents-list" id="incidents-list">
          <div class="skeleton-line"></div>
          <div class="skeleton-line"></div>
        </div>
      </section>
    </main>

    <footer class="footer">
      <span>Powered by <strong>Monitora</strong></span>
      <span>Auto-refreshes every 30 seconds</span>
    </footer>
  </div>
  <script src="/assets/status.js" defer></script>
</body>
</html>`;
}

export const STATUS_PAGE_CSS = `:root {
  --bg-page: #0a0f18;
  --bg-surface: #111827;
  --bg-surface-elevated: #172033;
  --border-subtle: rgba(148, 163, 184, 0.16);
  --border-strong: rgba(148, 163, 184, 0.3);
  --text-primary: #f1f5f9;
  --text-secondary: #94a3b8;
  --text-muted: #94a3b8;
  --accent: #38bdf8;
  --status-operational: #10b981;
  --status-operational-bg: rgba(16, 185, 129, 0.14);
  --status-degraded: #f59e0b;
  --status-degraded-bg: rgba(245, 158, 11, 0.15);
  --status-outage: #ef4444;
  --status-outage-bg: rgba(239, 68, 68, 0.16);
  --status-unknown: #64748b;
  --status-unknown-bg: rgba(100, 116, 139, 0.18);
  --radius-lg: 14px;
  --radius-md: 10px;
  --radius-sm: 6px;
}

* {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  background: radial-gradient(circle at top right, #132136 0%, var(--bg-page) 48%);
  color: var(--text-primary);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  line-height: 1.5;
  min-height: 100vh;
  overflow-x: hidden;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  border: 0;
}

.hidden {
  display: none !important;
}

.page-shell {
  max-width: 1080px;
  margin: 0 auto;
  padding: 28px 20px 48px;
}

.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 24px;
  flex-wrap: wrap;
}

.brand {
  display: flex;
  align-items: center;
  gap: 14px;
}

.brand-mark {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: linear-gradient(135deg, #10b981, #0ea5e9);
  box-shadow: 0 0 24px rgba(14, 165, 233, 0.35);
  flex-shrink: 0;
}

.brand-name {
  margin: 0;
  font-size: 1.35rem;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.brand-subtitle {
  margin: 0;
  font-size: 0.85rem;
  color: var(--text-secondary);
}

.topbar-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.refresh-meta {
  font-size: 0.82rem;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.btn-refresh,
.btn-retry {
  background: var(--bg-surface-elevated);
  color: var(--text-primary);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 8px 14px;
  font-size: 0.84rem;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}

.btn-refresh:hover,
.btn-retry:hover {
  background: #1f2b42;
  border-color: var(--accent);
}

.btn-refresh:focus-visible,
.btn-retry:focus-visible,
.control-select:focus-visible,
.window-tab:focus-visible,
.service-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.alert-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: rgba(239, 68, 68, 0.14);
  border: 1px solid rgba(239, 68, 68, 0.45);
  color: #fecaca;
  border-radius: var(--radius-md);
  padding: 12px 16px;
  margin-bottom: 20px;
  font-size: 0.9rem;
}

.hero-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  flex-wrap: wrap;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  padding: 24px;
  margin-bottom: 24px;
}

.hero-card.status-operational {
  border-color: rgba(16, 185, 129, 0.4);
  background: linear-gradient(135deg, rgba(16, 185, 129, 0.11), var(--bg-surface) 55%);
}

.hero-card.status-degraded {
  border-color: rgba(245, 158, 11, 0.45);
  background: linear-gradient(135deg, rgba(245, 158, 11, 0.11), var(--bg-surface) 55%);
}

.hero-card.status-outage {
  border-color: rgba(239, 68, 68, 0.45);
  background: linear-gradient(135deg, rgba(239, 68, 68, 0.14), var(--bg-surface) 55%);
}

.hero-left {
  display: flex;
  align-items: center;
  gap: 16px;
}

.status-orb {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--status-unknown);
  box-shadow: 0 0 0 6px var(--status-unknown-bg);
  flex-shrink: 0;
}

.status-operational .status-orb {
  background: var(--status-operational);
  box-shadow: 0 0 0 6px var(--status-operational-bg);
}

.status-degraded .status-orb {
  background: var(--status-degraded);
  box-shadow: 0 0 0 6px var(--status-degraded-bg);
}

.status-outage .status-orb {
  background: var(--status-outage);
  box-shadow: 0 0 0 6px var(--status-outage-bg);
}

.hero-eyebrow {
  margin: 0 0 2px;
  font-size: 0.75rem;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-secondary);
}

.hero-title {
  margin: 0;
  font-size: 1.45rem;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.hero-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(96px, 1fr));
  gap: 12px;
}

.kpi-tile {
  background: rgba(15, 23, 42, 0.7);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.kpi-label {
  font-size: 0.74rem;
  color: var(--text-secondary);
}

.kpi-value {
  font-size: 1.05rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.panel {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  padding: 22px;
  margin-bottom: 24px;
}

.panel-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 18px;
}

.panel-header-wrap {
  flex-wrap: wrap;
}

.panel-title {
  margin: 0;
  font-size: 1.1rem;
  font-weight: 700;
  letter-spacing: -0.01em;
}

.panel-subtitle {
  margin: 2px 0 0;
  font-size: 0.84rem;
  color: var(--text-secondary);
}

.legend {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  font-size: 0.8rem;
  color: var(--text-secondary);
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  display: inline-block;
}

.dot-operational { background: var(--status-operational); }
.dot-degraded { background: var(--status-degraded); }
.dot-outage { background: var(--status-outage); }
.dot-unknown { background: var(--status-unknown); }

.services-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.service-card {
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 16px 18px;
  cursor: pointer;
  transition: border-color 0.15s ease, transform 0.15s ease;
}

.service-card:hover {
  border-color: var(--border-strong);
}

.service-card.selected {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.25);
}

.service-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.service-identity {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.service-name {
  font-size: 1rem;
  font-weight: 600;
  margin: 0;
}

.service-category {
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-secondary);
  background: rgba(148, 163, 184, 0.12);
  padding: 2px 8px;
  border-radius: 999px;
}

.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 0.78rem;
  font-weight: 600;
}

.badge-operational {
  color: #6ee7b7;
  background: var(--status-operational-bg);
}

.badge-degraded {
  color: #fcd34d;
  background: var(--status-degraded-bg);
}

.badge-outage {
  color: #fca5a5;
  background: var(--status-outage-bg);
}

.badge-unknown {
  color: #cbd5e1;
  background: var(--status-unknown-bg);
}

.uptime-bars {
  display: grid;
  grid-template-columns: repeat(30, 1fr);
  gap: 4px;
  margin-bottom: 12px;
  height: 28px;
}

.uptime-bar {
  border-radius: 3px;
  background: rgba(148, 163, 184, 0.18);
  transition: transform 0.12s ease, opacity 0.12s ease;
}

.uptime-bar:hover {
  transform: scaleY(1.12);
  opacity: 0.92;
}

.uptime-bar.bar-operational { background: var(--status-operational); }
.uptime-bar.bar-degraded { background: var(--status-degraded); }
.uptime-bar.bar-outage { background: var(--status-outage); }

.service-metrics {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 0.82rem;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.uptime-pills {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
}

.chart-controls {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.control-select {
  background: var(--bg-surface-elevated);
  color: var(--text-primary);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 7px 12px;
  font-size: 0.85rem;
}

.window-tabs {
  display: inline-flex;
  background: #0d1422;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 3px;
}

.window-tab {
  background: transparent;
  color: var(--text-secondary);
  border: none;
  border-radius: 4px;
  padding: 5px 11px;
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
}

.window-tab.active {
  background: var(--bg-surface-elevated);
  color: var(--text-primary);
}

.latency-metrics {
  display: flex;
  gap: 20px;
  flex-wrap: wrap;
  margin-bottom: 12px;
  font-size: 0.84rem;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.latency-metrics strong {
  color: var(--text-primary);
}

.chart-container {
  position: relative;
  min-height: 210px;
  background: rgba(10, 15, 24, 0.55);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.chart-svg {
  width: 100%;
  height: 200px;
  display: block;
}

.incidents-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.incident-card {
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  border-left: 4px solid var(--status-operational);
  border-radius: var(--radius-md);
  padding: 14px 16px;
}

.incident-card.incident-ongoing {
  border-left-color: var(--status-outage);
}

.incident-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}

.incident-title {
  font-weight: 600;
  font-size: 0.95rem;
}

.incident-summary {
  margin: 0 0 6px;
  font-size: 0.88rem;
  color: var(--text-secondary);
}

.incident-meta {
  font-size: 0.8rem;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.empty-state {
  margin: 0;
  padding: 20px;
  text-align: center;
  color: var(--text-secondary);
  font-size: 0.9rem;
}

.skeleton-card {
  height: 104px;
  border-radius: var(--radius-md);
  background: linear-gradient(90deg, #172033 25%, #1e293b 50%, #172033 75%);
  background-size: 200% 100%;
  animation: shimmer 1.4s infinite;
}

.skeleton-line {
  height: 44px;
  border-radius: var(--radius-sm);
  background: linear-gradient(90deg, #172033 25%, #1e293b 50%, #172033 75%);
  background-size: 200% 100%;
  animation: shimmer 1.4s infinite;
}

@keyframes shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

.footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  color: var(--text-muted);
  font-size: 0.8rem;
  padding-top: 8px;
}

@media (max-width: 760px) {
  .page-shell {
    padding: 18px 14px 36px;
  }

  .hero-card {
    padding: 18px;
  }

  .panel {
    padding: 16px;
  }

  .service-card {
    padding: 14px;
  }

  .hero-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    width: 100%;
  }

  .control-select {
    max-width: 100%;
  }

  .uptime-bars {
    gap: 2px;
    height: 22px;
  }
}
`;

export const STATUS_PAGE_JS = `(function () {
  const REFRESH_INTERVAL_MS = 30000;
  const VISIBILITY_THROTTLE_MS = 5000;
  const SVG_NS = "http://www.w3.org/2000/svg";

  const state = {
    statusPayload: null,
    selectedServiceId: null,
    windowHours: 24,
    refreshTimer: null,
    isRefreshing: false,
    lastRefreshAtMs: 0,
    latencyRequestSeq: 0,
    latencyAbortController: null,
  };

  const els = {
    monitorName: document.getElementById("monitor-name"),
    lastUpdated: document.getElementById("last-updated"),
    refreshButton: document.getElementById("refresh-button"),
    retryButton: document.getElementById("retry-button"),
    errorBanner: document.getElementById("error-banner"),
    errorBannerText: document.getElementById("error-banner-text"),
    heroBanner: document.getElementById("hero-banner"),
    heroTitle: document.getElementById("hero-title"),
    kpi24h: document.getElementById("kpi-24h"),
    kpi7d: document.getElementById("kpi-7d"),
    kpi30d: document.getElementById("kpi-30d"),
    kpiLatency: document.getElementById("kpi-latency"),
    servicesList: document.getElementById("services-list"),
    serviceSelect: document.getElementById("service-select"),
    latencySubtitle: document.getElementById("latency-subtitle"),
    latencyMetrics: document.getElementById("latency-metrics"),
    chartContainer: document.getElementById("chart-container"),
    incidentsList: document.getElementById("incidents-list"),
    windowTabs: Array.from(document.querySelectorAll(".window-tab")),
  };

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function formatPercent(value) {
    return typeof value === "number" ? value.toFixed(2) + "%" : "—";
  }

  function formatLatency(value) {
    return typeof value === "number" ? Math.round(value) + " ms" : "—";
  }

  function formatDuration(ms) {
    if (typeof ms !== "number" || ms < 0) return "unknown";
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const parts = [];
    if (hours > 0) parts.push(hours + "h");
    if (hours > 0 || minutes > 0) parts.push(minutes + "m");
    parts.push(seconds + "s");
    return parts.join(" ");
  }

  function formatTimestamp(iso) {
    if (!iso) return "Never";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "Unknown";
    return date.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function statusLabel(status) {
    switch (status) {
      case "operational": return "Operational";
      case "degraded": return "Degraded";
      case "outage": return "Outage";
      default: return "Unknown";
    }
  }

  function heroMessage(overallStatus) {
    switch (overallStatus) {
      case "operational": return "All Systems Operational";
      case "degraded": return "Partial System Degradation";
      case "outage": return "Major Service Outage";
      default: return "Waiting for Monitoring Data";
    }
  }

  function showError(message) {
    els.errorBannerText.textContent = message;
    els.errorBanner.classList.remove("hidden");
  }

  function hideError() {
    els.errorBanner.classList.add("hidden");
  }

  function renderHero(payload) {
    els.monitorName.textContent = payload.monitorName;
    document.title = payload.monitorName + " — Service Status";
    els.lastUpdated.textContent = "Updated " + formatTimestamp(payload.generatedAt);

    els.heroBanner.className = "hero-card status-" + payload.overallStatus;
    els.heroTitle.textContent = heroMessage(payload.overallStatus);
    els.kpi24h.textContent = formatPercent(payload.summary.uptime24h);
    els.kpi7d.textContent = formatPercent(payload.summary.uptime7d);
    els.kpi30d.textContent = formatPercent(payload.summary.uptime30d);
    els.kpiLatency.textContent = formatLatency(payload.summary.averageLatencyMs);
  }

  function updateSelectedCardVisuals() {
    const cards = els.servicesList.querySelectorAll(".service-card");
    cards.forEach(function (card) {
      const isSelected = card.getAttribute("data-service-id") === state.selectedServiceId;
      card.classList.toggle("selected", isSelected);
      card.setAttribute("aria-pressed", String(isSelected));
    });
  }

  function renderServices(services) {
    const activeEl = document.activeElement;
    const focusedServiceId =
      activeEl && activeEl.classList && activeEl.classList.contains("service-card")
        ? activeEl.getAttribute("data-service-id")
        : null;

    clearChildren(els.servicesList);

    if (services.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty-state";
      empty.textContent = "No public services are currently configured.";
      els.servicesList.appendChild(empty);
      return;
    }

    let cardToRefocus = null;

    services.forEach(function (service) {
      const card = document.createElement("article");
      card.className = "service-card" + (service.id === state.selectedServiceId ? " selected" : "");
      card.setAttribute("data-service-id", service.id);
      card.tabIndex = 0;
      card.setAttribute("role", "button");
      card.setAttribute("aria-pressed", String(service.id === state.selectedServiceId));

      if (focusedServiceId && focusedServiceId === service.id) {
        cardToRefocus = card;
      }

      const selectService = function () {
        if (state.selectedServiceId !== service.id) {
          state.selectedServiceId = service.id;
          els.serviceSelect.value = service.id;
          updateSelectedCardVisuals();
          void fetchLatency(service.id, state.windowHours);
        }
      };

      card.addEventListener("click", selectService);
      card.addEventListener("keydown", function (event) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectService();
        }
      });

      const top = document.createElement("div");
      top.className = "service-top";

      const identity = document.createElement("div");
      identity.className = "service-identity";

      const nameEl = document.createElement("h3");
      nameEl.className = "service-name";
      nameEl.textContent = service.name;
      identity.appendChild(nameEl);

      const catEl = document.createElement("span");
      catEl.className = "service-category";
      catEl.textContent = service.category;
      identity.appendChild(catEl);

      const badge = document.createElement("span");
      badge.className = "status-badge badge-" + service.status;
      const dot = document.createElement("span");
      dot.className = "dot dot-" + service.status;
      badge.appendChild(dot);
      badge.appendChild(document.createTextNode(statusLabel(service.status)));

      top.appendChild(identity);
      top.appendChild(badge);
      card.appendChild(top);

      const bars = document.createElement("div");
      bars.className = "uptime-bars";
      bars.setAttribute("aria-label", service.name + " 30-day availability");

      service.uptimeBars.forEach(function (bucket) {
        const bar = document.createElement("div");
        bar.className = "uptime-bar bar-" + bucket.status;
        const pct = bucket.uptimePercent !== null ? bucket.uptimePercent.toFixed(2) + "%" : "No data";
        bar.title = bucket.date + ": " + pct + " (" + bucket.totalChecks + " checks)";
        bars.appendChild(bar);
      });
      card.appendChild(bars);

      const metrics = document.createElement("div");
      metrics.className = "service-metrics";

      const pills = document.createElement("div");
      pills.className = "uptime-pills";

      const p24 = document.createElement("span");
      p24.textContent = "24h: " + formatPercent(service.uptime.last24h);
      const p7 = document.createElement("span");
      p7.textContent = "7d: " + formatPercent(service.uptime.last7d);
      const p30 = document.createElement("span");
      p30.textContent = "30d: " + formatPercent(service.uptime.last30d);

      pills.appendChild(p24);
      pills.appendChild(p7);
      pills.appendChild(p30);

      const rightMeta = document.createElement("span");
      rightMeta.textContent = "Latency: " + formatLatency(service.lastLatencyMs);

      metrics.appendChild(pills);
      metrics.appendChild(rightMeta);
      card.appendChild(metrics);

      els.servicesList.appendChild(card);
    });

    if (cardToRefocus) {
      cardToRefocus.focus({ preventScroll: true });
    }
  }

  function renderServiceSelect(services) {
    clearChildren(els.serviceSelect);
    if (services.length === 0) {
      state.selectedServiceId = null;
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No services";
      els.serviceSelect.appendChild(opt);
      els.serviceSelect.disabled = true;
      return;
    }

    els.serviceSelect.disabled = false;
    services.forEach(function (service) {
      const opt = document.createElement("option");
      opt.value = service.id;
      opt.textContent = service.name;
      els.serviceSelect.appendChild(opt);
    });

    const exists = services.some(function (s) { return s.id === state.selectedServiceId; });
    if (!exists) {
      state.selectedServiceId = services[0].id;
    }
    els.serviceSelect.value = state.selectedServiceId;
  }

  function renderLatencyChart(payload) {
    clearChildren(els.chartContainer);
    clearChildren(els.latencyMetrics);
    els.latencySubtitle.textContent = payload.targetName + " — last " + (payload.windowHours >= 48 ? Math.round(payload.windowHours / 24) + " days" : payload.windowHours + " hours");

    const points = payload.points;
    if (!points || points.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty-state";
      empty.textContent = "No latency measurements recorded in this time range yet.";
      els.chartContainer.appendChild(empty);
      return;
    }

    const values = points.map(function (p) { return p.latencyMs; });
    const sorted = values.slice().sort(function (a, b) { return a - b; });
    const min = sorted[0];
    const max = sorted[sorted.length - 1];
    const avg = values.reduce(function (acc, val) { return acc + val; }, 0) / values.length;
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];

    [
      ["Min", formatLatency(min)],
      ["Avg", formatLatency(avg)],
      ["P95", formatLatency(p95)],
      ["Max", formatLatency(max)],
      ["Samples", String(points.length)],
    ].forEach(function (entry) {
      const item = document.createElement("span");
      item.appendChild(document.createTextNode(entry[0] + ": "));
      const strong = document.createElement("strong");
      strong.textContent = entry[1];
      item.appendChild(strong);
      els.latencyMetrics.appendChild(item);
    });

    const width = 880;
    const height = 200;
    const padLeft = 52;
    const padRight = 18;
    const padTop = 16;
    const padBottom = 28;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;
    const yMax = Math.max(10, Math.ceil(max * 1.15));

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + width + " " + height);
    svg.setAttribute("class", "chart-svg");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", payload.targetName + " response latency chart");

    const defs = document.createElementNS(SVG_NS, "defs");
    const grad = document.createElementNS(SVG_NS, "linearGradient");
    grad.setAttribute("id", "latencyFill");
    grad.setAttribute("x1", "0");
    grad.setAttribute("y1", "0");
    grad.setAttribute("x2", "0");
    grad.setAttribute("y2", "1");

    const stop1 = document.createElementNS(SVG_NS, "stop");
    stop1.setAttribute("offset", "0%");
    stop1.setAttribute("stop-color", "#38bdf8");
    stop1.setAttribute("stop-opacity", "0.35");

    const stop2 = document.createElementNS(SVG_NS, "stop");
    stop2.setAttribute("offset", "100%");
    stop2.setAttribute("stop-color", "#38bdf8");
    stop2.setAttribute("stop-opacity", "0.0");

    grad.appendChild(stop1);
    grad.appendChild(stop2);
    defs.appendChild(grad);
    svg.appendChild(defs);

    [0, 0.5, 1].forEach(function (ratio) {
      const y = padTop + plotH * (1 - ratio);
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", String(padLeft));
      line.setAttribute("x2", String(width - padRight));
      line.setAttribute("y1", String(y));
      line.setAttribute("y2", String(y));
      line.setAttribute("stroke", "rgba(148,163,184,0.16)");
      line.setAttribute("stroke-dasharray", "3 4");
      svg.appendChild(line);

      const label = document.createElementNS(SVG_NS, "text");
      label.setAttribute("x", String(padLeft - 8));
      label.setAttribute("y", String(y + 4));
      label.setAttribute("text-anchor", "end");
      label.setAttribute("fill", "#94a3b8");
      label.setAttribute("font-size", "11");
      label.textContent = Math.round(yMax * ratio) + "ms";
      svg.appendChild(label);
    });

    const coords = points.map(function (pt, idx) {
      const x = points.length === 1 ? padLeft + plotW / 2 : padLeft + (idx / (points.length - 1)) * plotW;
      const y = padTop + plotH - (pt.latencyMs / yMax) * plotH;
      return { x: x, y: y, pt: pt };
    });

    if (coords.length > 1) {
      const linePoints = coords.map(function (c) { return c.x.toFixed(1) + "," + c.y.toFixed(1); }).join(" ");
      const areaPoints =
        padLeft + "," + (padTop + plotH) + " " +
        linePoints + " " +
        coords[coords.length - 1].x.toFixed(1) + "," + (padTop + plotH);

      const area = document.createElementNS(SVG_NS, "polygon");
      area.setAttribute("points", areaPoints);
      area.setAttribute("fill", "url(#latencyFill)");
      svg.appendChild(area);

      const polyline = document.createElementNS(SVG_NS, "polyline");
      polyline.setAttribute("points", linePoints);
      polyline.setAttribute("fill", "none");
      polyline.setAttribute("stroke", "#38bdf8");
      polyline.setAttribute("stroke-width", "2.2");
      polyline.setAttribute("stroke-linejoin", "round");
      svg.appendChild(polyline);
    }

    coords.forEach(function (c) {
      const circle = document.createElementNS(SVG_NS, "circle");
      circle.setAttribute("cx", c.x.toFixed(1));
      circle.setAttribute("cy", c.y.toFixed(1));
      circle.setAttribute("r", coords.length === 1 ? "4.5" : (c.pt.ok ? "2.6" : "4"));
      circle.setAttribute("fill", c.pt.ok ? "#38bdf8" : "#ef4444");
      const title = document.createElementNS(SVG_NS, "title");
      title.textContent = formatTimestamp(c.pt.timestamp) + " — " + c.pt.latencyMs + " ms (" + (c.pt.ok ? "OK" : "Failed") + ")";
      circle.appendChild(title);
      svg.appendChild(circle);
    });

    if (points.length === 1) {
      const centerLabel = document.createElementNS(SVG_NS, "text");
      centerLabel.setAttribute("x", String(padLeft + plotW / 2));
      centerLabel.setAttribute("y", String(height - 6));
      centerLabel.setAttribute("text-anchor", "middle");
      centerLabel.setAttribute("fill", "#94a3b8");
      centerLabel.setAttribute("font-size", "11");
      centerLabel.textContent = formatTimestamp(points[0].timestamp);
      svg.appendChild(centerLabel);
    } else {
      const startLabel = document.createElementNS(SVG_NS, "text");
      startLabel.setAttribute("x", String(padLeft));
      startLabel.setAttribute("y", String(height - 6));
      startLabel.setAttribute("fill", "#94a3b8");
      startLabel.setAttribute("font-size", "11");
      startLabel.textContent = formatTimestamp(points[0].timestamp);
      svg.appendChild(startLabel);

      const endLabel = document.createElementNS(SVG_NS, "text");
      endLabel.setAttribute("x", String(width - padRight));
      endLabel.setAttribute("y", String(height - 6));
      endLabel.setAttribute("text-anchor", "end");
      endLabel.setAttribute("fill", "#94a3b8");
      endLabel.setAttribute("font-size", "11");
      endLabel.textContent = formatTimestamp(points[points.length - 1].timestamp);
      svg.appendChild(endLabel);
    }

    els.chartContainer.appendChild(svg);
  }

  function renderIncidents(incidents) {
    clearChildren(els.incidentsList);

    if (!incidents || incidents.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty-state";
      empty.textContent = "No incidents reported.";
      els.incidentsList.appendChild(empty);
      return;
    }

    incidents.forEach(function (incident) {
      const card = document.createElement("article");
      card.className = "incident-card" + (incident.status === "ongoing" ? " incident-ongoing" : "");

      const head = document.createElement("div");
      head.className = "incident-head";

      const title = document.createElement("span");
      title.className = "incident-title";
      title.textContent = incident.targetName;

      const badge = document.createElement("span");
      badge.className = "status-badge " + (incident.status === "ongoing" ? "badge-outage" : "badge-operational");
      badge.textContent = incident.status === "ongoing" ? "Ongoing" : "Resolved";

      head.appendChild(title);
      head.appendChild(badge);
      card.appendChild(head);

      const summary = document.createElement("p");
      summary.className = "incident-summary";
      summary.textContent = incident.summary;
      card.appendChild(summary);

      const meta = document.createElement("div");
      meta.className = "incident-meta";
      const startedText = "Started: " + formatTimestamp(incident.startedAt);
      const resolvedText = incident.resolvedAt ? " · Resolved: " + formatTimestamp(incident.resolvedAt) : "";
      const durationText = incident.downtimeMs !== null ? " · Duration: " + formatDuration(incident.downtimeMs) : "";
      meta.textContent = startedText + resolvedText + durationText;
      card.appendChild(meta);

      els.incidentsList.appendChild(card);
    });
  }

  async function fetchLatency(serviceId, hours) {
    state.latencyRequestSeq += 1;
    const reqSeq = state.latencyRequestSeq;

    if (state.latencyAbortController) {
      state.latencyAbortController.abort();
      state.latencyAbortController = null;
    }

    if (!serviceId) {
      clearChildren(els.latencyMetrics);
      clearChildren(els.chartContainer);
      els.latencySubtitle.textContent = "No public service selected";
      const empty = document.createElement("p");
      empty.className = "empty-state";
      empty.textContent = "No public service selected.";
      els.chartContainer.appendChild(empty);
      return;
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    state.latencyAbortController = controller;

    try {
      const response = await fetch(
        "/api/services/" + encodeURIComponent(serviceId) + "/latency?hours=" + encodeURIComponent(String(hours)),
        controller ? { signal: controller.signal } : undefined
      );
      if (!response.ok) {
        throw new Error("HTTP " + response.status);
      }
      const payload = await response.json();
      if (reqSeq !== state.latencyRequestSeq) {
        return;
      }
      renderLatencyChart(payload);
    } catch (error) {
      if (reqSeq !== state.latencyRequestSeq || (error && error.name === "AbortError")) {
        return;
      }
      clearChildren(els.chartContainer);
      const empty = document.createElement("p");
      empty.className = "empty-state";
      empty.textContent = "Unable to load latency history right now.";
      els.chartContainer.appendChild(empty);
    }
  }

  async function refreshAll() {
    if (state.isRefreshing) {
      return;
    }
    state.isRefreshing = true;
    state.lastRefreshAtMs = Date.now();
    els.refreshButton.disabled = true;
    try {
      const response = await fetch("/api/status");
      if (!response.ok) {
        throw new Error("HTTP " + response.status);
      }
      const payload = await response.json();
      state.statusPayload = payload;
      hideError();
      renderHero(payload);
      renderServiceSelect(payload.services);
      renderServices(payload.services);
      renderIncidents(payload.incidents);
      await fetchLatency(state.selectedServiceId, state.windowHours);
    } catch (_error) {
      showError("Unable to reach status API. Showing last known data if available.");
      if (!state.statusPayload) {
        els.lastUpdated.textContent = "Status unavailable";
        els.heroTitle.textContent = "Status Service Temporarily Unavailable";
        renderServiceSelect([]);
        clearChildren(els.servicesList);
        const msg = document.createElement("p");
        msg.className = "empty-state";
        msg.textContent = "Status data could not be loaded. Click Try again to retry.";
        els.servicesList.appendChild(msg);
        clearChildren(els.latencyMetrics);
        clearChildren(els.chartContainer);
        const chartMsg = document.createElement("p");
        chartMsg.className = "empty-state";
        chartMsg.textContent = "Latency data is currently unavailable.";
        els.chartContainer.appendChild(chartMsg);
        clearChildren(els.incidentsList);
        const incMsg = document.createElement("p");
        incMsg.className = "empty-state";
        incMsg.textContent = "Incident history is currently unavailable.";
        els.incidentsList.appendChild(incMsg);
      }
    } finally {
      state.isRefreshing = false;
      els.refreshButton.disabled = false;
    }
  }

  function scheduleRefresh() {
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
    }
    state.refreshTimer = setInterval(function () {
      if (!document.hidden) {
        void refreshAll();
      }
    }, REFRESH_INTERVAL_MS);
  }

  els.refreshButton.addEventListener("click", function () {
    void refreshAll();
  });

  els.retryButton.addEventListener("click", function () {
    void refreshAll();
  });

  els.serviceSelect.addEventListener("change", function () {
    state.selectedServiceId = els.serviceSelect.value;
    updateSelectedCardVisuals();
    void fetchLatency(state.selectedServiceId, state.windowHours);
  });

  els.windowTabs.forEach(function (tab) {
    tab.addEventListener("click", function () {
      const hours = Number(tab.getAttribute("data-hours"));
      if (!Number.isFinite(hours)) return;
      state.windowHours = hours;
      els.windowTabs.forEach(function (btn) {
        const active = btn === tab;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", String(active));
      });
      void fetchLatency(state.selectedServiceId, state.windowHours);
    });
  });

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && Date.now() - state.lastRefreshAtMs >= VISIBILITY_THROTTLE_MS) {
      void refreshAll();
    }
  });

  void refreshAll();
  scheduleRefresh();
})();
`;
