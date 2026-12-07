/**
 * MDM Content Script:
 * 1. FDM-Style Magnet Link Click Interception
 * 2. IDM-Style Dynamic Floating Video Grabber:
 *    - Docked ON TOP of the video edge (outside the video frame)
 *    - Movable / draggable anywhere on screen relative to the player
 *    - Staggers colliding bars when two+ videos/streams share a layout
 *    - Per-bar in-memory close (reloading the webpage always restores the bar)
 */

(() => {
'use strict';

function safeRuntimeSend(msg, timeoutMs = 2000, onDone = null) {
  let settled = false;
  const finish = (res) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (typeof onDone === 'function') {
      try {
        onDone(res);
      } catch {}
    }
  };

  let timer = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => finish(null), timeoutMs);
  }

  try {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id || !chrome.runtime.sendMessage) {
      return finish(null);
    }
    const maybePromise = chrome.runtime.sendMessage(msg, (res) => {
      try {
        if (chrome.runtime && chrome.runtime.lastError) {
          return finish(null);
        }
      } catch {
        return finish(null);
      }
      finish(res || null);
    });
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => finish(null));
    }
  } catch {
    finish(null);
  }
}

function sanitizeVideoTitle(raw) {
  if (!raw) return '';
  let str = String(raw).trim();
  // Strip trailing site brand suffixes
  str = str.replace(/\s*[-–—|•·]\s*(?:YouTube|Vimeo|Dailymotion|Twitter|X|InternetChicks(?:\.com)?|Eporner(?:\.com)?|Pornhub(?:\.com)?|Xvideos(?:\.com)?|SpankBang(?:\.com)?|Cumzie(?:\.com)?|Xhamster(?:\.com)?|[a-z0-9-]+(?:\.[a-z]{2,}))\s*$/i, '');
  str = str.replace(/\s*\.\s*(?:InternetChicks(?:\.com)?|Eporner(?:\.com)?|Pornhub(?:\.com)?|Xvideos(?:\.com)?|[a-z0-9-]+\.(?:com|net|org|io|tv|me))\s*$/i, '');
  // Strip site brand prefixes
  str = str.replace(/^(?:EPORNER\.COM|XVIDEOS\.COM|PORNHUB\.COM|INTERNETCHICKS\.COM|SPANKBANG\.COM)\s*[-–—|•·]\s*/i, '');
  // Strip date references (e.g. October 7, 2026)
  str = str.replace(/\s*(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\s*/gi, '');
  // Strip ugly ID hashes or bracket tags like [G], [H], [nz96vv1a7z4]
  str = str.replace(/\[(?:[a-zA-Z0-9_-]{5,}|[a-zA-Z0-9]{1,3})\]/g, '');
  str = str.replace(/\s{2,}/g, ' ');
  str = str.replace(/[\\/:*?"<>|]/g, '_').trim();
  return str;
}

function extractPageVideoTitle() {
  const selectors = [
    'h1.title', 'h1.video-title', 'h1.entry-title', 'h1.post-title', 
    '#video-title', '.video-info-title', '.video-title', 'h1',
    'meta[property="og:title"]', 'meta[name="twitter:title"]', 'meta[name="title"]'
  ];

  for (const sel of selectors) {
    if (sel.startsWith('meta')) {
      const meta = document.querySelector(sel);
      if (meta && meta.content && meta.content.trim().length > 3) {
        const cleaned = sanitizeVideoTitle(meta.content);
        if (cleaned && cleaned.toLowerCase() !== 'video') return cleaned;
      }
    } else {
      const el = document.querySelector(sel);
      if (el && el.innerText && el.innerText.trim().length > 3) {
        const cleaned = sanitizeVideoTitle(el.innerText);
        if (cleaned && cleaned.toLowerCase() !== 'video') return cleaned;
      }
    }
  }

  if (document.title && document.title.trim().length > 0) {
    const cleaned = sanitizeVideoTitle(document.title);
    if (cleaned && cleaned.toLowerCase() !== 'video') return cleaned;
  }

  return 'Video';
}

// Clear any legacy sessionStorage dismiss keys so reloads always restore the mini menu
try {
  const keysToRemove = [];
  for (let i = 0; i < sessionStorage.length; i++) {
    const k = sessionStorage.key(i);
    if (k && k.startsWith('mdm_dismissed_')) keysToRemove.push(k);
  }
  keysToRemove.forEach(k => sessionStorage.removeItem(k));
} catch {}

function formatDuration(sec) {
  if (!sec || isNaN(sec) || sec <= 0) return '';
  const s = Math.round(sec);
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  if (hours > 0) {
    return `${hours} hours ${minutes} min`;
  }
  if (minutes > 0) {
    return `${minutes} min ${seconds} sec`;
  }
  return `${seconds} sec`;
}

// If top-level frame, notify background of page identity to avoid cross-site leaks
if (window.top === window) {
  try {
    const pageTitle = extractPageVideoTitle();
    safeRuntimeSend({
      type: 'PAGE_INITIALIZED',
      title: pageTitle,
      origin: window.location.origin
    }, 0);
  } catch {}
}

// 1. Intercept Magnet Link Clicks
document.addEventListener('click', (e) => {
  const anchor = e.target && e.target.closest ? e.target.closest("a[href^='magnet:'], a[href*='magnet:?']") : null;
  if (anchor) {
    e.preventDefault();
    e.stopPropagation();

    const magnetUri = anchor.href;
    console.log('[MDM] Intercepting magnet link:', magnetUri);

    anchor.style.transition = 'all 0.2s cubic-bezier(0.16, 1, 0.3, 1)';
    const originalHtml = anchor.innerHTML;
    if (!anchor.querySelector('img, svg')) {
      anchor.textContent = 'Sent to MDM';
    }

    safeRuntimeSend({ type: 'CAPTURE_MAGNET', uri: magnetUri }, 4000, (response) => {
      setTimeout(() => {
        if (!anchor.querySelector('img, svg')) {
          anchor.innerHTML = originalHtml;
        }
      }, 1500);

      if (response && response.reminder && response.reminder.isDuplicate) {
        showDuplicateModal(response.reminder);
      }
    });
  }
}, true);

// 2. IDM-Style Floating Video Download Panel & Stream Sniffer
const activeVideoPanels = new Map();
let mdmSettings = {
  showFloatingGrabber: true,
  showOnThumbnails: true,
  defaultVideoQuality: 'best',
  theme: 'dark'
};

function getMdmThemeTokens() {
  const isLight = mdmSettings && mdmSettings.theme === 'light';
  if (isLight) {
    return {
      bgCard: '#FFFFFF',
      bgElevated: '#F1F2F6',
      bgChip: '#F4F5F9',
      bgChipHover: '#EDE9FE',
      border: 'rgba(17, 24, 39, 0.14)',
      borderAccent: 'rgba(124, 58, 237, 0.45)',
      textPrimary: '#111827',
      textSecondary: '#4B5563',
      textMuted: '#6B7280',
      accent: '#7C3AED',
      accentHover: '#6D28D9',
      accentFg: '#FFFFFF',
      accentSubtle: 'rgba(124, 58, 237, 0.10)',
      shadow: '0 8px 24px rgba(17, 24, 39, 0.18)'
    };
  }
  return {
    bgCard: '#181922',
    bgElevated: '#20222E',
    bgChip: '#252736',
    bgChipHover: '#2D3042',
    border: 'rgba(255, 255, 255, 0.13)',
    borderAccent: 'rgba(139, 92, 246, 0.50)',
    textPrimary: '#F3F4F6',
    textSecondary: '#9CA3AF',
    textMuted: '#6B7280',
    accent: '#8B5CF6',
    accentHover: '#7C3AED',
    accentFg: '#FFFFFF',
    accentSubtle: 'rgba(139, 92, 246, 0.15)',
    shadow: '0 8px 24px rgba(0, 0, 0, 0.55)'
  };
}

function applyThemeToAllPanels() {
  for (const [, p] of activeVideoPanels.entries()) {
    if (p && p.__mdmApplyTheme) p.__mdmApplyTheme();
  }
}

safeRuntimeSend({ type: 'GET_SETTINGS' }, 1500, (s) => {
  if (s) {
    mdmSettings = { ...mdmSettings, ...s };
    applyThemeToAllPanels();
  }
});

function getDirectVideoUrl(el) {
  if (!el || el.tagName !== 'VIDEO') return '';
  let src = el.currentSrc || el.src || '';
  if (!src) {
    const srcEl = el.querySelector('source');
    if (srcEl && srcEl.src) src = srcEl.src;
  }
  return src;
}

function isElementVisiblyRendered(el) {
  if (!el || !el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width < 60 || rect.height < 40) return false;
  if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) {
    return false;
  }
  try {
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.05) {
      return false;
    }
  } catch {}
  return true;
}

function isSameVideoSlot(rA, rB) {
  if (!rA || !rB) return false;
  if (Math.abs(rA.left - rB.left) < 32 && Math.abs(rA.top - rB.top) < 32) return true;
  const xOverlap = Math.max(0, Math.min(rA.right, rB.right) - Math.max(rA.left, rB.left));
  const yOverlap = Math.max(0, Math.min(rA.bottom, rB.bottom) - Math.max(rA.top, rB.top));
  const overlapArea = xOverlap * yOverlap;
  if (overlapArea <= 0) return false;
  const minArea = Math.min(rA.width * rA.height, rB.width * rB.height);
  return minArea > 0 && overlapArea / minArea >= 0.45;
}

function getActiveSlotPanel(video, rect) {
  for (const [target, p] of activeVideoPanels.entries()) {
    if (target === video) continue;
    if (!p || !p.isConnected || p.style.display === 'none' || p.style.opacity === '0') continue;
    if (!isElementVisiblyRendered(target)) {
      if (target.__mdmHideNow) target.__mdmHideNow();
      continue;
    }
    const otherRect = target.getBoundingClientRect();
    if (isSameVideoSlot(rect, otherRect)) {
      return { target, panel: p };
    }
  }
  return null;
}

function hideOtherPreviewPanels(activeVideo, mouseX, mouseY) {
  for (const [target, p] of activeVideoPanels.entries()) {
    if (target === activeVideo) continue;
    if (!p || !p.isConnected || p.style.display === 'none') continue;
    const isMenuOpen = p.querySelector('.mdm-idm-menu')?.style.display === 'flex';
    if (isMenuOpen || target.__mdmIsDragging) continue;

    // Hide any panel whose underlying video disappeared OR is not actively hovered right now
    if (!isElementVisiblyRendered(target)) {
      if (target.__mdmHideNow) target.__mdmHideNow();
      continue;
    }
    const r = target.getBoundingClientRect();
    const hoveringTarget = (
      typeof mouseX === 'number' &&
      mouseX >= r.left - 6 && mouseX <= r.right + 6 &&
      mouseY >= r.top - 40 && mouseY <= r.bottom + 4
    );
    const isPreviewVideo = target.muted || target.paused || r.width < 480 || r.height < 300;
    if (!hoveringTarget && isPreviewVideo && target.__mdmHideNow) {
      target.__mdmHideNow();
    }
  }
}

function getOccupiedBarRects(excludeTarget) {
  const rects = [];
  for (const [target, p] of activeVideoPanels.entries()) {
    if (target === excludeTarget) continue;
    if (!p || !p.isConnected || p.style.display === 'none' || p.style.opacity === '0') continue;
    const r = p.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    }
  }
  return rects;
}

function inspectVideos() {
  if (mdmSettings.showFloatingGrabber === false) return;
  const videos = document.querySelectorAll('video');
  for (const video of videos) {
    if (activeVideoPanels.has(video)) continue;
    attachIdmVideoPanel(video);
  }
}

// Top-frame listener for embedded player iframes (renders the bar ABOVE the iframe outside its clipped bounds)
if (window === window.top) {
  window.addEventListener('message', (e) => {
    const data = e.data;
    if (!data || !data.__mdmIframeBridge) return;
    let matchedFrame = null;
    const iframes = document.querySelectorAll('iframe');
    for (const f of iframes) {
      try {
        if (f.contentWindow === e.source) {
          matchedFrame = f;
          break;
        }
      } catch {}
    }
    if (!matchedFrame) return;

    try {
      e.source.postMessage({ __mdmIframeAck: true }, '*');
    } catch {}

    let ctrl = matchedFrame.__mdmIframeCtrl;
    if (!ctrl) {
      ctrl = attachIdmVideoPanel(matchedFrame, {
        isIframeProxy: true,
        meta: data
      });
      matchedFrame.__mdmIframeCtrl = ctrl;
    }
    if (!ctrl) return;
    ctrl.updateMeta(data);
    if (data.action === 'SHOW') ctrl.show();
    else if (data.action === 'HIDE') ctrl.hide();
    else if (data.action === 'LOADSTART') ctrl.onNewSource(data.src);
  });
}

function attachIdmVideoPanel(video, options = {}) {
  if (mdmSettings.showFloatingGrabber === false) return null;
  const isIframeProxy = Boolean(options.isIframeProxy);
  const proxyMeta = {
    src: options.meta?.src || '',
    duration: options.meta?.duration || 0,
    videoHeight: options.meta?.videoHeight || 0
  };

  // Check if we are inside a nested iframe where a top-docked bar would be clipped
  let bridgedToTop = false;
  let bridgeAttempted = false;
  if (!isIframeProxy && window !== window.top) {
    window.addEventListener('message', (ev) => {
      if (ev.data && ev.data.__mdmIframeAck) {
        bridgedToTop = true;
        if (panel && panel.parentNode) {
          panel.style.display = 'none';
        }
      }
    });
  }

  function postToTopFrame(action) {
    if (isIframeProxy || window === window.top) return false;
    try {
      bridgeAttempted = true;
      window.top.postMessage({
        __mdmIframeBridge: true,
        action,
        src: getDirectVideoUrl(video),
        duration: Number.isFinite(video.duration) ? video.duration : 0,
        videoHeight: video.videoHeight || 0
      }, '*');
      return bridgedToTop;
    } catch {
      return false;
    }
  }

  let isDismissed = false;
  let lastVideoSrc = isIframeProxy ? proxyMeta.src : getDirectVideoUrl(video);
  let dragOffset = null; // { dx, dy } relative to target rect top-left once user drags bar
  let isDragging = false;
  let suppressNextClick = false;

  const panel = document.createElement('div');
  panel.className = 'mdm-idm-floating-bar';
  activeVideoPanels.set(video, panel);

  const initialT = getMdmThemeTokens();
  Object.assign(panel.style, {
    position: 'fixed',
    zIndex: '2147483647',
    display: 'none',
    alignItems: 'center',
    background: initialT.bgCard,
    border: `1px solid ${initialT.borderAccent}`,
    borderRadius: '6px',
    boxShadow: initialT.shadow,
    color: initialT.textPrimary,
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    cursor: 'pointer',
    userSelect: 'none',
    overflow: 'visible',
    opacity: '0',
    transform: 'translateY(-2px)',
    transition: 'opacity 0.15s cubic-bezier(0.22, 1, 0.36, 1), transform 0.15s cubic-bezier(0.22, 1, 0.36, 1)'
  });

  // Drag Grip Handle (allows smooth repositioning of the mini menu anywhere)
  const gripHandle = document.createElement('div');
  gripHandle.className = 'mdm-drag-grip';
  gripHandle.title = 'Drag to move panel';
  Object.assign(gripHandle.style, {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '3px 3px 3px 6px',
    color: initialT.textMuted,
    cursor: 'grab',
    flexShrink: '0'
  });
  gripHandle.innerHTML = `
    <svg width="7" height="10" viewBox="0 0 8 12" fill="currentColor">
      <circle cx="2" cy="2" r="1"></circle>
      <circle cx="6" cy="2" r="1"></circle>
      <circle cx="2" cy="6" r="1"></circle>
      <circle cx="6" cy="6" r="1"></circle>
      <circle cx="2" cy="10" r="1"></circle>
      <circle cx="6" cy="10" r="1"></circle>
    </svg>
  `;
  gripHandle.addEventListener('mouseenter', () => { gripHandle.style.color = getMdmThemeTokens().textPrimary; });
  gripHandle.addEventListener('mouseleave', () => { if (!isDragging) gripHandle.style.color = getMdmThemeTokens().textMuted; });

  // Primary Action Button
  const mainBtn = document.createElement('div');
  mainBtn.className = 'mdm-main-btn';
  mainBtn.style.display = 'flex';
  mainBtn.style.alignItems = 'center';
  mainBtn.style.gap = '6px';

  // Dropdown Trigger Arrow
  const dropBtn = document.createElement('div');
  dropBtn.className = 'mdm-drop-btn';
  dropBtn.style.display = 'flex';
  dropBtn.style.alignItems = 'center';
  dropBtn.style.justifyContent = 'center';
  dropBtn.style.borderLeft = `1px solid ${initialT.border}`;
  dropBtn.innerHTML = `
    <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
      <polyline points="6 9 12 15 18 9"></polyline>
    </svg>
  `;

  // Close 'X' Button (only dismisses this bar in memory until webpage reload)
  const closeBtn = document.createElement('div');
  closeBtn.className = 'mdm-close-btn';
  closeBtn.title = 'Close panel (reappears on reload)';
  closeBtn.style.display = 'flex';
  closeBtn.style.alignItems = 'center';
  closeBtn.style.justifyContent = 'center';
  closeBtn.style.borderLeft = `1px solid ${initialT.border}`;
  closeBtn.style.color = initialT.textSecondary;
  closeBtn.innerHTML = `
    <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
      <line x1="18" y1="6" x2="6" y2="18"></line>
      <line x1="6" y1="6" x2="18" y2="18"></line>
    </svg>
  `;

  // Expandable Video Grabber Card (modeled after universal Light/Dark + solid Purple theme)
  const menu = document.createElement('div');
  menu.className = 'mdm-idm-menu';
  Object.assign(menu.style, {
    position: 'absolute',
    top: '100%',
    left: '0',
    marginTop: '6px',
    width: '328px',
    maxWidth: '92vw',
    background: initialT.bgCard,
    border: `1px solid ${initialT.border}`,
    borderRadius: '10px',
    boxShadow: initialT.shadow,
    display: 'none',
    flexDirection: 'column',
    overflowY: 'auto',
    maxHeight: '360px',
    zIndex: '2147483647',
    padding: '10px'
  });

  function applyPanelTheme() {
    const t = getMdmThemeTokens();
    panel.style.background = t.bgCard;
    panel.style.borderColor = t.borderAccent;
    panel.style.color = t.textPrimary;
    panel.style.boxShadow = t.shadow;
    dropBtn.style.borderLeftColor = t.border;
    closeBtn.style.borderLeftColor = t.border;
    closeBtn.style.color = t.textSecondary;
    if (!isDragging) gripHandle.style.color = t.textMuted;
    menu.style.background = t.bgCard;
    menu.style.borderColor = t.border;
    menu.style.boxShadow = t.shadow;
    const playIcon = panel.querySelector('.mdm-play-tri');
    if (playIcon) playIcon.setAttribute('fill', t.accent);
  }
  panel.__mdmApplyTheme = applyPanelTheme;

  panel.appendChild(gripHandle);
  panel.appendChild(mainBtn);
  panel.appendChild(dropBtn);
  panel.appendChild(closeBtn);
  panel.appendChild(menu);
  document.body.appendChild(panel);

  let isCompact = false;
  let hoverTimer = null;
  let hideTimer = null;

  function renderPanelChrome() {
    const t = getMdmThemeTokens();
    const rect = video.getBoundingClientRect();
    isCompact = rect.width < 340 || rect.height < 220;

    if (isCompact) {
      panel.style.fontSize = '9px';
      panel.style.height = '18px';
      panel.style.padding = '0 2px';
      panel.style.borderRadius = '4px';
      gripHandle.style.display = 'none';
      mainBtn.innerHTML = `
        <svg class="mdm-play-tri" width="7" height="7" viewBox="0 0 24 24" fill="${t.accent}">
          <polygon points="5 3 19 12 5 21 5 3"></polygon>
        </svg>
      `;
      mainBtn.style.padding = '1px 3px';
      mainBtn.title = 'Download video with MDM (drag to move)';
      dropBtn.style.display = 'none';
      closeBtn.style.padding = '1px 2px';
      closeBtn.innerHTML = `
        <svg width="6" height="6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
      `;
    } else {
      panel.style.fontSize = '11px';
      panel.style.height = 'auto';
      panel.style.padding = '0';
      panel.style.borderRadius = '6px';
      gripHandle.style.display = 'flex';
      mainBtn.innerHTML = `
        <svg class="mdm-play-tri" width="10" height="10" viewBox="0 0 24 24" fill="${t.accent}" style="flex-shrink: 0;">
          <polygon points="5 3 19 12 5 21 5 3"></polygon>
        </svg>
        <span class="mdm-panel-label" style="font-weight: 700; letter-spacing: 0.15px; white-space: nowrap;">Download this video</span>
      `;
      mainBtn.style.padding = '4px 8px 4px 5px';
      dropBtn.style.display = 'flex';
      dropBtn.style.padding = '4px 6px';
      closeBtn.style.padding = '4px 6px';
      closeBtn.innerHTML = `
        <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
      `;
    }
    applyPanelTheme();
  }

  let isHoveringPanel = false;

  function hideNow() {
    clearTimeout(hideTimer);
    clearTimeout(hoverTimer);
    hoverTimer = null;
    if (!isIframeProxy && bridgedToTop) {
      postToTopFrame('HIDE');
      return;
    }
    if (isDragging || menu.style.display === 'flex') return;
    panel.style.opacity = '0';
    panel.style.transform = 'translateY(-2px)';
    panel.style.display = 'none';
  }
  video.__mdmHideNow = hideNow;

  function updateLayoutAndPosition() {
    if (isDismissed || bridgedToTop || isDragging) return;
    if (!video.isConnected) {
      panel.remove();
      activeVideoPanels.delete(video);
      return;
    }
    if (!isElementVisiblyRendered(video)) {
      panel.style.opacity = '0';
      panel.style.display = 'none';
      return;
    }
    const rect = video.getBoundingClientRect();

    renderPanelChrome();

    const panelWidth = panel.offsetWidth || (isCompact ? 34 : 172);
    const panelHeight = panel.offsetHeight || (isCompact ? 18 : 24);

    let topPos;
    let leftPos;

    if (dragOffset) {
      // Preserve user's custom dragged placement relative to the video box
      topPos = rect.top + dragOffset.dy;
      leftPos = rect.left + dragOffset.dx;
    } else {
      // Dock directly ON TOP of the video edge (like IDM), outside the video frame
      topPos = rect.top - panelHeight - 2;
      if (topPos < 2) {
        topPos = 2;
      }
      leftPos = rect.right - panelWidth - 4;
    }

    leftPos = Math.min(Math.max(2, leftPos), Math.max(2, window.innerWidth - panelWidth - 2));
    topPos = Math.min(Math.max(2, topPos), Math.max(2, window.innerHeight - panelHeight - 2));

    panel.style.top = `${topPos}px`;
    panel.style.left = `${leftPos}px`;
  }

  function positionMenu() {
    const pRect = panel.getBoundingClientRect();
    const spaceBelow = window.innerHeight - pRect.bottom;
    if (spaceBelow < 220 && pRect.top > 220) {
      menu.style.top = 'auto';
      menu.style.bottom = '100%';
      menu.style.marginTop = '0';
      menu.style.marginBottom = '4px';
    } else {
      menu.style.bottom = 'auto';
      menu.style.top = '100%';
      menu.style.marginBottom = '0';
      menu.style.marginTop = '4px';
    }
    if (pRect.left + 300 > window.innerWidth) {
      menu.style.left = 'auto';
      menu.style.right = '0';
    } else {
      menu.style.right = 'auto';
      menu.style.left = '0';
    }
  }

  function showPanel(mouseX, mouseY) {
    if (mdmSettings.showFloatingGrabber === false || isDismissed) return;
    if (!isIframeProxy && window !== window.top) {
      const r = video.getBoundingClientRect();
      if (r.top < 28) {
        postToTopFrame('SHOW');
        if (bridgedToTop) return;
      }
    }
    if (bridgedToTop) return;
    if (!isElementVisiblyRendered(video)) {
      hideNow();
      return;
    }

    const rect = video.getBoundingClientRect();
    isCompact = rect.width < 340 || rect.height < 220;
    if (isCompact && mdmSettings.showOnThumbnails === false) return;

    // Never spawn multiple bars on hovered preview videos or stacked videos occupying the same card slot
    hideOtherPreviewPanels(video, mouseX, mouseY);
    if (getActiveSlotPanel(video, rect)) {
      if (panel.style.display === 'flex' && !isDragging && !dragOffset) {
        hideNow();
      }
      return;
    }

    clearTimeout(hideTimer);
    panel.style.display = 'flex';
    updateLayoutAndPosition();
    requestAnimationFrame(() => {
      if (!isElementVisiblyRendered(video) || getActiveSlotPanel(video, video.getBoundingClientRect())) {
        if (!dragOffset) hideNow();
        return;
      }
      updateLayoutAndPosition();
      panel.style.opacity = '1';
      panel.style.transform = 'translateY(0)';
    });
  }

  function hidePanel(customDelayMs) {
    if (!isIframeProxy && bridgedToTop) {
      postToTopFrame('HIDE');
      return;
    }
    clearTimeout(hideTimer);
    const isPreview = isCompact || video.muted || video.paused;
    const delay = typeof customDelayMs === 'number' ? customDelayMs : (isPreview ? 220 : 1400);
    hideTimer = setTimeout(() => {
      if (isDragging || isHoveringPanel || menu.style.display === 'flex') return;
      panel.style.opacity = '0';
      panel.style.transform = 'translateY(-2px)';
      setTimeout(() => {
        if (panel.style.opacity === '0' && !isDragging && !isHoveringPanel && menu.style.display !== 'flex') {
          panel.style.display = 'none';
        }
      }, 180);
    }, delay);
  }

  // Smooth drag-to-move on the mini menu (from grip handle or dragging >= 4px anywhere on bar)
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOrigLeft = 0;
  let dragOrigTop = 0;
  let dragTracking = false;

  panel.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.mdm-close-btn') || e.target.closest('.mdm-idm-menu')) return;

    dragTracking = true;
    isDragging = false;
    video.__mdmIsDragging = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    const pRect = panel.getBoundingClientRect();
    dragOrigLeft = pRect.left;
    dragOrigTop = pRect.top;

    if (e.target.closest('.mdm-drag-grip')) {
      e.preventDefault();
      e.stopPropagation();
      isDragging = true;
      video.__mdmIsDragging = true;
      suppressNextClick = true;
      menu.style.display = 'none';
      panel.style.transition = 'opacity 0.15s cubic-bezier(0.22, 1, 0.36, 1)';
      panel.style.cursor = 'grabbing';
      gripHandle.style.cursor = 'grabbing';
    }
  });

  document.addEventListener('mousemove', (e) => {
    if (dragTracking) {
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      if (!isDragging && Math.hypot(dx, dy) > 4) {
        isDragging = true;
        video.__mdmIsDragging = true;
        suppressNextClick = true;
        menu.style.display = 'none';
        panel.style.transition = 'opacity 0.15s cubic-bezier(0.22, 1, 0.36, 1)';
        panel.style.cursor = 'grabbing';
        gripHandle.style.cursor = 'grabbing';
      }
      if (isDragging) {
        const panelW = panel.offsetWidth || 172;
        const panelH = panel.offsetHeight || 24;
        const nextLeft = Math.min(Math.max(2, dragOrigLeft + dx), Math.max(2, window.innerWidth - panelW - 2));
        const nextTop = Math.min(Math.max(2, dragOrigTop + dy), Math.max(2, window.innerHeight - panelH - 2));
        panel.style.left = `${nextLeft}px`;
        panel.style.top = `${nextTop}px`;
        const vRect = video.getBoundingClientRect();
        dragOffset = {
          dx: nextLeft - vRect.left,
          dy: nextTop - vRect.top
        };
      }
    }

    if (isDismissed || bridgedToTop) return;
    if (!isElementVisiblyRendered(video)) {
      if (panel.style.display === 'flex' && !dragOffset) hideNow();
      return;
    }

    const rect = video.getBoundingClientRect();
    const hoverTopPad = (panel.offsetHeight || 24) + 12;
    const isInsideVideoOrBar = (
      e.clientX >= rect.left - 6 &&
      e.clientX <= rect.right + 6 &&
      e.clientY >= rect.top - hoverTopPad &&
      e.clientY <= rect.bottom + 4
    );

    if (isInsideVideoOrBar || isHoveringPanel) {
      isCompact = rect.width < 340 || rect.height < 220;
      if (isCompact) {
        if (!hoverTimer && panel.style.display !== 'flex') {
          const mx = e.clientX;
          const my = e.clientY;
          hoverTimer = setTimeout(() => {
            if (!isDismissed) showPanel(mx, my);
          }, 280);
        }
      } else {
        showPanel(e.clientX, e.clientY);
      }
    } else {
      if (hoverTimer) {
        clearTimeout(hoverTimer);
        hoverTimer = null;
      }
      if (panel.style.display === 'flex' && !isDragging && !dragOffset && menu.style.display !== 'flex') {
        hidePanel();
      }
    }
  }, { passive: true });

  document.addEventListener('mouseup', () => {
    if (!dragTracking) return;
    dragTracking = false;
    if (isDragging) {
      isDragging = false;
      video.__mdmIsDragging = false;
      panel.style.cursor = 'pointer';
      gripHandle.style.cursor = 'grab';
      gripHandle.style.color = '#64748B';
      panel.style.transition = 'opacity 0.15s cubic-bezier(0.22, 1, 0.36, 1), transform 0.15s cubic-bezier(0.22, 1, 0.36, 1)';
      setTimeout(() => { suppressNextClick = false; }, 60);
    } else {
      suppressNextClick = false;
    }
  });

  if (!isIframeProxy) {
    video.addEventListener('play', () => {
      if (isDismissed || !isElementVisiblyRendered(video)) return;
      const rect = video.getBoundingClientRect();
      // Only auto-show on play for primary non-muted video players (hover shows muted preview thumbnails)
      if (!video.muted && rect.width >= 340 && rect.height >= 220) showPanel();
    });

    video.addEventListener('playing', () => {
      if (isDismissed || !isElementVisiblyRendered(video)) return;
      const rect = video.getBoundingClientRect();
      if (!video.muted && rect.width >= 340 && rect.height >= 220) showPanel();
    });

    video.addEventListener('loadstart', () => {
      const newSrc = getDirectVideoUrl(video);
      if (newSrc && newSrc !== lastVideoSrc) {
        lastVideoSrc = newSrc;
        isDismissed = false;
        postToTopFrame('LOADSTART');
      }
    });
  }

  panel.addEventListener('mouseenter', () => {
    isHoveringPanel = true;
    clearTimeout(hideTimer);
    if (hoverTimer) clearTimeout(hoverTimer);
  });
  panel.addEventListener('mouseleave', () => {
    isHoveringPanel = false;
    hidePanel();
  });

  window.addEventListener('scroll', updateLayoutAndPosition, { passive: true });
  window.addEventListener('resize', updateLayoutAndPosition, { passive: true });

  // Build ordered list of streams for this player slot + all streams detected on this layout
  function mergePlayerStreams(rawStreams, nativeRes) {
    const streams = Array.isArray(rawStreams) ? [...rawStreams] : [];
    const curRect = video.getBoundingClientRect();
    const slotUrls = [];
    const ownUrl = isIframeProxy ? proxyMeta.src : getDirectVideoUrl(video);
    if (ownUrl && /^https?:\/\//i.test(ownUrl)) slotUrls.push(ownUrl);
    for (const [otherTarget] of activeVideoPanels.entries()) {
      if (otherTarget === video) continue;
      if (isSameVideoSlot(curRect, otherTarget.getBoundingClientRect())) {
        const u = getDirectVideoUrl(otherTarget);
        if (u && /^https?:\/\//i.test(u) && !slotUrls.includes(u)) slotUrls.push(u);
      }
    }

    for (let i = slotUrls.length - 1; i >= 0; i--) {
      const targetUrl = slotUrls[i];
      const idx = streams.findIndex(s => s.url === targetUrl);
      if (idx > 0) {
        const [matched] = streams.splice(idx, 1);
        streams.unshift(matched);
      } else if (idx === -1) {
        let ext = 'MP4';
        if (/\.m3u8(\?|$)/i.test(targetUrl) || /\.ts(\?|$)/i.test(targetUrl)) ext = 'TS';
        else if (/\.webm(\?|$)/i.test(targetUrl)) ext = 'WebM';
        let rawName = 'video_stream';
        try {
          const u = new URL(targetUrl);
          const segs = u.pathname.split('/').filter(Boolean);
          if (segs.length) rawName = decodeURIComponent(segs[segs.length - 1]);
        } catch {}
        streams.unshift({
          url: targetUrl,
          rawFilename: rawName,
          ext,
          formatType: `${ext} file`,
          quality: nativeRes || 'HD',
          sizeStr: ''
        });
      }
    }
    return streams;
  }

  function extractPosterUrl() {
    if (!isIframeProxy && video.poster && /^https?:\/\//i.test(video.poster)) return video.poster;
    try {
      const og = document.querySelector('meta[property="og:image"], meta[name="twitter:image"]');
      if (og && og.content && /^https?:\/\//i.test(og.content)) return og.content;
    } catch {}
    return '';
  }

  function renderGrabberCard({ title, durationStr, videoChips, otherChips, totalCount, onDownloadAll }) {
    const t = getMdmThemeTokens();
    menu.innerHTML = '';
    menu.style.background = t.bgCard;
    menu.style.borderColor = t.border;
    menu.style.boxShadow = t.shadow;

    // Optional Poster Preview
    const posterUrl = extractPosterUrl();
    if (posterUrl) {
      const imgWrap = document.createElement('div');
      Object.assign(imgWrap.style, {
        width: '100%',
        height: '110px',
        borderRadius: '7px',
        overflow: 'hidden',
        marginBottom: '8px',
        background: t.bgElevated,
        flexShrink: '0'
      });
      const img = document.createElement('img');
      img.src = posterUrl;
      Object.assign(img.style, { width: '100%', height: '100%', objectFit: 'cover', display: 'block' });
      img.onerror = () => imgWrap.remove();
      imgWrap.appendChild(img);
      menu.appendChild(imgWrap);
    }

    // Header Title Row
    const titleRow = document.createElement('div');
    Object.assign(titleRow.style, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '8px',
      marginBottom: '8px',
      flexShrink: '0'
    });
    const titleEl = document.createElement('div');
    Object.assign(titleEl.style, {
      fontSize: '12px',
      fontWeight: '600',
      color: t.textPrimary,
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      flex: '1'
    });
    titleEl.textContent = title || 'Video';
    titleEl.title = title || 'Video';
    titleRow.appendChild(titleEl);
    if (durationStr) {
      const durEl = document.createElement('span');
      Object.assign(durEl.style, {
        fontSize: '10px',
        color: t.textMuted,
        fontFamily: 'ui-monospace, Consolas, monospace',
        flexShrink: '0'
      });
      durEl.textContent = durationStr;
      titleRow.appendChild(durEl);
    }
    menu.appendChild(titleRow);

    function createSection(labelText, chips) {
      if (!chips || chips.length === 0) return;
      const lbl = document.createElement('div');
      Object.assign(lbl.style, {
        fontSize: '10px',
        fontWeight: '600',
        color: t.textMuted,
        marginBottom: '5px',
        flexShrink: '0'
      });
      lbl.textContent = labelText;
      menu.appendChild(lbl);

      const grid = document.createElement('div');
      Object.assign(grid.style, {
        display: 'grid',
        gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
        gap: '6px',
        marginBottom: '10px',
        flexShrink: '0'
      });

      chips.forEach((chipData) => {
        const chip = document.createElement('div');
        chip.className = 'mdm-idm-chip';
        Object.assign(chip.style, {
          display: 'flex',
          alignItems: 'center',
          gap: '7px',
          padding: '6px 8px',
          minHeight: '32px',
          background: t.bgChip,
          border: `1px solid ${t.border}`,
          borderRadius: '7px',
          cursor: 'pointer',
          boxSizing: 'border-box',
          transition: 'background-color 0.12s ease, border-color 0.12s ease'
        });
        chip.title = chipData.tooltip || chipData.label;

        const badge = document.createElement('span');
        Object.assign(badge.style, {
          background: t.accent,
          color: t.accentFg,
          fontSize: '9.5px',
          fontWeight: '700',
          padding: '2px 5px',
          borderRadius: '4px',
          flexShrink: '0',
          letterSpacing: '0.2px'
        });
        badge.textContent = chipData.ext || 'MP4';

        const metaCol = document.createElement('div');
        Object.assign(metaCol.style, { minWidth: '0', display: 'flex', flexDirection: 'column', flex: '1' });

        const mainLbl = document.createElement('span');
        Object.assign(mainLbl.style, {
          fontSize: '11px',
          fontWeight: '600',
          color: t.textPrimary,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          lineHeight: '1.25'
        });
        mainLbl.textContent = chipData.label;
        metaCol.appendChild(mainLbl);

        if (chipData.sub) {
          const subLbl = document.createElement('span');
          Object.assign(subLbl.style, {
            fontSize: '9.5px',
            color: t.textMuted,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            lineHeight: '1.2'
          });
          subLbl.textContent = chipData.sub;
          metaCol.appendChild(subLbl);
        }

        chip.appendChild(badge);
        chip.appendChild(metaCol);

        chip.addEventListener('mouseenter', () => {
          chip.style.background = t.bgChipHover;
          chip.style.borderColor = t.accent;
        });
        chip.addEventListener('mouseleave', () => {
          chip.style.background = t.bgChip;
          chip.style.borderColor = t.border;
        });
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          menu.style.display = 'none';
          chipData.onClick();
        });
        grid.appendChild(chip);
      });

      menu.appendChild(grid);
    }

    createSection('Video Files', videoChips);
    createSection('Audio / Other Files', otherChips);

    // Footer Actions
    const footer = document.createElement('div');
    Object.assign(footer.style, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '8px',
      paddingTop: '8px',
      borderTop: `1px solid ${t.border}`,
      flexShrink: '0'
    });

    if (onDownloadAll && totalCount > 1) {
      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      Object.assign(allBtn.style, {
        flex: '1',
        background: t.accent,
        color: t.accentFg,
        border: 'none',
        borderRadius: '7px',
        padding: '7px 10px',
        fontSize: '11px',
        fontWeight: '600',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '5px'
      });
      allBtn.textContent = `Download All (${totalCount})`;
      allBtn.addEventListener('mouseenter', () => { allBtn.style.background = t.accentHover; });
      allBtn.addEventListener('mouseleave', () => { allBtn.style.background = t.accent; });
      allBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        menu.style.display = 'none';
        onDownloadAll();
      });
      footer.appendChild(allBtn);
    }

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    Object.assign(cancelBtn.style, {
      flex: (onDownloadAll && totalCount > 1) ? '0 0 auto' : '1',
      background: t.bgElevated,
      color: t.textSecondary,
      border: `1px solid ${t.border}`,
      borderRadius: '7px',
      padding: '7px 12px',
      fontSize: '11px',
      fontWeight: '600',
      cursor: 'pointer'
    });
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.style.display = 'none';
    });
    footer.appendChild(cancelBtn);

    menu.appendChild(footer);
  }

  // Populates the universal Video Grabber Card
  function populateQualityMenu() {
    safeRuntimeSend({ type: 'GET_SETTINGS' }, 600, (s) => {
      if (s) {
        mdmSettings = { ...mdmSettings, ...s };
        applyThemeToAllPanels();
      }
    });

    const t = getMdmThemeTokens();
    menu.innerHTML = `<div style="padding: 10px; font-size: 11px; color: ${t.textMuted};">Detecting streams...</div>`;
    menu.style.background = t.bgCard;
    menu.style.borderColor = t.border;
    menu.style.display = 'flex';
    positionMenu();

    const isYouTube = window.location.hostname.includes('youtube.com') || window.location.hostname.includes('youtu.be');
    const isStreamingSite = isYouTube ||
      window.location.hostname.includes('vimeo.com') ||
      window.location.hostname.includes('tiktok.com') ||
      window.location.hostname.includes('twitter.com') ||
      window.location.hostname.includes('x.com') ||
      window.location.hostname.includes('facebook.com') ||
      window.location.hostname.includes('dailymotion.com');

    const durVal = isIframeProxy ? proxyMeta.duration : video.duration;
    const vhVal = isIframeProxy ? proxyMeta.videoHeight : video.videoHeight;
    const durationStr = formatDuration(durVal);
    let nativeRes = '';
    if (vhVal >= 1080) nativeRes = '1080p';
    else if (vhVal >= 720) nativeRes = '720p';
    else if (vhVal >= 480) nativeRes = '480p';
    else if (vhVal > 0) nativeRes = `${vhVal}p`;

    if (isStreamingSite) {
      safeRuntimeSend({ type: 'QUERY_REMOTE_FORMATS', url: window.location.href }, 5000, (res) => {
        const title = (res && res.title) ? sanitizeVideoTitle(res.title) : extractPageVideoTitle();
        if (res && res.formats && res.formats.length > 0) {
          const videoChips = [];
          const otherChips = [];
          res.formats.forEach((f) => {
            const isAudio = f.format === 'audio';
            const chip = {
              ext: isAudio ? 'MP3' : (f.ext ? f.ext.toUpperCase() : 'MP4'),
              label: f.format === 'audio' ? 'Audio' : f.format,
              sub: f.sizeStr || f.label || '',
              tooltip: `${title} • ${f.label}`,
              onClick: () => triggerDownloadOption(f.format, `${title} (${f.format})`)
            };
            if (isAudio) otherChips.push(chip);
            else videoChips.push(chip);
          });
          renderGrabberCard({ title, durationStr, videoChips, otherChips, totalCount: res.formats.length });
        } else {
          renderFallbackQualities(title, durationStr);
        }
        positionMenu();
      });
    } else {
      safeRuntimeSend({ type: 'GET_TAB_MEDIA_STREAMS' }, 1200, (res) => {
        const title = (res && res.pageTitle) ? sanitizeVideoTitle(res.pageTitle) : extractPageVideoTitle();
        const streams = mergePlayerStreams(res ? res.streams : [], nativeRes);

        if (streams && streams.length > 0) {
          const duplicateCounts = new Map();
          streams.forEach(s => {
            const k = `${s.formatType}|${s.quality || nativeRes || ''}`;
            duplicateCounts.set(k, (duplicateCounts.get(k) || 0) + 1);
          });

          const videoChips = streams.map((s, idx) => {
            const qualityStr = s.quality || nativeRes || 'HD';
            const extStr = (s.ext || 'MP4').toUpperCase();
            const k = `${s.formatType}|${s.quality || nativeRes || ''}`;
            const hasDuplicateTag = (duplicateCounts.get(k) || 0) > 1 && s.rawFilename && s.rawFilename !== 'video_stream';
            const subParts = [];
            if (s.sizeStr) subParts.push(s.sizeStr);
            if (hasDuplicateTag) subParts.push(s.rawFilename);
            const dlTitle = hasDuplicateTag ? `${title} - ${s.rawFilename.replace(/\.[^.]+$/, '')}` : title;
            return {
              ext: extStr,
              label: qualityStr,
              sub: subParts.join(' • '),
              tooltip: `${idx + 1}. ${title}${hasDuplicateTag ? ` [${s.rawFilename}]` : ''} (${qualityStr}${s.sizeStr ? `, ${s.sizeStr}` : ''})`,
              onClick: () => triggerDownloadDirectUrl(s.url, dlTitle, s.quality || 'best')
            };
          });

          renderGrabberCard({
            title,
            durationStr,
            videoChips,
            otherChips: [{
              ext: 'MP3',
              label: 'Audio',
              sub: 'Extract audio',
              tooltip: `${title} (Audio MP3)`,
              onClick: () => triggerDownloadOption('audio', `${title} (MP3)`)
            }],
            totalCount: streams.length,
            onDownloadAll: () => {
              streams.forEach((s, i) => {
                const base = s.rawFilename ? s.rawFilename.replace(/\.[^.]+$/, '') : `${title}_${i + 1}`;
                const itemTitle = streams.length > 1 && base !== 'video_stream' ? `${title} - ${base}` : `${title} (${s.quality || 'HD'})`;
                triggerDownloadDirectUrl(s.url, itemTitle, s.quality || 'best');
              });
            }
          });
        } else {
          renderFallbackQualities(title, durationStr);
        }
        positionMenu();
      });
    }
  }

  function renderFallbackQualities(title, durationStr = '') {
    renderGrabberCard({
      title,
      durationStr,
      videoChips: [
        { ext: 'MP4', label: 'Best', sub: 'Video + Audio', onClick: () => triggerDownloadOption('best', `${title} (Best)`) },
        { ext: 'MP4', label: '1080p', sub: 'Full HD', onClick: () => triggerDownloadOption('1080p', `${title} (1080p)`) },
        { ext: 'MP4', label: '720p', sub: 'HD', onClick: () => triggerDownloadOption('720p', `${title} (720p)`) },
        { ext: 'MP4', label: '480p', sub: 'SD', onClick: () => triggerDownloadOption('480p', `${title} (480p)`) }
      ],
      otherChips: [
        { ext: 'MP3', label: 'Audio', sub: 'MP3 extract', onClick: () => triggerDownloadOption('audio', `${title} (MP3)`) }
      ],
      totalCount: 1
    });
  }

  // Dropdown Toggle
  dropBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (suppressNextClick) return;
    if (menu.style.display === 'flex') {
      menu.style.display = 'none';
    } else {
      populateQualityMenu();
    }
  });

  // Close Button: dismisses only this mini menu until the webpage is reloaded
  closeBtn.addEventListener('mousedown', (e) => e.stopPropagation());
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    isDismissed = true;
    menu.style.display = 'none';
    panel.style.opacity = '0';
    panel.style.display = 'none';
  });

  // Main Button Trigger: Download best detected stream or page URL
  mainBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (suppressNextClick) return;
    const title = extractPageVideoTitle();
    const prefQ = mdmSettings.defaultVideoQuality || 'best';
    safeRuntimeSend({ type: 'GET_TAB_MEDIA_STREAMS' }, 1200, (res) => {
      const streams = mergePlayerStreams(res ? res.streams : [], '');
      if (streams && streams.length > 0) {
        let chosen = streams[0];
        if (prefQ !== 'best' && prefQ !== 'audio') {
          const match = streams.find(s => s.quality && s.quality.toLowerCase().includes(prefQ.toLowerCase()));
          if (match) chosen = match;
        }
        triggerDownloadDirectUrl(chosen.url, title, chosen.quality || prefQ);
      } else {
        triggerDownloadOption(prefQ, title);
      }
    });
  });

  function triggerDownloadOption(format, downloadTitle) {
    const isYouTube = window.location.hostname.includes('youtube.com') || window.location.hostname.includes('youtu.be');
    const isStreamingSite = isYouTube ||
      window.location.hostname.includes('vimeo.com') ||
      window.location.hostname.includes('tiktok.com') ||
      window.location.hostname.includes('twitter.com') ||
      window.location.hostname.includes('x.com') ||
      window.location.hostname.includes('facebook.com') ||
      window.location.hostname.includes('dailymotion.com');

    const videoSrc = isIframeProxy ? proxyMeta.src : getDirectVideoUrl(video);
    let targetUrl = window.location.href;
    if (!isStreamingSite && videoSrc && !videoSrc.startsWith('blob:')) {
      targetUrl = videoSrc;
    }

    feedbackSent(true);

    safeRuntimeSend({
      type: 'CAPTURE_VIDEO_STREAM',
      url: targetUrl,
      title: downloadTitle || extractPageVideoTitle(),
      format: format
    }, 4000, (res) => {
      if (!res || res.error) {
        feedbackSent(false);
      }
    });
  }

  function triggerDownloadDirectUrl(url, downloadTitle, format) {
    feedbackSent(true);
    safeRuntimeSend({
      type: 'CAPTURE_VIDEO_STREAM',
      url: url,
      title: downloadTitle || extractPageVideoTitle(),
      format: format || 'best'
    }, 4000, (res) => {
      if (!res || res.error) {
        feedbackSent(false);
      }
    });
  }

  function feedbackSent(success = true) {
    const t = getMdmThemeTokens();
    const label = panel.querySelector('.mdm-panel-label');
    if (label) {
      label.textContent = success ? 'Sent to MDM' : 'MDM offline';
      setTimeout(() => {
        label.textContent = 'Download this video';
      }, 2200);
    } else {
      mainBtn.innerHTML = success ? `
        <svg width="7" height="7" viewBox="0 0 24 24" fill="none" stroke="${t.accent}" stroke-width="3">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
      ` : `
        <svg width="7" height="7" viewBox="0 0 24 24" fill="none" stroke="#EF4444" stroke-width="3">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
      `;
      setTimeout(() => {
        mainBtn.innerHTML = `
          <svg class="mdm-play-tri" width="7" height="7" viewBox="0 0 24 24" fill="${t.accent}">
            <polygon points="5 3 19 12 5 21 5 3"></polygon>
          </svg>
        `;
      }, 2000);
    }
  }

  // Initial display check: register tight iframe players with top frame and show if playing
  const rect = video.getBoundingClientRect();
  if (!isIframeProxy && window !== window.top && rect.top < 28) {
    postToTopFrame('REGISTER');
  }
  if (!isIframeProxy && rect.width >= 340 && rect.height >= 220 && (!video.paused || video.currentTime > 0)) {
    showPanel();
  }

  return {
    show: showPanel,
    hide: hidePanel,
    updateMeta: (meta) => {
      if (!meta) return;
      if (meta.src) proxyMeta.src = meta.src;
      if (typeof meta.duration === 'number') proxyMeta.duration = meta.duration;
      if (typeof meta.videoHeight === 'number') proxyMeta.videoHeight = meta.videoHeight;
    },
    onNewSource: (src) => {
      if (src && src !== lastVideoSrc) {
        lastVideoSrc = src;
        isDismissed = false;
        proxyMeta.src = src;
      }
    }
  };
}

// In-Browser Duplicate Reminder Modal
function showDuplicateModal(reminderData) {
  const existing = document.getElementById('mdm-duplicate-modal');
  if (existing) existing.remove();

  const msg = reminderData.message;
  const modal = document.createElement('div');
  modal.id = 'mdm-duplicate-modal';
  Object.assign(modal.style, {
    position: 'fixed',
    bottom: '24px',
    right: '24px',
    width: '380px',
    background: '#0F111A',
    border: '1px solid rgba(255, 255, 255, 0.15)',
    borderRadius: '16px',
    boxShadow: '0 20px 40px rgba(0,0,0,0.6)',
    padding: '18px',
    zIndex: '9999999',
    color: '#E2E8F0',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    animation: 'mdmSlideUp 0.35s cubic-bezier(0.16, 1, 0.3, 1)'
  });

  modal.innerHTML = `
    <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
      <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#F59E0B;"></span>
      <strong style="font-size:14px; font-weight:600; color:#F8FAFC;">${msg.title}</strong>
    </div>
    <p style="font-size:12px; color:#94A3B8; margin:0 0 12px 0; line-height:1.4;">${msg.description}</p>
    ${msg.location ? `<div style="font-size:11px; color:#64748B; background:#181A26; padding:6px 10px; border-radius:8px; margin-bottom:12px; word-break:break-all;">📍 ${msg.location}</div>` : ''}
    <div style="display:flex; gap:8px; justify-content:flex-end;">
      <button id="mdm-btn-dismiss" style="padding:6px 12px; background:transparent; border:1px solid #334155; border-radius:8px; color:#94A3B8; cursor:pointer; font-size:12px;">Dismiss</button>
      <button id="mdm-btn-proceed" style="padding:6px 12px; background:#10B981; border:none; border-radius:8px; color:#FFFFFF; font-weight:600; cursor:pointer; font-size:12px;">Download Anyway</button>
    </div>
  `;

  document.body.appendChild(modal);

  document.getElementById('mdm-btn-dismiss').addEventListener('click', () => modal.remove());
  document.getElementById('mdm-btn-proceed').addEventListener('click', () => {
    modal.remove();
  });
}

// Watch for DOM changes (SPAs / YouTube / dynamic video players)
const observer = new MutationObserver(inspectVideos);
observer.observe(document.body, { childList: true, subtree: true });
inspectVideos();

// SPA / History Navigation Watcher:
// Purges old streams and updates video title when user navigates to a new video in YouTube, SPAs, or tube sites
let lastObservedUrl = window.location.href;
function notifyNavigationIfChanged() {
  if (window.location.href !== lastObservedUrl) {
    lastObservedUrl = window.location.href;
    const currentTitle = extractPageVideoTitle();
    safeRuntimeSend({
      type: 'PAGE_NAVIGATION',
      url: window.location.href,
      title: currentTitle,
      origin: window.location.origin
    }, 0);
  }
}

window.addEventListener('popstate', notifyNavigationIfChanged);
window.addEventListener('hashchange', notifyNavigationIfChanged);

try {
  const origPushState = history.pushState;
  history.pushState = function() {
    origPushState.apply(this, arguments);
    notifyNavigationIfChanged();
  };
  const origReplaceState = history.replaceState;
  history.replaceState = function() {
    origReplaceState.apply(this, arguments);
    notifyNavigationIfChanged();
  };
} catch {}

// Watch dynamic <title> element updates in SPAs
const titleElement = document.querySelector('title');
if (titleElement) {
  try {
    new MutationObserver(() => {
      const pageTitle = extractPageVideoTitle();
      if (pageTitle && pageTitle.toLowerCase() !== 'video') {
        safeRuntimeSend({
          type: 'UPDATE_TAB_TITLE',
          title: pageTitle
        }, 0);
      }
    }).observe(titleElement, { childList: true, characterData: true, subtree: true });
  } catch {}
}

})();
