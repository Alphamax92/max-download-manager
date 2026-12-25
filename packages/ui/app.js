const API_BASE = 'http://127.0.0.1:8765';

// DOM Elements
const targetInput = document.getElementById('targetInput');
const addBtn = document.getElementById('addBtn');
const activeTelemetrySection = document.getElementById('activeTelemetrySection');
const telemetryFileName = document.getElementById('telemetryFileName');
const telemetrySpeed = document.getElementById('telemetrySpeed');
const telemetryEta = document.getElementById('telemetryEta');
const telemetryConnections = document.getElementById('telemetryConnections');
const telemetryPercent = document.getElementById('telemetryPercent');
const telemetryPausedBadge = document.getElementById('telemetryPausedBadge');
const heroBtnPause = document.getElementById('heroBtnPause');
const segmentTrack = document.getElementById('segmentTrack');
const speedCanvas = document.getElementById('speedCanvas');
const speedCtx = speedCanvas.getContext('2d');
const ledgerTableBody = document.getElementById('ledgerTableBody');
const countActiveEl = document.getElementById('countActive');
const countCompletedEl = document.getElementById('countCompleted');
const countFailedEl = document.getElementById('countFailed');
const countAllEl = document.getElementById('countAll');

let speedHistory = new Array(50).fill(0);
let currentTab = 'active'; // 'active', 'completed', 'all', 'Torrents', 'Video', etc.
let searchQuery = '';
let activeTasks = [];
let allDownloadsList = [];
let currentActiveTaskId = null;

function applyTheme(theme) {
  const mode = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', mode);
  try { localStorage.setItem('mdm_theme', mode); } catch {}
  const sun = document.getElementById('themeIconSun');
  const moon = document.getElementById('themeIconMoon');
  if (sun && moon) {
    sun.style.display = mode === 'dark' ? 'block' : 'none';
    moon.style.display = mode === 'light' ? 'block' : 'none';
  }
  const select = document.getElementById('settingTheme');
  if (select) select.value = mode;
  if (typeof drawSparkline === 'function') {
    try { drawSparkline(); } catch {}
  }
}

applyTheme(document.documentElement.getAttribute('data-theme') || 'dark');

const themeToggleBtn = document.getElementById('themeToggleBtn');
if (themeToggleBtn) {
  themeToggleBtn.addEventListener('click', async () => {
    const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    const next = current === 'light' ? 'dark' : 'light';
    applyTheme(next);
    try {
      await fetch(`${API_BASE}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: next })
      });
    } catch {}
  });
}

async function syncInitialSettings() {
  try {
    const res = await fetch(`${API_BASE}/api/settings`);
    if (res.ok) {
      const s = await res.json();
      if (s && s.theme) applyTheme(s.theme);
    }
  } catch {}
}

async function refreshDiskSpace() {
  try {
    const res = await fetch(`${API_BASE}/api/disk-space`);
    if (!res.ok) return;
    const disk = await res.json();
    const freeEl = document.getElementById('diskFreeLabel');
    const pctEl = document.getElementById('diskUsedPercent');
    const arcEl = document.getElementById('diskArcFill');
    const pathEl = document.getElementById('diskPathLabel');
    if (freeEl && disk.freeBytes >= 0) {
      const gb = disk.freeBytes / (1024 * 1024 * 1024);
      freeEl.textContent = `${gb.toFixed(1)} GB free`;
    }
    const pct = Math.min(100, Math.max(0, Number(disk.usedPercent) || 0));
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (arcEl) {
      const totalArc = 144.5;
      arcEl.style.strokeDashoffset = String(totalArc - (totalArc * pct) / 100);
    }
    if (pathEl && disk.path) {
      pathEl.textContent = disk.path;
      pathEl.title = disk.path;
    }
  } catch {}
}

// Clean Inline SVG Helpers
function getCategoryIconSvg(category, isTorrent) {
  if (isTorrent) {
    return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 3v7a6 6 0 0 0 12 0V3M4 3h4M16 3h4"></path></svg>`;
  }
  switch ((category || '').toLowerCase()) {
    case 'video':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"></rect><line x1="7" y1="2" x2="7" y2="22"></line><line x1="17" y1="2" x2="17" y2="22"></line><line x1="2" y1="12" x2="22" y2="12"></line><line x1="2" y1="7" x2="7" y2="7"></line><line x1="2" y1="17" x2="7" y2="17"></line><line x1="17" y1="17" x2="22" y2="17"></line><line x1="17" y1="7" x2="22" y2="7"></line></svg>`;
    case 'music':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`;
    case 'programs':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"></rect><path d="M6 8h.01M10 8h.01M14 8h.01"></path></svg>`;
    case 'compressed':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="21 8 21 21 3 21 3 8"></polyline><rect x="1" y="3" width="22" height="5"></rect><line x1="10" y1="12" x2="14" y2="12"></line></svg>`;
    case 'documents':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`;
    default:
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"></path><polyline points="13 2 13 9 20 9"></polyline></svg>`;
  }
}

// Collapsible Stream Strip state (compact by default)
const telemetryToggleBtn = document.getElementById('telemetryToggleBtn');
const telemetryDetails = document.getElementById('telemetryDetails');
let telemetryExpanded = false;
try {
  telemetryExpanded = localStorage.getItem('mdm-telemetry-expanded') === '1';
} catch {}

function applyTelemetryExpandedState() {
  if (!activeTelemetrySection || !telemetryDetails || !telemetryToggleBtn) return;
  activeTelemetrySection.classList.toggle('is-expanded', telemetryExpanded);
  telemetryDetails.hidden = !telemetryExpanded;
  telemetryToggleBtn.setAttribute('aria-expanded', telemetryExpanded ? 'true' : 'false');
  if (telemetryExpanded) {
    requestAnimationFrame(() => {
      initCanvas();
      drawSparkline();
    });
  }
}

function toggleTelemetryExpanded() {
  telemetryExpanded = !telemetryExpanded;
  try { localStorage.setItem('mdm-telemetry-expanded', telemetryExpanded ? '1' : '0'); } catch {}
  applyTelemetryExpandedState();
}

if (telemetryToggleBtn) {
  telemetryToggleBtn.addEventListener('click', toggleTelemetryExpanded);
}
const telemetryTaskInfo = activeTelemetrySection ? activeTelemetrySection.querySelector('.telemetry-task-info') : null;
if (telemetryTaskInfo) {
  telemetryTaskInfo.addEventListener('click', toggleTelemetryExpanded);
}
applyTelemetryExpandedState();

// Initialize Canvas Resolution
function initCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = speedCanvas.getBoundingClientRect();
  if (!rect.width) return;
  speedCanvas.width = rect.width * dpr;
  speedCanvas.height = 36 * dpr;
  speedCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
initCanvas();
window.addEventListener('resize', initCanvas);

// Render Telemetry Sparkline (Solid flat purple stroke, zero gradient)
function drawSparkline() {
  if (!speedCanvas || !speedCtx || !telemetryExpanded) return;
  const width = speedCanvas.clientWidth;
  const height = 36;
  if (!width) return;
  const dpr = window.devicePixelRatio || 1;
  if (speedCanvas.width !== Math.round(width * dpr)) {
    initCanvas();
  }
  speedCtx.clearRect(0, 0, width, height);

  const isLight = document.documentElement.getAttribute('data-theme') === 'light';
  const strokeColor = isLight ? '#7c3aed' : '#8b5cf6';
  const fillColor = isLight ? 'rgba(124, 58, 237, 0.10)' : 'rgba(139, 92, 246, 0.12)';
  const baseColor = isLight ? 'rgba(17, 24, 39, 0.08)' : 'rgba(255, 255, 255, 0.06)';

  speedCtx.strokeStyle = baseColor;
  speedCtx.lineWidth = 1;
  speedCtx.beginPath();
  speedCtx.moveTo(0, height - 1);
  speedCtx.lineTo(width, height - 1);
  speedCtx.stroke();

  const maxSpeed = Math.max(5, ...speedHistory);
  const step = width / (speedHistory.length - 1);

  speedCtx.beginPath();
  speedCtx.strokeStyle = strokeColor;
  speedCtx.lineWidth = 1.75;
  speedCtx.lineJoin = 'round';
  speedCtx.lineCap = 'round';

  speedHistory.forEach((speed, idx) => {
    const x = idx * step;
    const y = height - (speed / maxSpeed) * (height - 8) - 4;
    if (idx === 0) speedCtx.moveTo(x, y);
    else speedCtx.lineTo(x, y);
  });
  speedCtx.stroke();

  speedCtx.lineTo(width, height);
  speedCtx.lineTo(0, height);
  speedCtx.closePath();
  speedCtx.fillStyle = fillColor;
  speedCtx.fill();
}

// Render dynamic segments in visualizer
function renderSegments(segments) {
  segmentTrack.innerHTML = '';
  segments.forEach(seg => {
    const block = document.createElement('div');
    block.className = 'segment-block';
    block.style.flex = Math.max(1, (seg.endOffset - seg.startOffset + 1)).toString();

    const fill = document.createElement('div');
    fill.className = 'segment-fill';
    fill.style.width = `${Math.min(100, Math.max(0, seg.percent))}%`;

    block.appendChild(fill);
    segmentTrack.appendChild(block);
  });
}

// 1. Poll Active Downloads (Real-time Telemetry & Live Table Updates)
async function pollActiveTelemetry() {
  try {
    const res = await fetch(`${API_BASE}/api/active`);
    if (!res.ok) return;
    const tasks = await res.json();
    const prevCount = activeTasks.length;
    activeTasks = tasks;

    updateTabCounters();

    const btnStartQueue = document.getElementById('btnStartQueue');
    const btnPauseQueue = document.getElementById('btnPauseQueue');
    if (btnStartQueue && btnPauseQueue) {
      const hasPausedOrQueued = tasks.some(t => t.isPaused || t.isQueued || (t.snapshot && t.snapshot.isError));
      const hasRunning = tasks.some(t => !t.isPaused && !t.isQueued && !(t.snapshot && t.snapshot.isError));
      btnStartQueue.style.display = hasPausedOrQueued ? 'inline-flex' : 'none';
      btnPauseQueue.style.display = hasRunning ? 'inline-flex' : 'none';
    }

    if (tasks.length > 0) {
      let task = tasks.find(t => t.id === currentActiveTaskId);
      if (!task) {
        task = tasks[0];
        currentActiveTaskId = task.id;
      }
      const snap = task.snapshot;

      activeTelemetrySection.style.display = 'block';
      telemetryFileName.textContent = task.filename || 'Active stream';

      if (task.isPaused || task.isQueued || (snap && snap.isError)) {
        telemetryPausedBadge.style.display = 'inline-block';
        const stateText = (snap && snap.isError) ? 'Failed' : (task.isQueued ? 'Queued' : 'Paused');
        telemetryPausedBadge.textContent = stateText;
        telemetrySpeed.innerHTML = `0.0 <span class="unit">MB/s</span>`;
        telemetryEta.textContent = stateText;
        telemetryConnections.innerHTML = `0 <span class="unit">streams</span>`;
        if (snap) {
          telemetryPercent.textContent = `${(snap.progressPercent || 0).toFixed(1)}%`;
          if (snap.segments && snap.segments.length > 0) renderSegments(snap.segments);
        }
        heroBtnPause.innerHTML = `
          <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
          <span>${(snap && snap.isError) ? 'Retry' : 'Resume'}</span>
        `;
        heroBtnPause.className = 'btn-hero-action btn-resume';
        speedHistory.shift();
        speedHistory.push(0);
      } else if (snap) {
        telemetryPausedBadge.style.display = 'none';
        const mbps = (snap.totalSpeed || 0) / (1024 * 1024);
        telemetrySpeed.innerHTML = `${mbps.toFixed(1)} <span class="unit">MB/s</span>`;

        if (snap.etaSeconds != null && snap.totalSpeed > 0) {
          const mins = Math.floor(snap.etaSeconds / 60);
          const secs = snap.etaSeconds % 60;
          telemetryEta.textContent = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        } else {
          telemetryEta.textContent = '--:--';
        }
        telemetryPercent.textContent = `${(snap.progressPercent || 0).toFixed(1)}%`;
        telemetryConnections.innerHTML = `${snap.activeConnections || 0} <span class="unit">streams</span>`;

        if (snap.segments && snap.segments.length > 0) {
          renderSegments(snap.segments);
        }

        heroBtnPause.innerHTML = `
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>
          <span>Pause</span>
        `;
        heroBtnPause.className = 'btn-hero-action btn-pause';

        speedHistory.shift();
        speedHistory.push(mbps);
      }
      drawSparkline();
    } else {
      currentActiveTaskId = null;
      activeTelemetrySection.style.display = 'none';
      speedHistory.shift();
      speedHistory.push(0);
      drawSparkline();

      // If tasks just finished, trigger ledger refresh immediately
      if (prevCount > 0) {
        await refreshLedger();
      }
    }

    // Live update in-table elements without re-creating DOM
    updateLiveTableCells();

    // Update bottom status bar summary
    const runningTasks = tasks.filter(t => !t.isPaused && !t.isQueued && !(t.snapshot && t.snapshot.isError));
    const totalBps = runningTasks.reduce((sum, t) => sum + ((t.snapshot && t.snapshot.totalSpeed) || 0), 0);
    const totalMbps = totalBps / (1024 * 1024);
    const footerSpeed = document.getElementById('footerLiveSpeed');
    const footerActive = document.getElementById('footerActiveCount');
    const footerSummary = document.getElementById('footerSummaryText');
    if (footerSpeed) footerSpeed.textContent = `${totalMbps.toFixed(1)} MB/s`;
    if (footerActive) footerActive.textContent = `${runningTasks.length} active`;
    if (footerSummary) {
      footerSummary.textContent = tasks.length > 0
        ? `${tasks.length} in queue • ${allDownloadsList.filter(d => d.status === 'completed').length} completed`
        : `${allDownloadsList.filter(d => d.status === 'completed').length} completed`;
    }

  } catch (err) {
    // Network retry
  }
}
setInterval(pollActiveTelemetry, 200);

// Update in-table cells in place for smooth 60fps live telemetry
function updateLiveTableCells() {
  for (const task of activeTasks) {
    const snap = task.snapshot;
    if (!snap) continue;

    const row = document.getElementById(`row-task-${task.id}`);
    if (!row) {
      renderFilteredLedger();
      return;
    }

    if (task.id === currentActiveTaskId) {
      row.classList.add('selected-active-row');
    } else {
      row.classList.remove('selected-active-row');
    }

    const pct = snap.progressPercent || 0;
    const mbps = (snap.totalSpeed || 0) / (1024 * 1024);
    let etaStr = '--:--';
    if (snap.isError) {
      etaStr = 'Error';
    } else if (task.isQueued) {
      etaStr = 'Queued';
    } else if (task.isPaused) {
      etaStr = 'Paused';
    } else if (snap.etaSeconds != null && snap.totalSpeed > 0) {
      const mins = Math.floor(snap.etaSeconds / 60);
      const secs = snap.etaSeconds % 60;
      etaStr = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    const speedStr = (snap.isError || task.isPaused || task.isQueued) ? '0.0 MB/s' : `${mbps.toFixed(1)} MB/s`;

    // Progress bar fill
    const fillEl = document.getElementById(`fill-${task.id}`);
    if (fillEl) {
      fillEl.style.width = `${Math.min(100, Math.max(0, pct))}%`;
      fillEl.style.background = snap.isError ? 'var(--status-error)' : '';
    }

    // Progress label
    const pctLabel = document.getElementById(`pct-${task.id}`);
    if (pctLabel) pctLabel.textContent = `${pct.toFixed(1)}%`;

    // Speed & ETA
    const speedEl = document.getElementById(`speed-${task.id}`);
    if (speedEl) speedEl.textContent = speedStr;

    const etaEl = document.getElementById(`eta-${task.id}`);
    if (etaEl) etaEl.textContent = etaStr;

    // Size
    const sizeEl = document.getElementById(`size-${task.id}`);
    if (sizeEl) sizeEl.textContent = `${formatBytes(snap.totalDownloaded)} / ${formatBytes(snap.totalSize)}`;

    // Status Badge & Action Buttons
    const badgeEl = document.getElementById(`badge-${task.id}`);
    const actionCell = document.getElementById(`action-${task.id}`);
    const refreshBtnHtml = `<button class="btn-action-icon btn-folder" onclick="openRefreshUrlModal('${task.id}')" title="Refresh expired link"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg></button>`;

    if (snap.isError) {
      if (badgeEl) {
        badgeEl.className = 'badge-tag badge-error';
        badgeEl.textContent = 'Failed';
        badgeEl.title = snap.errorMessage || 'Download error';
      }
      const subEl = row.querySelector('.file-meta-sub');
      if (subEl) {
        const cat = task.category || 'File';
        const reason = snap.errorMessage || 'Download error';
        subEl.textContent = `${cat} • ${reason}`;
        subEl.title = reason;
        subEl.classList.add('is-error');
      }
      if (actionCell && actionCell.dataset.state !== 'error') {
        actionCell.dataset.state = 'error';
        actionCell.innerHTML = `
          <button class="btn-action-icon btn-resume" onclick="resumeTask('${task.id}')" title="Retry download">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
            <span>Retry</span>
          </button>
          ${refreshBtnHtml}
          <button class="btn-action-icon btn-cancel" onclick="cancelTask('${task.id}')" title="Dismiss">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        `;
      }
    } else if (task.isQueued) {
      if (badgeEl) {
        badgeEl.className = 'badge-tag badge-queued';
        badgeEl.textContent = 'Queued';
      }
      if (actionCell && actionCell.dataset.state !== 'queued') {
        actionCell.dataset.state = 'queued';
        actionCell.innerHTML = `
          <button class="btn-action-icon btn-resume" onclick="resumeTask('${task.id}')" title="Start now">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
            <span>Start</span>
          </button>
          <button class="btn-action-icon btn-cancel" onclick="cancelTask('${task.id}')" title="Cancel">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        `;
      }
    } else if (task.isPaused) {
      if (badgeEl) {
        badgeEl.className = 'badge-tag badge-paused';
        badgeEl.textContent = 'Paused';
      }
      if (actionCell && actionCell.dataset.state !== 'paused') {
        actionCell.dataset.state = 'paused';
        actionCell.innerHTML = `
          <button class="btn-action-icon btn-resume" onclick="resumeTask('${task.id}')" title="Resume">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
            <span>Resume</span>
          </button>
          ${refreshBtnHtml}
          <button class="btn-action-icon btn-cancel" onclick="cancelTask('${task.id}')" title="Cancel">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        `;
      }
    } else {
      const subEl = row.querySelector('.file-meta-sub');
      if (subEl && subEl.classList.contains('is-error')) {
        subEl.classList.remove('is-error');
        subEl.textContent = task.category || 'File';
      }
      if (badgeEl) {
        badgeEl.className = 'badge-tag badge-in_progress';
        badgeEl.textContent = 'Downloading';
      }
      if (actionCell && actionCell.dataset.state !== 'active') {
        actionCell.dataset.state = 'active';
        actionCell.innerHTML = `
          <button class="btn-action-icon btn-pause" onclick="pauseTask('${task.id}')" title="Pause">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>
            <span>Pause</span>
          </button>
          <button class="btn-action-icon btn-cancel" onclick="cancelTask('${task.id}')" title="Cancel">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        `;
      }
    }
  }
}

// 2. Poll Ledger Downloads & Categories
async function refreshLedger() {
  try {
    const res = await fetch(`${API_BASE}/api/downloads`);
    if (!res.ok) return;
    allDownloadsList = await res.json();
    updateTabCounters();
    renderFilteredLedger();
  } catch (err) {
    console.warn('[MDM] Could not load ledger:', err);
  }
}

function getFailedItemsCombined() {
  const erroredActive = activeTasks.filter(t => Boolean(t.snapshot && t.snapshot.isError));
  const ledgerFailed = allDownloadsList.filter(d => {
    if (d.status !== 'failed') return false;
    return !erroredActive.some(t => (t.ledgerId && t.ledgerId === d.id) || (t.filename === d.filename && t.destinationPath === d.file_path));
  });
  return { erroredActive, ledgerFailed, total: erroredActive.length + ledgerFailed.length };
}

function updateTabCounters() {
  const activeCount = activeTasks.length;
  const completedCount = allDownloadsList.filter(d => d.status === 'completed').length;
  const failedInfo = getFailedItemsCombined();
  const nonActiveHistCount = allDownloadsList.filter(dl =>
    !activeTasks.some(t => t.filename === dl.filename && t.destinationPath === dl.file_path)
  ).length;
  const totalCount = nonActiveHistCount + activeCount;

  if (countActiveEl) countActiveEl.textContent = activeCount.toString();
  if (countCompletedEl) countCompletedEl.textContent = completedCount.toString();
  if (countFailedEl) {
    countFailedEl.textContent = failedInfo.total.toString();
    countFailedEl.classList.toggle('has-errors', failedInfo.total > 0);
  }
  if (countAllEl) countAllEl.textContent = totalCount.toString();
}

// 3. Render Filtered Ledger Grid
function matchesSearchQuery(filename, category) {
  if (!searchQuery) return true;
  const q = searchQuery.toLowerCase();
  return (filename || '').toLowerCase().includes(q) || (category || '').toLowerCase().includes(q);
}

function renderEmptyState(title, desc = '') {
  ledgerTableBody.innerHTML = `
    <tr>
      <td colspan="6" class="empty-state">
        <div class="empty-state-inner">
          <svg class="empty-state-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
          <span class="empty-state-title">${escapeHtml(title)}</span>
          ${desc ? `<span class="empty-state-desc">${escapeHtml(desc)}</span>` : ''}
        </div>
      </td>
    </tr>
  `;
}

function renderFilteredLedger() {
  ledgerTableBody.innerHTML = '';
  const failedToolbar = document.getElementById('failedToolbar');
  const failedSummaryLabel = document.getElementById('failedSummaryLabel');
  if (failedToolbar) failedToolbar.style.display = 'none';

  if (currentTab === 'failed') {
    const { erroredActive, ledgerFailed } = getFailedItemsCombined();
    const matchActive = erroredActive.filter(t => matchesSearchQuery(t.filename, t.category));
    const matchHist = ledgerFailed.filter(d => {
      const cat = getCategoryFromName(d.filename, d.info_hash != null);
      return matchesSearchQuery(d.filename, cat);
    });
    const totalVisible = matchActive.length + matchHist.length;
    if (failedToolbar && (erroredActive.length + ledgerFailed.length) > 0) {
      failedToolbar.style.display = 'flex';
      if (failedSummaryLabel) {
        const total = erroredActive.length + ledgerFailed.length;
        failedSummaryLabel.textContent = `${total} failed ${total === 1 ? 'download' : 'downloads'}`;
      }
    }
    if (totalVisible === 0) {
      renderEmptyState(
        searchQuery ? 'No matching failed downloads' : 'No failed downloads',
        searchQuery ? 'Try clearing the search box' : 'Any interrupted, 403/404, or errored downloads will appear here for retry or URL refresh'
      );
      return;
    }
    matchActive.forEach(task => renderActiveTaskRow(task));
    matchHist.forEach(dl => renderCompletedRow(dl));
    return;
  }

  if (currentTab === 'active') {
    const filteredActive = activeTasks.filter(t => {
      const isTor = t.url && t.url.startsWith('magnet:');
      const cat = t.category || getCategoryFromName(t.filename, isTor);
      return matchesSearchQuery(t.filename, cat);
    });
    if (filteredActive.length === 0) {
      renderEmptyState(
        searchQuery ? 'No matching active downloads' : 'No active downloads',
        searchQuery ? 'Try clearing the search box' : 'Downloads initiated in Chrome or added above will appear here'
      );
      return;
    }

    filteredActive.forEach(task => renderActiveTaskRow(task));
    return;
  }

  if (currentTab === 'completed') {
    const completedList = allDownloadsList.filter(d => {
      if (d.status !== 'completed') return false;
      const cat = getCategoryFromName(d.filename, d.info_hash != null);
      return matchesSearchQuery(d.filename, cat);
    });
    if (completedList.length === 0) {
      renderEmptyState(searchQuery ? 'No matching completed downloads' : 'No completed downloads');
      return;
    }

    completedList.forEach(dl => renderCompletedRow(dl));
    return;
  }

  if (currentTab === 'Torrents') {
    const torrentList = allDownloadsList.filter(d => d.info_hash != null && matchesSearchQuery(d.filename, 'Torrents'));
    if (torrentList.length === 0) {
      renderEmptyState('No torrents recorded');
      return;
    }
    torrentList.forEach(dl => renderCompletedRow(dl));
    return;
  }

  if (currentTab === 'all') {
    const filteredActive = activeTasks.filter(t => matchesSearchQuery(t.filename, t.category));
    const filteredHist = allDownloadsList.filter(d => {
      const cat = getCategoryFromName(d.filename, d.info_hash != null);
      return matchesSearchQuery(d.filename, cat);
    });
    if (filteredActive.length === 0 && filteredHist.length === 0) {
      renderEmptyState('No downloads recorded');
      return;
    }

    filteredActive.forEach(task => renderActiveTaskRow(task));
    filteredHist.forEach(dl => {
      const isAlreadyActive = activeTasks.some(t => t.filename === dl.filename && t.destinationPath === dl.file_path);
      if (!isAlreadyActive) {
        renderCompletedRow(dl);
      }
    });
    return;
  }

  // Category filter
  const categoryItems = allDownloadsList.filter(d => {
    const cat = getCategoryFromName(d.filename, d.info_hash != null);
    return cat.toLowerCase() === currentTab.toLowerCase() && matchesSearchQuery(d.filename, cat);
  });

  if (categoryItems.length === 0) {
    renderEmptyState(`No files in ${currentTab}`);
    return;
  }

  categoryItems.forEach(dl => renderCompletedRow(dl));
}

function renderActiveTaskRow(task) {
  const tr = document.createElement('tr');
  tr.id = `row-task-${task.id}`;
  if (task.id === currentActiveTaskId) {
    tr.classList.add('selected-active-row');
  }
  tr.style.cursor = 'pointer';
  tr.title = 'View stream allocation';
  tr.onclick = (e) => {
    if (e.target.closest('button')) return;
    window.selectHeroTask(task.id);
  };

  const isTorrent = task.url && task.url.startsWith('magnet:');
  const category = task.category || getCategoryFromName(task.filename, isTorrent);
  const snap = task.snapshot || {};
  const isError = snap.isError === true;
  const pct = snap.progressPercent || 0;
  const mbps = (snap.totalSpeed || 0) / (1024 * 1024);
  let etaStr = '--:--';
  if (isError) {
    etaStr = 'Error';
  } else if (task.isQueued) {
    etaStr = 'Queued';
  } else if (task.isPaused) {
    etaStr = 'Paused';
  } else if (snap.etaSeconds != null && snap.totalSpeed > 0) {
    const mins = Math.floor(snap.etaSeconds / 60);
    const secs = snap.etaSeconds % 60;
    etaStr = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  const speedStr = (isError || task.isPaused || task.isQueued) ? '0.0 MB/s' : `${mbps.toFixed(1)} MB/s`;
  const sizeStr = `${formatBytes(snap.totalDownloaded || 0)} / ${formatBytes(snap.totalSize || 0)}`;

  let statusText = 'Downloading';
  let badgeClass = 'badge-in_progress';
  let rowState = 'active';
  if (isError) {
    statusText = 'Failed';
    badgeClass = 'badge-error';
    rowState = 'error';
  } else if (task.isQueued) {
    statusText = 'Queued';
    badgeClass = 'badge-queued';
    rowState = 'queued';
  } else if (task.isPaused) {
    statusText = 'Paused';
    badgeClass = 'badge-paused';
    rowState = 'paused';
  }

  const refreshBtnHtml = `<button class="btn-action-icon btn-folder" onclick="openRefreshUrlModal('${task.id}')" title="Refresh expired link"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg></button>`;
  const errReason = isError ? (snap.errorMessage || 'Download error') : '';
  const subLabel = errReason ? `${category} • ${errReason}` : category;

  tr.innerHTML = `
    <td>
      <div class="file-cell">
        <div class="file-icon">${getCategoryIconSvg(category, isTorrent)}</div>
        <div class="file-title-stack">
          <div class="file-meta-name" title="${escapeHtml(task.filename)}">${escapeHtml(task.filename)}</div>
          <div class="file-meta-sub${errReason ? ' is-error' : ''}" title="${escapeHtml(errReason || category)}">${escapeHtml(subLabel)}</div>
        </div>
      </div>
    </td>
    <td class="mono-cell" id="size-${task.id}">${sizeStr}</td>
    <td>
      <div class="progress-cell">
        <div class="progress-header-sm">
          <span class="badge-tag ${badgeClass}" id="badge-${task.id}" title="${escapeHtml(snap.errorMessage || '')}">
            ${statusText}
          </span>
          <span class="progress-pct-mono" id="pct-${task.id}">${pct.toFixed(1)}%</span>
        </div>
        <div class="progress-track-sm">
          <div class="progress-fill-sm" id="fill-${task.id}" style="width: ${Math.min(100, Math.max(0, pct))}%; ${isError ? 'background: var(--status-error);' : ''}"></div>
        </div>
      </div>
    </td>
    <td class="mono-cell" id="eta-${task.id}">${etaStr}</td>
    <td class="mono-cell" id="speed-${task.id}">${speedStr}</td>
    <td style="text-align: right; white-space: nowrap;" id="action-${task.id}" data-state="${rowState}">
      ${isError
        ? `<button class="btn-action-icon btn-resume" onclick="resumeTask('${task.id}')" title="Retry download"><svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg><span>Retry</span></button>${refreshBtnHtml}`
        : (task.isQueued
            ? `<button class="btn-action-icon btn-resume" onclick="resumeTask('${task.id}')" title="Start now"><svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg><span>Start</span></button>`
            : (task.isPaused
                ? `<button class="btn-action-icon btn-resume" onclick="resumeTask('${task.id}')" title="Resume"><svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg><span>Resume</span></button>${refreshBtnHtml}`
                : `<button class="btn-action-icon btn-pause" onclick="pauseTask('${task.id}')" title="Pause"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg><span>Pause</span></button>`
              )
          )
      }
      <button class="btn-action-icon btn-cancel" onclick="cancelTask('${task.id}')" title="Cancel">
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
      </button>
    </td>
  `;

  tr.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showRowContextMenu(e, { type: 'active', task });
  });

  ledgerTableBody.appendChild(tr);
}

function renderCompletedRow(dl) {
  const tr = document.createElement('tr');
  const isTorrent = dl.info_hash != null;
  const sizeStr = formatBytes(dl.file_size);
  const category = getCategoryFromName(dl.filename, isTorrent);
  const isTsFile = (dl.filename || '').toLowerCase().endsWith('.ts');
  const isCompleted = dl.status === 'completed';

  let statusHtml = '<span class="badge-tag badge-completed">Complete</span>';
  if (!isCompleted) {
    if (dl.status === 'failed') statusHtml = '<span class="badge-tag badge-error">Failed</span>';
    else if (dl.status === 'paused') statusHtml = '<span class="badge-tag badge-paused">Paused</span>';
    else statusHtml = `<span class="badge-tag badge-queued">${escapeHtml(dl.status || 'Incomplete')}</span>`;
  }

  const errReason = (!isCompleted && dl.status === 'failed' && dl.error_message) ? dl.error_message : '';
  const subLabel = errReason ? `${category} • ${errReason}` : category;

  tr.innerHTML = `
    <td>
      <div class="file-cell">
        <div class="file-icon">${getCategoryIconSvg(category, isTorrent)}</div>
        <div class="file-title-stack">
          <div class="file-meta-name" title="${escapeHtml(dl.filename)}">${escapeHtml(dl.filename)}</div>
          <div class="file-meta-sub${errReason ? ' is-error' : ''}" title="${escapeHtml(errReason || category)}">${escapeHtml(subLabel)}</div>
        </div>
      </div>
    </td>
    <td class="mono-cell">${sizeStr}</td>
    <td>
      ${statusHtml}
    </td>
    <td class="mono-cell" style="color: var(--text-muted);">${dl.status === 'failed' ? 'Error' : '—'}</td>
    <td class="mono-cell" style="color: var(--text-muted);">—</td>
    <td style="text-align: right; white-space: nowrap;">
      ${dl.status === 'failed' ? `
        <button class="btn-action-icon btn-resume" onclick="retryLedgerById(${dl.id})" title="Retry download">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
          <span>Retry</span>
        </button>
      ` : ''}
      ${!isCompleted && !isTorrent ? `
        <button class="btn-action-icon btn-folder" onclick="openRefreshUrlModal(null, ${dl.id})" title="Refresh download address">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
        </button>
      ` : ''}
      ${isTsFile && isCompleted ? `
        <button class="btn-action-icon btn-resume" onclick="convertTsById(${dl.id}, this)" title="Convert .ts to .mp4">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path></svg>
          <span>To MP4</span>
        </button>
      ` : ''}
      ${isCompleted ? `
        <button class="btn-action-icon btn-open" onclick="openFileById(${dl.id}, this)" title="Open file">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
          <span>Open</span>
        </button>
        <button class="btn-action-icon btn-folder" onclick="revealFolderById(${dl.id}, this)" title="Show in folder">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
          <span>Folder</span>
        </button>
      ` : `
        <button class="btn-action-icon btn-cancel" onclick="deleteLedgerById(${dl.id})" title="Remove from list">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
      `}
    </td>
  `;

  tr.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showRowContextMenu(e, { type: 'ledger', dl });
  });

  ledgerTableBody.appendChild(tr);
}

function getCategoryFromName(filename, isTorrent) {
  if (isTorrent) return 'Torrents';
  const ext = (filename || '').split('.').pop().toLowerCase();
  const map = {
    exe: 'Programs', msi: 'Programs', apk: 'Programs', bat: 'Programs', dmg: 'Programs',
    zip: 'Compressed', rar: 'Compressed', '7z': 'Compressed', iso: 'Compressed', tar: 'Compressed', gz: 'Compressed',
    mp4: 'Video', mkv: 'Video', avi: 'Video', webm: 'Video', mov: 'Video', m4v: 'Video', ts: 'Video',
    mp3: 'Music', wav: 'Music', flac: 'Music', m4a: 'Music', ogg: 'Music', aac: 'Music',
    pdf: 'Documents', doc: 'Documents', docx: 'Documents', xlsx: 'Documents', pptx: 'Documents', txt: 'Documents'
  };
  return map[ext] || 'General';
}

// 4. Sidebar Tab Switching & List Search
window.switchSidebarTab = function(tabName) {
  document.querySelectorAll('#categoryTabs .tab').forEach(t => {
    t.classList.toggle('active', t.dataset.tab === tabName);
  });
  currentTab = tabName || 'active';
  renderFilteredLedger();
};

document.querySelectorAll('#categoryTabs .tab').forEach(tab => {
  tab.addEventListener('click', () => {
    window.switchSidebarTab(tab.dataset.tab);
  });
});

const listSearchInput = document.getElementById('listSearchInput');
if (listSearchInput) {
  listSearchInput.addEventListener('input', () => {
    searchQuery = listSearchInput.value.trim();
    renderFilteredLedger();
  });
}

// 5. Actions: Pause, Resume, Cancel
window.pauseTask = async (taskId) => {
  try {
    await fetch(`${API_BASE}/api/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId })
    });
    await pollActiveTelemetry();
  } catch (err) {
    console.error('Pause failed:', err);
  }
};

window.resumeTask = async (taskId) => {
  try {
    await fetch(`${API_BASE}/api/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId })
    });
    await pollActiveTelemetry();
  } catch (err) {
    console.error('Resume failed:', err);
  }
};

window.cancelTask = async (taskId) => {
  try {
    await fetch(`${API_BASE}/api/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId })
    });
    await pollActiveTelemetry();
    await refreshLedger();
  } catch (err) {
    console.error('Cancel failed:', err);
  }
};

window.retryLedgerById = async (ledgerId) => {
  try {
    await fetch(`${API_BASE}/api/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ledgerId })
    });
    await pollActiveTelemetry();
    await refreshLedger();
  } catch (err) {
    console.error('Retry failed:', err);
  }
};

window.deleteLedgerById = async (id) => {
  try {
    await fetch(`${API_BASE}/api/downloads/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id })
    });
    await pollActiveTelemetry();
    await refreshLedger();
  } catch (err) {
    console.error('Delete failed:', err);
  }
};

window.retryAllFailed = async () => {
  const { erroredActive, ledgerFailed } = getFailedItemsCombined();
  for (const t of erroredActive) {
    await fetch(`${API_BASE}/api/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: t.id })
    }).catch(() => {});
  }
  for (const d of ledgerFailed) {
    await fetch(`${API_BASE}/api/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ledgerId: d.id })
    }).catch(() => {});
  }
  await pollActiveTelemetry();
  await refreshLedger();
};

window.clearAllFailed = async () => {
  await fetch(`${API_BASE}/api/downloads/clear-failed`, { method: 'POST' }).catch(() => {});
  await pollActiveTelemetry();
  await refreshLedger();
};

window.toggleActivePause = () => {
  if (!currentActiveTaskId) return;
  const task = activeTasks.find(t => t.id === currentActiveTaskId);
  if (task && task.isPaused) {
    window.resumeTask(currentActiveTaskId);
  } else {
    window.pauseTask(currentActiveTaskId);
  }
};

window.selectHeroTask = (taskId) => {
  currentActiveTaskId = taskId;
  pollActiveTelemetry();
};

window.cancelActiveTask = () => {
  if (currentActiveTaskId) {
    window.cancelTask(currentActiveTaskId);
  }
};

// 6. Open File & Reveal Folder Actions
window.openFileById = async (id, btn) => {
  if (btn) {
    const origHtml = btn.innerHTML;
    btn.innerHTML = `<span>Opening...</span>`;
    setTimeout(() => { btn.innerHTML = origHtml; }, 1000);
  }
  const dl = allDownloadsList.find(d => String(d.id) === String(id));
  const targetPath = dl ? (dl.file_path || '') : '';
  try {
    await fetch(`${API_BASE}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'OPEN_FILE', id: Number(id), targetPath })
    });
  } catch (err) {
    console.error('Failed to open file:', err);
  }
};

window.revealFolderById = async (id, btn) => {
  if (btn) {
    const origHtml = btn.innerHTML;
    btn.innerHTML = `<span>Locating...</span>`;
    setTimeout(() => { btn.innerHTML = origHtml; }, 1000);
  }
  const dl = allDownloadsList.find(d => String(d.id) === String(id));
  const targetPath = dl ? (dl.file_path || '') : '';
  try {
    await fetch(`${API_BASE}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'REVEAL_FOLDER', id: Number(id), targetPath })
    });
  } catch (err) {
    console.error('Failed to reveal folder:', err);
  }
};

window.openFile = async (filePath) => {
  await fetch(`${API_BASE}/api/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'OPEN_FILE', targetPath: filePath })
  });
};

window.revealFolder = async (filePath) => {
  await fetch(`${API_BASE}/api/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'REVEAL_FOLDER', targetPath: filePath })
  });
};

window.openMdmFolder = async () => {
  await fetch(`${API_BASE}/api/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'OPEN_MDM_ROOT' })
  });
};

// 7. Manual Add & Global Shortcuts
addBtn.addEventListener('click', handleManualAdd);
targetInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') handleManualAdd();
});

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    targetInput.focus();
    targetInput.select();
  }
});

async function handleManualAdd() {
  const target = targetInput.value.trim();
  if (!target) return;

  addBtn.disabled = true;
  addBtn.innerHTML = `<span>Adding...</span>`;

  try {
    if (target.startsWith('magnet:')) {
      await fetch(`${API_BASE}/api/torrent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ magnetUri: target, force: true })
      });
    } else {
      await fetch(`${API_BASE}/api/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: target, force: true })
      });
    }

    targetInput.value = '';
    window.switchSidebarTab('active');

    await pollActiveTelemetry();
    await refreshLedger();
  } catch (err) {
    alert('Error: ' + err.message);
  } finally {
    addBtn.disabled = false;
    addBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"></path><polyline points="7 11 12 16 17 11"></polyline><path d="M5 20h14"></path></svg>`;
  }
}

// Utilities
function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function escapeJs(str) {
  if (!str) return '';
  return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// 8. Settings Modal & Configuration Persistence
const settingsOverlay = document.getElementById('settingsOverlay');
const openSettingsBtn = document.getElementById('openSettingsBtn');
const closeSettingsBtn = document.getElementById('closeSettingsBtn');
const cancelSettingsBtn = document.getElementById('cancelSettingsBtn');
const saveSettingsBtn = document.getElementById('saveSettingsBtn');
const resetSettingsBtn = document.getElementById('resetSettingsBtn');
const browseDirBtn = document.getElementById('browseDirBtn');
const settingsSaveStatus = document.getElementById('settingsSaveStatus');

const settingInputs = {
  theme: document.getElementById('settingTheme'),
  downloadDir: document.getElementById('settingDownloadDir'),
  categorizeFolders: document.getElementById('settingCategorize'),
  maxConnections: document.getElementById('settingMaxConnections'),
  maxConcurrentDownloads: document.getElementById('settingMaxConcurrent'),
  speedLimitKbps: document.getElementById('settingSpeedLimit'),
  defaultVideoQuality: document.getElementById('settingDefaultQuality'),
  showFloatingGrabber: document.getElementById('settingShowGrabber'),
  showOnThumbnails: document.getElementById('settingShowThumbnails'),
  autoIntercept: document.getElementById('settingAutoIntercept'),
  autoRemuxTs: document.getElementById('settingAutoRemuxTs'),
  askBeforeDownload: document.getElementById('settingAskBeforeDownload'),
  focusOnIntercept: document.getElementById('settingFocusOnIntercept'),
  duplicateCheck: document.getElementById('settingDuplicateCheck'),
  launchAtStartup: document.getElementById('settingLaunchAtStartup'),
  startMinimizedAtStartup: document.getElementById('settingStartMinimizedAtStartup')
};

function populateSettingsForm(s) {
  if (!s) return;
  if (s.theme) applyTheme(s.theme);
  if (settingInputs.theme) settingInputs.theme.value = s.theme === 'light' ? 'light' : 'dark';
  if (settingInputs.downloadDir) settingInputs.downloadDir.value = s.downloadDir || '';
  if (settingInputs.categorizeFolders) settingInputs.categorizeFolders.checked = s.categorizeFolders !== false;
  if (settingInputs.maxConnections) settingInputs.maxConnections.value = String(s.maxConnections || 8);
  if (settingInputs.maxConcurrentDownloads) settingInputs.maxConcurrentDownloads.value = String(s.maxConcurrentDownloads || 4);
  if (settingInputs.speedLimitKbps) settingInputs.speedLimitKbps.value = String(s.speedLimitKbps || 0);
  if (settingInputs.defaultVideoQuality) settingInputs.defaultVideoQuality.value = s.defaultVideoQuality || 'best';
  if (settingInputs.showFloatingGrabber) settingInputs.showFloatingGrabber.checked = s.showFloatingGrabber !== false;
  if (settingInputs.showOnThumbnails) settingInputs.showOnThumbnails.checked = s.showOnThumbnails !== false;
  if (settingInputs.autoIntercept) settingInputs.autoIntercept.checked = s.autoIntercept !== false;
  if (settingInputs.autoRemuxTs) settingInputs.autoRemuxTs.checked = s.autoRemuxTs !== false;
  if (settingInputs.askBeforeDownload) settingInputs.askBeforeDownload.checked = s.askBeforeDownload !== false;
  if (settingInputs.focusOnIntercept) settingInputs.focusOnIntercept.checked = s.focusOnIntercept === true;
  if (settingInputs.duplicateCheck) settingInputs.duplicateCheck.checked = s.duplicateCheck !== false;
  if (settingInputs.launchAtStartup) settingInputs.launchAtStartup.checked = s.launchAtStartup !== false;
  if (settingInputs.startMinimizedAtStartup) settingInputs.startMinimizedAtStartup.checked = s.startMinimizedAtStartup !== false;
}

const settingAppVersion = document.getElementById('settingAppVersion');
const settingUpdateStatus = document.getElementById('settingUpdateStatus');
const checkUpdateBtn = document.getElementById('checkUpdateBtn');
const installUpdateBtn = document.getElementById('installUpdateBtn');

function renderAppUpdateState(u) {
  if (!u) return;
  if (settingAppVersion && u.version) settingAppVersion.textContent = `v${u.version}`;
  if (settingUpdateStatus) {
    if (!u.isPackaged) {
      settingUpdateStatus.textContent = 'Running from source — install the .exe build to enable OTA updates';
    } else if (u.status === 'checking') {
      settingUpdateStatus.textContent = 'Checking GitHub releases for updates...';
    } else if (u.status === 'downloading') {
      const pct = Number.isFinite(u.progressPercent) ? Math.round(u.progressPercent) : 0;
      settingUpdateStatus.textContent = `Downloading v${u.latestVersion || ''} in background (${pct}%)...`;
    } else if (u.status === 'downloaded') {
      settingUpdateStatus.textContent = `v${u.latestVersion || ''} downloaded and ready — will auto-install on next restart`;
    } else if (u.status === 'up-to-date') {
      settingUpdateStatus.textContent = 'You are on the latest version (silent OTA enabled)';
    } else if (u.status === 'error') {
      settingUpdateStatus.textContent = `Update check error: ${u.error || 'network failure'}`;
    } else {
      settingUpdateStatus.textContent = 'Silent background updates auto-install when you restart MDM';
    }
  }
  if (installUpdateBtn) {
    installUpdateBtn.style.display = u.status === 'downloaded' ? 'inline-flex' : 'none';
  }
  if (checkUpdateBtn) {
    checkUpdateBtn.disabled = u.status === 'checking' || u.status === 'downloading';
  }
}

async function refreshAppUpdateState() {
  try {
    const res = await fetch(`${API_BASE}/api/app-update`);
    if (res.ok) renderAppUpdateState(await res.json());
  } catch {}
}

if (checkUpdateBtn) {
  checkUpdateBtn.addEventListener('click', async () => {
    checkUpdateBtn.disabled = true;
    if (settingUpdateStatus) settingUpdateStatus.textContent = 'Checking GitHub releases...';
    try {
      const res = await fetch(`${API_BASE}/api/app-update/check`, { method: 'POST' });
      if (res.ok) renderAppUpdateState(await res.json());
    } catch {}
  });
}

if (installUpdateBtn) {
  installUpdateBtn.addEventListener('click', async () => {
    installUpdateBtn.disabled = true;
    try {
      await fetch(`${API_BASE}/api/app-update/install`, { method: 'POST' });
    } catch {}
  });
}

async function openSettingsModal() {
  if (!settingsOverlay) return;
  if (settingsSaveStatus) settingsSaveStatus.textContent = '';
  refreshAppUpdateState();
  try {
    const res = await fetch(`${API_BASE}/api/settings`);
    if (res.ok) {
      const s = await res.json();
      populateSettingsForm(s);
    }
  } catch (err) {
    console.warn('[MDM] Could not load settings:', err);
  }
  settingsOverlay.style.display = 'flex';
}

function closeSettingsModal() {
  if (settingsOverlay) settingsOverlay.style.display = 'none';
}

if (openSettingsBtn) openSettingsBtn.addEventListener('click', openSettingsModal);
const toolbarSettingsBtn = document.getElementById('toolbarSettingsBtn');
const topOptionsBtn = document.getElementById('topOptionsBtn');
if (toolbarSettingsBtn) toolbarSettingsBtn.addEventListener('click', openSettingsModal);
if (topOptionsBtn) topOptionsBtn.addEventListener('click', openSettingsModal);
if (closeSettingsBtn) closeSettingsBtn.addEventListener('click', closeSettingsModal);
if (cancelSettingsBtn) cancelSettingsBtn.addEventListener('click', closeSettingsModal);
if (settingsOverlay) {
  settingsOverlay.addEventListener('click', (e) => {
    if (e.target === settingsOverlay) closeSettingsModal();
  });
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && settingsOverlay && settingsOverlay.style.display === 'flex') {
    closeSettingsModal();
  }
});

if (browseDirBtn) {
  browseDirBtn.addEventListener('click', async () => {
    browseDirBtn.disabled = true;
    browseDirBtn.textContent = 'Opening...';
    try {
      const res = await fetch(`${API_BASE}/api/settings/browse-folder`, { method: 'POST' });
      const data = await res.json();
      if (!data.canceled && data.path && settingInputs.downloadDir) {
        settingInputs.downloadDir.value = data.path;
      }
    } catch (err) {
      console.warn('[MDM] Folder picker failed:', err);
    } finally {
      browseDirBtn.disabled = false;
      browseDirBtn.textContent = 'Browse...';
    }
  });
}

if (saveSettingsBtn) {
  saveSettingsBtn.addEventListener('click', async () => {
    saveSettingsBtn.disabled = true;
    const payload = {
      theme: settingInputs.theme ? settingInputs.theme.value : (document.documentElement.getAttribute('data-theme') || 'dark'),
      downloadDir: settingInputs.downloadDir ? settingInputs.downloadDir.value.trim() : '',
      categorizeFolders: settingInputs.categorizeFolders ? settingInputs.categorizeFolders.checked : true,
      maxConnections: settingInputs.maxConnections ? parseInt(settingInputs.maxConnections.value, 10) : 8,
      maxConcurrentDownloads: settingInputs.maxConcurrentDownloads ? parseInt(settingInputs.maxConcurrentDownloads.value, 10) : 4,
      speedLimitKbps: settingInputs.speedLimitKbps ? Math.max(0, parseInt(settingInputs.speedLimitKbps.value, 10) || 0) : 0,
      defaultVideoQuality: settingInputs.defaultVideoQuality ? settingInputs.defaultVideoQuality.value : 'best',
      showFloatingGrabber: settingInputs.showFloatingGrabber ? settingInputs.showFloatingGrabber.checked : true,
      showOnThumbnails: settingInputs.showOnThumbnails ? settingInputs.showOnThumbnails.checked : true,
      autoIntercept: settingInputs.autoIntercept ? settingInputs.autoIntercept.checked : true,
      autoRemuxTs: settingInputs.autoRemuxTs ? settingInputs.autoRemuxTs.checked : true,
      askBeforeDownload: settingInputs.askBeforeDownload ? settingInputs.askBeforeDownload.checked : true,
      focusOnIntercept: settingInputs.focusOnIntercept ? settingInputs.focusOnIntercept.checked : false,
      duplicateCheck: settingInputs.duplicateCheck ? settingInputs.duplicateCheck.checked : true,
      launchAtStartup: settingInputs.launchAtStartup ? settingInputs.launchAtStartup.checked : true,
      startMinimizedAtStartup: settingInputs.startMinimizedAtStartup ? settingInputs.startMinimizedAtStartup.checked : true
    };
    try {
      const res = await fetch(`${API_BASE}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        const saved = await res.json();
        populateSettingsForm(saved);
        if (settingsSaveStatus) settingsSaveStatus.textContent = 'Saved';
        setTimeout(() => {
          closeSettingsModal();
        }, 450);
      }
    } catch (err) {
      if (settingsSaveStatus) settingsSaveStatus.textContent = 'Failed to save';
    } finally {
      saveSettingsBtn.disabled = false;
    }
  });
}

if (resetSettingsBtn) {
  resetSettingsBtn.addEventListener('click', async () => {
    try {
      const res = await fetch(`${API_BASE}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reset: true })
      });
      if (res.ok) {
        const saved = await res.json();
        populateSettingsForm(saved);
        if (settingsSaveStatus) {
          settingsSaveStatus.textContent = 'Reset to defaults';
          setTimeout(() => {
            if (settingsSaveStatus.textContent === 'Reset to defaults') settingsSaveStatus.textContent = '';
          }, 2000);
        }
      }
    } catch {}
  });
}

// 9. Queue Controls, IDM-Style Refresh Download Address & Batch Import Modals
let activeRefreshTaskId = null;
let activeRefreshLedgerId = null;
let refreshWaitPollTimer = null;

window.startQueue = async function() {
  await fetch(`${API_BASE}/api/queue/start-all`, { method: 'POST' });
  await pollActiveTelemetry();
};

window.pauseQueue = async function() {
  await fetch(`${API_BASE}/api/queue/pause-all`, { method: 'POST' });
  await pollActiveTelemetry();
};

function stopRefreshWaitPoll() {
  if (refreshWaitPollTimer) {
    clearInterval(refreshWaitPollTimer);
    refreshWaitPollTimer = null;
  }
}

window.openRefreshUrlModal = function(taskId, ledgerId = null) {
  hideRowContextMenu();
  const task = taskId ? activeTasks.find(t => t.id === taskId) : null;
  const dl = (!task && ledgerId) ? allDownloadsList.find(d => d.id === Number(ledgerId)) : null;

  activeRefreshTaskId = task ? task.id : null;
  activeRefreshLedgerId = (task && task.ledgerId) ? task.ledgerId : (ledgerId || (dl ? dl.id : null));

  const overlay = document.getElementById('refreshUrlOverlay');
  const label = document.getElementById('refreshFileLabel');
  const input = document.getElementById('refreshUrlInput');
  const refInput = document.getElementById('refreshReferrerInput');
  const banner = document.getElementById('refreshWaitBanner');
  const hint = document.getElementById('refreshStatusHint');
  const openBtn = document.getElementById('btnOpenRefreshPage');

  if (label) label.textContent = (task && task.filename) || (dl && dl.filename) || 'Download item';
  if (input) input.value = (task && task.url) || (dl && dl.url) || '';
  if (refInput) refInput.value = (task && task.referrer) || (dl && dl.referrer) || '';
  if (banner) banner.style.display = 'none';
  if (hint) hint.textContent = '';
  if (openBtn) {
    openBtn.disabled = false;
    openBtn.textContent = 'Open Page';
  }
  stopRefreshWaitPoll();

  if (overlay) overlay.style.display = 'flex';
  if (input) {
    input.focus();
    input.select();
  }
};

window.closeRefreshUrlModal = function() {
  stopRefreshWaitPoll();
  fetch(`${API_BASE}/api/refresh-wait/cancel`, { method: 'POST' }).catch(() => {});
  const overlay = document.getElementById('refreshUrlOverlay');
  if (overlay) overlay.style.display = 'none';
  activeRefreshTaskId = null;
  activeRefreshLedgerId = null;
};

window.startBrowserRefreshCapture = async function() {
  const refInput = document.getElementById('refreshReferrerInput');
  const urlInput = document.getElementById('refreshUrlInput');
  const banner = document.getElementById('refreshWaitBanner');
  const hint = document.getElementById('refreshStatusHint');
  const openBtn = document.getElementById('btnOpenRefreshPage');

  const referrer = refInput ? refInput.value.trim() : '';
  const oldUrl = urlInput ? urlInput.value.trim() : '';

  if (openBtn) {
    openBtn.disabled = true;
    openBtn.textContent = 'Waiting...';
  }
  if (banner) banner.style.display = 'flex';
  if (hint) hint.textContent = 'Listening for link...';

  try {
    await fetch(`${API_BASE}/api/refresh-wait/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        taskId: activeRefreshTaskId,
        ledgerId: activeRefreshLedgerId,
        referrer,
        oldUrl,
        openBrowser: true
      })
    });

    stopRefreshWaitPoll();
    refreshWaitPollTimer = setInterval(async () => {
      try {
        const res = await fetch(`${API_BASE}/api/refresh-wait/status`);
        if (!res.ok) return;
        const status = await res.json();
        if (status.resolved) {
          stopRefreshWaitPoll();
          const overlay = document.getElementById('refreshUrlOverlay');
          if (overlay) overlay.style.display = 'none';
          activeRefreshTaskId = null;
          activeRefreshLedgerId = null;
          await pollActiveTelemetry();
          await refreshLedger();
        }
      } catch {}
    }, 400);
  } catch {
    if (hint) hint.textContent = 'Could not start capture';
    if (openBtn) {
      openBtn.disabled = false;
      openBtn.textContent = 'Open Page';
    }
  }
};

window.submitRefreshUrl = async function() {
  const input = document.getElementById('refreshUrlInput');
  const refInput = document.getElementById('refreshReferrerInput');
  const newUrl = input ? input.value.trim() : '';
  const newReferrer = refInput ? refInput.value.trim() : '';
  if ((!activeRefreshTaskId && !activeRefreshLedgerId) || !newUrl) return;
  const btn = document.getElementById('confirmRefreshUrlBtn');
  if (btn) btn.disabled = true;
  try {
    await fetch(`${API_BASE}/api/refresh-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        taskId: activeRefreshTaskId,
        ledgerId: activeRefreshLedgerId,
        newUrl,
        newReferrer
      })
    });
    window.closeRefreshUrlModal();
    await pollActiveTelemetry();
    await refreshLedger();
  } finally {
    if (btn) btn.disabled = false;
  }
};

function hideRowContextMenu() {
  const menu = document.getElementById('rowContextMenu');
  if (menu) menu.style.display = 'none';
}

function showRowContextMenu(e, item) {
  const menu = document.getElementById('rowContextMenu');
  if (!menu) return;
  menu.innerHTML = '';

  const addEntry = (label, onClick, { danger = false } = {}) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `row-context-item${danger ? ' danger' : ''}`;
    btn.textContent = label;
    btn.onclick = () => {
      hideRowContextMenu();
      onClick();
    };
    menu.appendChild(btn);
  };
  const addSep = () => {
    const sep = document.createElement('div');
    sep.className = 'row-context-sep';
    menu.appendChild(sep);
  };

  if (item.type === 'active') {
    const t = item.task;
    if (t.isPaused || t.isQueued || (t.snapshot && t.snapshot.isError)) {
      addEntry('Resume Download', () => resumeTask(t.id));
    } else {
      addEntry('Pause Download', () => pauseTask(t.id));
    }
    addEntry('Refresh Download Address', () => openRefreshUrlModal(t.id, t.ledgerId || null));
    addSep();
    if (t.url) {
      addEntry('Copy Download URL', () => navigator.clipboard?.writeText(t.url).catch(() => {}));
    }
    addEntry('Cancel Download', () => cancelTask(t.id), { danger: true });
  } else if (item.type === 'ledger') {
    const dl = item.dl;
    const isCompleted = dl.status === 'completed';
    if (isCompleted) {
      addEntry('Open File', () => openFileById(dl.id, null));
    } else {
      if (dl.status === 'failed') {
        addEntry('Retry Download', () => retryLedgerById(dl.id));
      }
      if (dl.info_hash == null) {
        addEntry('Refresh Download Address', () => openRefreshUrlModal(null, dl.id));
      }
    }
    addEntry('Show in Folder', () => revealFolderById(dl.id, null));
    if (dl.url) {
      addSep();
      addEntry('Copy Download URL', () => navigator.clipboard?.writeText(dl.url).catch(() => {}));
    }
    if (!isCompleted) {
      addEntry('Remove from Failed List', () => deleteLedgerById(dl.id), { danger: true });
    }
  }

  menu.style.display = 'flex';
  const mw = 220;
  const mh = menu.offsetHeight || 160;
  const x = Math.min(e.clientX, window.innerWidth - mw - 8);
  const y = Math.min(e.clientY, window.innerHeight - mh - 8);
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;
}

document.addEventListener('click', (e) => {
  const menu = document.getElementById('rowContextMenu');
  if (menu && menu.style.display !== 'none' && !menu.contains(e.target)) {
    hideRowContextMenu();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideRowContextMenu();
});

window.openBatchModal = function() {
  const overlay = document.getElementById('batchOverlay');
  const input = document.getElementById('batchUrlsInput');
  if (overlay) overlay.style.display = 'flex';
  if (input) input.focus();
};

window.closeBatchModal = function() {
  const overlay = document.getElementById('batchOverlay');
  if (overlay) overlay.style.display = 'none';
};

window.submitBatchUrls = async function() {
  const input = document.getElementById('batchUrlsInput');
  const raw = input ? input.value : '';
  const urls = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (urls.length === 0) return;

  const btn = document.getElementById('confirmBatchBtn');
  if (btn) btn.disabled = true;
  try {
    await fetch(`${API_BASE}/api/batch-download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls })
    });
    if (input) input.value = '';
    window.closeBatchModal();
    window.switchSidebarTab('active');
    await pollActiveTelemetry();
  } finally {
    if (btn) btn.disabled = false;
  }
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    window.closeRefreshUrlModal();
    window.closeBatchModal();
  }
});

window.convertTsById = async function(id, btn) {
  if (btn) {
    btn.disabled = true;
    const span = btn.querySelector('span');
    if (span) span.textContent = 'Converting...';
  }
  try {
    const res = await fetch(`${API_BASE}/api/convert-ts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, deleteOriginal: false })
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      alert(data.error || 'Conversion failed');
    } else {
      await refreshLedger();
    }
  } catch (err) {
    alert('Conversion error: ' + err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      const span = btn.querySelector('span');
      if (span) span.textContent = 'To MP4';
    }
  }
};

window.convertPickedTsFile = async function(btn) {
  if (btn) {
    btn.disabled = true;
    const span = btn.querySelector('span');
    if (span) span.textContent = 'Converting...';
  }
  try {
    const res = await fetch(`${API_BASE}/api/convert-ts/browse`, { method: 'POST' });
    const data = await res.json();
    if (data.error) {
      alert(data.error);
    } else if (!data.canceled) {
      await refreshLedger();
    }
  } catch (err) {
    alert('Conversion error: ' + err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      const span = btn.querySelector('span');
      if (span) span.textContent = 'Convert .ts';
    }
  }
};

// Initial Run
syncInitialSettings();
refreshDiskSpace();
refreshLedger();
pollActiveTelemetry();
setInterval(refreshLedger, 4000);
setInterval(refreshDiskSpace, 15000);
