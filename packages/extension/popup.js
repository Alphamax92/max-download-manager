const API_BASE = 'http://127.0.0.1:8765';

const statusBadge = document.getElementById('statusBadge');
const urlInput = document.getElementById('urlInput');
const downloadBtn = document.getElementById('downloadBtn');
const statusMsg = document.getElementById('statusMsg');

function showMsg(text, isError = false) {
  if (!statusMsg) return;
  statusMsg.textContent = text;
  statusMsg.style.color = isError ? '#ef4444' : '#10b981';
  setTimeout(() => {
    if (statusMsg.textContent === text) {
      statusMsg.textContent = '';
    }
  }, 3000);
}

function applyPopupTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
}

// Sync saved theme from MDM desktop daemon
fetch(`${API_BASE}/api/settings`, { signal: AbortSignal.timeout(1200) })
  .then(res => res.ok ? res.json() : null)
  .then(s => { if (s && s.theme) applyPopupTheme(s.theme); })
  .catch(() => {});

// Check daemon connection
fetch(`${API_BASE}/api/downloads`, { signal: AbortSignal.timeout(1500) })
  .then(res => res.json())
  .then(() => {
    statusBadge.textContent = 'Connected';
    statusBadge.className = 'badge connected';
  })
  .catch(() => {
    statusBadge.textContent = 'Daemon offline';
    statusBadge.className = 'badge offline';
  });

downloadBtn.addEventListener('click', async () => {
  const target = urlInput.value.trim();
  if (!target) return;

  downloadBtn.disabled = true;
  downloadBtn.textContent = 'Sending...';

  try {
    if (target.startsWith('magnet:')) {
      const res = await fetch(`${API_BASE}/api/torrent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ magnetUri: target })
      });
      const result = await res.json();
      if (result.reminder && result.reminder.isDuplicate) {
        showMsg(result.reminder.message.title || 'Duplicate download', true);
      } else {
        showMsg('Torrent queued in MDM');
      }
    } else {
      await fetch(`${API_BASE}/api/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: target })
      });
      showMsg('Download started in MDM');
    }
    urlInput.value = '';
  } catch (err) {
    showMsg('Could not connect to MDM desktop app', true);
  } finally {
    downloadBtn.disabled = false;
    downloadBtn.textContent = 'Add download';
  }
});
