const API_BASE = 'http://127.0.0.1:8765';
const params = new URLSearchParams(window.location.search);
const promptId = params.get('id');

let promptData = null;
let resolved = false;
let userEditedPath = false;

const infoView = document.getElementById('infoView');
const duplicateView = document.getElementById('duplicateView');
const infoFooter = document.getElementById('infoFooter');
const dupFooter = document.getElementById('dupFooter');

const dlUrl = document.getElementById('dlUrl');
const dlFilename = document.getElementById('dlFilename');
const dlCategory = document.getElementById('dlCategory');
const dlSaveAs = document.getElementById('dlSaveAs');
const browseBtn = document.getElementById('browseBtn');
const rememberPathCheck = document.getElementById('rememberPathCheck');
const rememberText = document.getElementById('rememberText');
const rememberPathPreview = document.getElementById('rememberPathPreview');
const diskAvailableText = document.getElementById('diskAvailableText');
const dlDescription = document.getElementById('dlDescription');
const typeIconBox = document.getElementById('typeIconBox');
const fileSizeText = document.getElementById('fileSizeText');
const fileCategoryBadge = document.getElementById('fileCategoryBadge');

async function syncDialogTheme() {
  try {
    const res = await fetch(`${API_BASE}/api/settings`);
    if (res.ok) {
      const s = await res.json();
      const mode = s && s.theme === 'light' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', mode);
      try { localStorage.setItem('mdm_theme', mode); } catch {}
    }
  } catch {}
}

const dupStateBadge = document.getElementById('dupStateBadge');
const dupTitle = document.getElementById('dupTitle');
const dupDesc = document.getElementById('dupDesc');
const dupLocationBox = document.getElementById('dupLocationBox');

function formatBytes(bytes) {
  if (!bytes || bytes <= 1) return '';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

function getCategorySvg(cat) {
  const map = {
    Video: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="2" width="20" height="20" rx="2.5"></rect><polygon points="10 8 16 12 10 16 10 8" fill="currentColor" stroke="none"></polygon></svg>`,
    Music: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`,
    Programs: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="4" width="20" height="16" rx="2"></rect><polyline points="7 15 10 12 7 9"></polyline><line x1="12" y1="15" x2="17" y2="15"></line></svg>`,
    Compressed: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="21 8 21 21 3 21 3 8"></polyline><rect x="1" y="3" width="22" height="5"></rect><line x1="10" y1="12" x2="14" y2="12"></line></svg>`,
    Documents: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`,
    Torrents: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3v7a6 6 0 0 0 12 0V3M4 3h4M16 3h4"></path></svg>`
  };
  return map[cat] || `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"></path><polyline points="13 2 13 9 20 9"></polyline></svg>`;
}

function updateSidebar(category, sizeBytes, probeDone) {
  typeIconBox.innerHTML = getCategorySvg(category);
  fileCategoryBadge.textContent = category || 'File';
  if (sizeBytes && sizeBytes > 1) {
    fileSizeText.textContent = formatBytes(sizeBytes);
  } else if (probeDone) {
    fileSizeText.textContent = promptData && promptData.isStreaming ? 'Stream' : 'Unknown';
  } else {
    fileSizeText.textContent = 'Probing...';
  }
}

function updateRememberPreview(category, fullPath) {
  rememberText.textContent = `Remember folder for "${category}"`;
  const lastSlash = Math.max(fullPath.lastIndexOf('\\'), fullPath.lastIndexOf('/'));
  rememberPathPreview.textContent = lastSlash > 0 ? fullPath.slice(0, lastSlash + 1) : fullPath;
  if (dlFilename && document.activeElement !== dlFilename) {
    const base = lastSlash >= 0 ? fullPath.slice(lastSlash + 1) : fullPath;
    if (base) dlFilename.value = base;
  }
}

function updateDiskAvailable(freeBytes) {
  if (!diskAvailableText) return;
  if (freeBytes && freeBytes > 0) {
    diskAvailableText.textContent = `Available: ${formatBytes(freeBytes)}`;
  } else {
    diskAvailableText.textContent = '';
  }
}

function showDownloadInfoView() {
  document.title = 'Download File Info';
  duplicateView.style.display = 'none';
  dupFooter.style.display = 'none';
  infoView.style.display = 'flex';
  infoFooter.style.display = 'flex';
}

function showDuplicateView(dup) {
  document.title = 'Duplicate File Detected';
  infoView.style.display = 'none';
  infoFooter.style.display = 'none';
  duplicateView.style.display = 'flex';
  dupFooter.style.display = 'flex';

  const state = dup.state || 'EXISTS';
  dupStateBadge.textContent = state === 'EXISTS' ? 'ALREADY ON DISK' : (state === 'MOVED' ? 'MOVED' : 'DELETED');
  dupTitle.textContent = dup.title || `Already downloaded "${promptData.filename}"`;

  const sizeNote = dup.existingSize ? ` (${formatBytes(dup.existingSize)})` : '';
  dupDesc.textContent = `${dup.description || 'This file already exists in your download ledger.'}${sizeNote}`;

  if (dup.location) {
    dupLocationBox.style.display = 'block';
    dupLocationBox.textContent = dup.location;
    document.getElementById('btnDupOpen').style.display = 'inline-block';
    document.getElementById('btnDupFolder').style.display = 'inline-block';
  } else {
    dupLocationBox.style.display = 'none';
    document.getElementById('btnDupOpen').style.display = 'none';
    document.getElementById('btnDupFolder').style.display = 'none';
  }
}

function applyPromptData(data, initial = false) {
  promptData = data;
  if (initial) {
    dlUrl.value = data.url || '';
    dlCategory.value = data.category || 'General';
    dlSaveAs.value = data.destinationPath || '';
    rememberPathCheck.checked = Boolean(data.rememberCategoryPath);
    updateRememberPreview(dlCategory.value, dlSaveAs.value);

    if (data.isDuplicate && data.duplicateInfo) {
      showDuplicateView(data.duplicateInfo);
    } else {
      showDownloadInfoView();
    }
  } else {
    if (!userEditedPath && data.destinationPath && dlSaveAs.value.endsWith('download.bin')) {
      dlSaveAs.value = data.destinationPath;
      dlCategory.value = data.category || dlCategory.value;
      updateRememberPreview(dlCategory.value, dlSaveAs.value);
    }
    if (data.isDuplicate && data.duplicateInfo && duplicateView.style.display === 'none' && !userEditedPath) {
      showDuplicateView(data.duplicateInfo);
    }
  }

  updateSidebar(dlCategory.value, data.fileSize, data.probeDone);
  if (data.availableDiskBytes) updateDiskAvailable(data.availableDiskBytes);
}

async function resolvePrompt(action) {
  if (resolved) return;
  resolved = true;
  try {
    await fetch(`${API_BASE}/api/prompt/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        promptId,
        action,
        url: dlUrl.value.trim(),
        category: dlCategory.value,
        destinationPath: dlSaveAs.value.trim(),
        description: dlDescription.value.trim(),
        rememberCategoryPath: rememberPathCheck.checked
      })
    });
  } catch {}
  window.close();
}

async function init() {
  syncDialogTheme();
  if (!promptId) return;
  try {
    const res = await fetch(`${API_BASE}/api/prompt?id=${encodeURIComponent(promptId)}`);
    if (!res.ok) return window.close();
    const data = await res.json();
    applyPromptData(data, true);

    if (!data.probeDone) {
      const poll = setInterval(async () => {
        try {
          const r = await fetch(`${API_BASE}/api/prompt?id=${encodeURIComponent(promptId)}`);
          if (!r.ok) return clearInterval(poll);
          const updated = await r.json();
          applyPromptData(updated, false);
          if (updated.probeDone) clearInterval(poll);
        } catch {
          clearInterval(poll);
        }
      }, 300);
    }
  } catch {}
}

if (dlFilename) {
  dlFilename.addEventListener('input', () => {
    userEditedPath = true;
    const cleanBase = dlFilename.value.replace(/[\\/:*?"<>|]/g, '_').trim();
    const cur = dlSaveAs.value || '';
    const lastSlash = Math.max(cur.lastIndexOf('\\'), cur.lastIndexOf('/'));
    const dirPart = lastSlash >= 0 ? cur.slice(0, lastSlash + 1) : '';
    if (cleanBase) {
      dlSaveAs.value = `${dirPart}${cleanBase}`;
      rememberPathPreview.textContent = dirPart || dlSaveAs.value;
    }
  });
}

dlSaveAs.addEventListener('input', () => {
  userEditedPath = true;
  updateRememberPreview(dlCategory.value, dlSaveAs.value);
});

dlCategory.addEventListener('change', async () => {
  const cat = dlCategory.value;
  updateSidebar(cat, promptData ? promptData.fileSize : null, promptData ? promptData.probeDone : true);
  try {
    const currentName = dlSaveAs.value.split(/[/\\]/).pop() || (promptData && promptData.filename) || 'download.bin';
    const res = await fetch(`${API_BASE}/api/prompt/category-dir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: cat, filename: currentName })
    });
    if (res.ok) {
      const info = await res.json();
      dlSaveAs.value = info.destinationPath;
      rememberPathCheck.checked = Boolean(info.remembered);
      updateRememberPreview(cat, info.destinationPath);
      if (info.availableDiskBytes) updateDiskAvailable(info.availableDiskBytes);
    }
  } catch {}
});

browseBtn.addEventListener('click', async () => {
  browseBtn.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/api/prompt/browse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPath: dlSaveAs.value })
    });
    const data = await res.json();
    if (!data.canceled && data.path) {
      userEditedPath = true;
      dlSaveAs.value = data.path;
      updateRememberPreview(dlCategory.value, data.path);
    }
  } catch {} finally {
    browseBtn.disabled = false;
  }
});

document.getElementById('btnStart').addEventListener('click', () => resolvePrompt('start'));
document.getElementById('btnLater').addEventListener('click', () => resolvePrompt('later'));
document.getElementById('btnCancel').addEventListener('click', () => resolvePrompt('cancel'));

document.getElementById('btnDupOpen').addEventListener('click', () => resolvePrompt('open_existing'));
document.getElementById('btnDupFolder').addEventListener('click', () => resolvePrompt('reveal_existing'));
document.getElementById('btnDupCancel').addEventListener('click', () => resolvePrompt('cancel'));
document.getElementById('btnDupSaveNew').addEventListener('click', () => {
  showDownloadInfoView();
  dlSaveAs.focus();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    resolvePrompt('cancel');
  } else if (e.key === 'Enter' && infoView.style.display !== 'none') {
    resolvePrompt('start');
  }
});

window.addEventListener('beforeunload', () => {
  if (!resolved && promptId) {
    navigator.sendBeacon(`${API_BASE}/api/prompt/resolve`, JSON.stringify({ promptId, action: 'cancel' }));
  }
});

init();
