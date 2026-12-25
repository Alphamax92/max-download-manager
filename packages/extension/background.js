const MDM_API_BASE = 'http://127.0.0.1:8765';

let cachedSettings = {
  autoIntercept: true,
  showFloatingGrabber: true,
  showOnThumbnails: true,
  defaultVideoQuality: 'best'
};

function syncSettingsFromDaemon() {
  fetch(`${MDM_API_BASE}/api/settings`, { signal: AbortSignal.timeout(1000) })
    .then(res => res.ok ? res.json() : null)
    .then(data => {
      if (data) cachedSettings = { ...cachedSettings, ...data };
    })
    .catch(() => {});
}

syncSettingsFromDaemon();
setInterval(syncSettingsFromDaemon, 10000);

/**
 * Global Download Interceptor:
 * Catches all downloads initiated in Chrome and routes them to the MDM desktop app.
 * Does NOT open new browser tabs.
 */
chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  if (cachedSettings.autoIntercept === false) {
    suggest();
    return;
  }

  const url = downloadItem.finalUrl || downloadItem.url || '';

  // 1. Ignore internal MDM traffic or browser internal schemes
  if (
    !url ||
    url.startsWith('http://127.0.0.1:8765') ||
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('blob:') ||
    url.startsWith('data:')
  ) {
    suggest();
    return;
  }

  const filename = downloadItem.filename || '';
  const cleanName = filename.split(/[/\\]/).pop() || '';
  const ext = cleanName.includes('.') ? cleanName.split('.').pop().toLowerCase() : '';
  const mime = (downloadItem.mime || '').toLowerCase();
  const isTorrentDownload = (
    ext === 'torrent' ||
    mime.includes('bittorrent') ||
    /\.torrent(\?.*)?$/i.test(url)
  );

  // Ignore HTML/HTM page saves (unless it's actually a torrent file)
  if (!isTorrentDownload && (ext === 'html' || ext === 'htm') && (!mime || mime.includes('text/html'))) {
    suggest();
    return;
  }

  const dispatchDownload = async () => {
    let torrentBase64 = null;
    if (isTorrentDownload && /^https?:\/\//i.test(url)) {
      try {
        const tRes = await fetch(url, { signal: AbortSignal.timeout(2500) });
        if (tRes.ok) {
          const buf = new Uint8Array(await tRes.arrayBuffer());
          // Verify bencoded dictionary header ('d') so HTML error pages aren't misread
          if (buf.length > 10 && buf[0] === 0x64) {
            let binary = '';
            for (let i = 0; i < buf.length; i += 0x8000) {
              binary += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
            }
            torrentBase64 = btoa(binary);
          }
        }
      } catch {}
    }

    const cookie = await getCookiesHeaderForUrl(url, downloadItem.referrer || '');
    const res = await fetch(`${MDM_API_BASE}/api/intercept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        filename: cleanName,
        referrer: downloadItem.referrer || '',
        cookie,
        userAgent: navigator.userAgent || '',
        mime: downloadItem.mime || '',
        isTorrent: isTorrentDownload,
        torrentBase64
      }),
      signal: AbortSignal.timeout(3000)
    });
    return res;
  };

  dispatchDownload().then(res => {
    if (res.ok) {
      suggest();
      chrome.downloads.cancel(downloadItem.id, () => {
        chrome.downloads.erase({ id: downloadItem.id }, () => {});
      });
    } else {
      suggest();
    }
  }).catch(err => {
    // MDM Desktop is not running, let Chrome download normally
    console.warn('[MDM Extension] Desktop app not active, allowing Chrome native download:', err);
    suggest();
  });

  return true; // asynchronous suggest callback
});

// Storage for tab media streams & verified titles
const tabMediaStreams = new Map();
const tabTitles = new Map();
const tabOrigins = new Map();
const tabUrls = new Map();

async function getCookiesHeaderForUrl(targetUrl, fallbackUrl = '') {
  if (typeof chrome === 'undefined' || !chrome.cookies || !chrome.cookies.getAll) return '';
  try {
    const readCookies = (u) => new Promise((resolve) => {
      if (!u || !/^https?:\/\//i.test(u)) return resolve([]);
      try {
        chrome.cookies.getAll({ url: u }, (list) => {
          if (chrome.runtime?.lastError || !Array.isArray(list)) return resolve([]);
          resolve(list);
        });
      } catch {
        resolve([]);
      }
    });

    const primary = await readCookies(targetUrl);
    const secondary = (fallbackUrl && fallbackUrl !== targetUrl) ? await readCookies(fallbackUrl) : [];
    const seen = new Map();
    for (const c of [...secondary, ...primary]) {
      if (c && c.name) seen.set(c.name, c.value || '');
    }
    if (seen.size === 0) return '';
    return Array.from(seen.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  } catch {
    return '';
  }
}

function notifyRefreshMatch(tabId, candidateUrl, rawFilename = '') {
  if (!candidateUrl || candidateUrl.startsWith('http://127.0.0.1:8765')) return;
  const send = (tabUrl) => {
    fetch(`${MDM_API_BASE}/api/refresh-wait/match`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: candidateUrl, tabUrl: tabUrl || '', rawFilename }),
      signal: AbortSignal.timeout(800)
    }).catch(() => {});
  };
  const cached = tabId ? tabUrls.get(tabId) : '';
  if (cached || !tabId || typeof chrome === 'undefined' || !chrome.tabs?.get) {
    send(cached);
  } else {
    try {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime?.lastError) return send('');
        send(tab && tab.url ? tab.url : '');
      });
    } catch {
      send('');
    }
  }
}

function cleanTitle(raw) {
  if (!raw) return '';
  let str = String(raw).trim();
  // Remove domain suffixes like "- InternetChicks.com", ". InternetChicks.com", " - YouTube", " | Vimeo", " - EPORNER"
  str = str.replace(/\s*[-–—|•·]\s*(?:YouTube|Vimeo|Dailymotion|Twitter|X|InternetChicks(?:\.com)?|Eporner(?:\.com)?|Pornhub(?:\.com)?|Xvideos(?:\.com)?|SpankBang(?:\.com)?|[a-z0-9-]+(?:\.[a-z]{2,}))\s*$/i, '');
  str = str.replace(/\s*\.\s*(?:InternetChicks(?:\.com)?|Eporner(?:\.com)?|Pornhub(?:\.com)?|Xvideos(?:\.com)?|[a-z0-9-]+\.(?:com|net|org|io|tv|me))\s*$/i, '');
  // Remove site brand prefixes
  str = str.replace(/^(?:EPORNER\.COM|XVIDEOS\.COM|PORNHUB\.COM|INTERNETCHICKS\.COM)\s*[-–—|•·]\s*/i, '');
  // Remove hash codes like [IHfsa9zilFc] or [hQ9C3vSa540]
  str = str.replace(/\[[a-zA-Z0-9_-]{8,}\]/g, '');
  // Collapse duplicate whitespace
  str = str.replace(/\s{2,}/g, ' ');
  // Clean illegal Windows filename chars
  str = str.replace(/[\\/:*?"<>|]/g, '_').trim();
  return str;
}

// 1. CLEAR STREAMS ON ANY PAGE NAVIGATION OR TAB SWITCH
function clearTabStreams(tabId) {
  if (tabId && tabId > 0) {
    tabMediaStreams.delete(tabId);
    tabTitles.delete(tabId);
    tabOrigins.delete(tabId);
    tabUrls.delete(tabId);
  }
}

// Listen to tab status loading or URL change (covers standard navigations, back/forward, and reloads)
if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading' || changeInfo.url) {
      clearTabStreams(tabId);
      if (changeInfo.url) tabUrls.set(tabId, changeInfo.url);
    }
  });
}

// Listen to webNavigation beforeNavigate on top-level frame (frameId === 0)
if (typeof chrome !== 'undefined' && chrome.webNavigation && chrome.webNavigation.onBeforeNavigate) {
  chrome.webNavigation.onBeforeNavigate.addListener((details) => {
    if (details.frameId === 0) {
      clearTabStreams(details.tabId);
    }
  });
}

if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    clearTabStreams(tabId);
  });
}

// 2. REAL-TIME MEDIA STREAM SNIFFER (Captures .mp4, .m3u8, .ts, .webm on any site)
if (typeof chrome !== 'undefined' && chrome.webRequest && chrome.webRequest.onHeadersReceived) {
  try {
    chrome.webRequest.onHeadersReceived.addListener(
      (details) => {
        if (!details.tabId || details.tabId < 0) return;
        const url = details.url || '';
        if (!url.startsWith('http://') && !url.startsWith('https://')) return;

        const headers = details.responseHeaders || [];
        const ctHeader = headers.find(h => h.name && h.name.toLowerCase() === 'content-type');
        const clHeader = headers.find(h => h.name && h.name.toLowerCase() === 'content-length');
        const cdHeader = headers.find(h => h.name && h.name.toLowerCase() === 'content-disposition');
        const contentType = ctHeader && ctHeader.value ? ctHeader.value.toLowerCase() : '';
        const contentLength = clHeader && clHeader.value ? parseInt(clHeader.value, 10) : 0;

        const isMediaUrl = /\.(mp4|webm|m3u8|ts|mkv|mov|avi)\/?(\?.*)?$/i.test(url);
        const isMediaMime = contentType.includes('video/') ||
                            contentType.includes('application/x-mpegurl') ||
                            contentType.includes('application/vnd.apple.mpegurl') ||
                            contentType.includes('audio/mp4');

        // Never capture .m4s / init DASH fragments or tiny sub-150KB tracking responses
        if (/\.(m4s|m4f|cmfv|cmfa)(\?.*)?$/i.test(url)) return;
        if (!isMediaUrl && !isMediaMime) return;
        const isPlaylistUrl = /\.m3u8(\?.*)?$/i.test(url) || contentType.includes('mpegurl');
        if (contentLength > 0 && contentLength < 150 * 1024 && !isPlaylistUrl) return;

        // Filter out individual HLS .ts segment chunks (e.g. seg_001.ts, 480p_h264_000_xyz.ts, 1201_abc.ts)
        const isTsChunk = /\.ts(\?.*)?$/i.test(url) || contentType.includes('video/mp2t');
        let pathnameForChunk = url;
        try { pathnameForChunk = new URL(url).pathname; } catch {}
        const looksLikeHlsFragment = (
          /(?:^|[_\-\/])(?:seg(?:ment)?|frag(?:ment)?|chunk|part|media)[_\-\.]?\d+/i.test(pathnameForChunk) ||
          /[_\-\/]\d{1,6}(?:_[a-z0-9-]+)*\.ts$/i.test(pathnameForChunk) ||
          /h264_\d+_/i.test(pathnameForChunk) ||
          /[?&](?:seg|chunk|frag|part|index)=/i.test(url)
        );
        const existingTabStreams = tabMediaStreams.get(details.tabId) || [];
        const tabHasPlaylist = existingTabStreams.some(s => s.isPlaylist);
        if (isTsChunk && !isPlaylistUrl && (looksLikeHlsFragment || (tabHasPlaylist && contentLength < 15 * 1024 * 1024))) {
          return;
        }

        let streams = tabMediaStreams.get(details.tabId);
        if (!streams) {
          streams = [];
          tabMediaStreams.set(details.tabId, streams);
        }

        // URL normalization for deduplication (strip dynamic cache busters vs path key)
        let normalizedUrl = url;
        let streamKey = url;
        try {
          const u = new URL(url);
          ['t', '_', 'ts', 'time', 'timestamp', 'rnd', 'rand', 'range', 'bytes', 'token', 'sig', 'signature', 'expires', 'exp', 'hash', 'auth'].forEach(p => u.searchParams.delete(p));
          normalizedUrl = u.toString();
          streamKey = `${u.origin}${u.pathname}`;
        } catch {}

        // If exact normalized URL already present (same frame & path), update latest token URL
        const exactExisting = streams.find(s => s.normalizedUrl === normalizedUrl);
        if (exactExisting) {
          exactExisting.url = url;
          exactExisting.frameId = details.frameId ?? exactExisting.frameId;
          notifyRefreshMatch(details.tabId, url, exactExisting.rawFilename || '');
          return;
        }

        let ext = 'MP4';
        let formatType = 'MP4 file';
        if (isPlaylistUrl) {
          ext = 'TS';
          formatType = 'TS file';

          // Asynchronously fetch and parse master m3u8 playlist to extract individual TS quality levels (IDM-style)
          fetch(url, { headers: { 'Accept': '*/*' }, signal: AbortSignal.timeout(3500) })
            .then(res => res.text())
            .then(m3u8Text => {
              if (m3u8Text && m3u8Text.includes('#EXT-X-STREAM-INF')) {
                let sList = tabMediaStreams.get(details.tabId);
                if (!sList) return;
                // Remove unexpanded master playlist placeholder once real variants are extracted
                const masterIdx = sList.findIndex(s => s.streamKey === streamKey && !s.isVariant);
                if (masterIdx !== -1) sList.splice(masterIdx, 1);

                const lines = m3u8Text.split(/\r?\n/);
                for (let i = 0; i < lines.length; i++) {
                  const line = lines[i];
                  if (line.startsWith('#EXT-X-STREAM-INF:')) {
                    const nextLine = lines[i + 1] ? lines[i + 1].trim() : '';
                    if (nextLine && !nextLine.startsWith('#')) {
                      const resMatch = line.match(/RESOLUTION=(\d+x\d+)/i);
                      const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
                      let variantQuality = '';
                      let variantHeight = 0;
                      if (resMatch) {
                        const dims = resMatch[1].split('x');
                        variantHeight = parseInt(dims[1], 10);
                        if (variantHeight >= 2160) variantQuality = '4K (2160p)';
                        else if (variantHeight >= 1080) variantQuality = '1080p Full HD';
                        else if (variantHeight >= 720) variantQuality = '720p HD';
                        else if (variantHeight >= 480) variantQuality = '480p SD';
                        else if (variantHeight >= 360) variantQuality = '360p';
                        else variantQuality = `${variantHeight}p`;
                      }
                      let bwStr = '';
                      if (bwMatch) {
                        bwStr = `${Math.round(parseInt(bwMatch[1], 10) / 1000)} kbps`;
                      }
                      const variantUrl = new URL(nextLine, url).href;
                      let variantKey = variantUrl;
                      try {
                        const vu = new URL(variantUrl);
                        variantKey = `${vu.origin}${vu.pathname}`;
                      } catch {}
                      if (!sList.some(s => s.url === variantUrl || s.streamKey === variantKey)) {
                        sList.unshift({
                          url: variantUrl,
                          normalizedUrl: variantUrl,
                          streamKey: variantKey,
                          parentStreamKey: streamKey,
                          isPlaylist: true,
                          isVariant: true,
                          frameId: details.frameId ?? 0,
                          rawFilename: `${variantQuality || '720p'}.mp4`,
                          ext: 'TS',
                          formatType: 'TS file',
                          quality: variantQuality || '720p HD',
                          sizeStr: bwStr,
                          contentLength: 0
                        });
                      }
                    }
                  }
                }
              }
            }).catch(() => {});
        } else if (url.includes('.ts')) {
          ext = 'TS';
          formatType = 'TS file';
        } else if (url.includes('.webm')) {
          ext = 'WebM';
          formatType = 'WebM file';
        } else if (url.includes('.mkv')) {
          ext = 'MKV';
          formatType = 'MKV file';
        }

        // Quality detection from URL or headers
        let quality = '';
        const qMatch = url.match(/(2160|1440|1080|720|480|360|240)p?/i);
        if (qMatch) {
          const p = parseInt(qMatch[1], 10);
          if (p >= 1080) quality = `${p}p Full HD`;
          else if (p >= 720) quality = `${p}p HD`;
          else quality = `${p}p`;
        } else if (/(\[G\]|_hd|hd|high)/i.test(url)) {
          quality = '720p HD';
        } else if (/(\[H\]|fullhd|fhd|1080)/i.test(url)) {
          quality = '1080p Full HD';
        } else if (contentLength > 550 * 1024 * 1024) {
          quality = '720p HD';
        } else if (contentLength > 150 * 1024 * 1024) {
          quality = '480p';
        } else if (contentLength > 0) {
          quality = '360p';
        }

        let sizeStr = '';
        if (contentLength > 0) {
          sizeStr = `${(contentLength / (1024 * 1024)).toFixed(1)} MB`;
        }

        // Deduplicate only when it is the same stream asset (same origin+pathname),
        // never overwriting a separate video stream on the same page layout
        const existingIdx = streams.findIndex(s => s.streamKey === streamKey && s.formatType === formatType);
        if (existingIdx !== -1) {
          streams[existingIdx].url = url;
          streams[existingIdx].normalizedUrl = normalizedUrl;
          streams[existingIdx].frameId = details.frameId ?? streams[existingIdx].frameId;
          if (sizeStr) streams[existingIdx].sizeStr = sizeStr;
          notifyRefreshMatch(details.tabId, url, streams[existingIdx].rawFilename || '');
          return;
        }

        let rawFilename = '';
        if (cdHeader && cdHeader.value) {
          const m = cdHeader.value.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
          if (m && m[1]) rawFilename = decodeURIComponent(m[1]);
        }
        if (!rawFilename) {
          try {
            const u = new URL(url);
            const segs = u.pathname.split('/').filter(Boolean);
            if (segs.length > 0) rawFilename = decodeURIComponent(segs[segs.length - 1]);
          } catch {}
        }

        streams.push({
          url,
          normalizedUrl,
          streamKey,
          isPlaylist: isPlaylistUrl,
          frameId: details.frameId ?? 0,
          rawFilename: rawFilename || 'video_stream',
          ext,
          formatType,
          quality: quality || 'HD',
          sizeStr,
          contentLength
        });

        notifyRefreshMatch(details.tabId, url, rawFilename || 'video_stream');

        // Keep maximum 24 relevant streams per tab so multi-video layouts retain all streams
        if (streams.length > 24) streams.shift();
      },
      { urls: ['<all_urls>'] },
      ['responseHeaders']
    );
  } catch (err) {
    console.warn('[MDM] Stream sniffer setup warning:', err);
  }
}

// 3. IPC MESSAGE ROUTER
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab ? sender.tab.id : null;

  // Content script reports top-level page title & url
  if (message.type === 'PAGE_NAVIGATION' || message.type === 'PAGE_INITIALIZED') {
    if (tabId) {
      if (message.url) {
        const prevUrl = tabUrls.get(tabId);
        if (prevUrl && prevUrl !== message.url) {
          try {
            const u1 = new URL(prevUrl);
            const u2 = new URL(message.url);
            if (u1.origin !== u2.origin || u1.pathname !== u2.pathname || u1.searchParams.get('v') !== u2.searchParams.get('v')) {
              tabMediaStreams.delete(tabId);
            }
          } catch {
            tabMediaStreams.delete(tabId);
          }
        }
        tabUrls.set(tabId, message.url);
      }
      if (message.title && message.title.toLowerCase() !== 'video') {
        tabTitles.set(tabId, cleanTitle(message.title));
      } else if (sender.tab && sender.tab.title) {
        tabTitles.set(tabId, cleanTitle(sender.tab.title));
      }
      if (message.origin) {
        const prevOrigin = tabOrigins.get(tabId);
        if (prevOrigin && prevOrigin !== message.origin) {
          tabMediaStreams.delete(tabId);
        }
        tabOrigins.set(tabId, message.origin);
      }
    }
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === 'UPDATE_TAB_TITLE') {
    if (tabId && message.title) {
      tabTitles.set(tabId, cleanTitle(message.title));
    }
    sendResponse({ ok: true });
    return true;
  }

  if (message.type === 'GET_SETTINGS') {
    syncSettingsFromDaemon();
    sendResponse(cachedSettings);
    return true;
  }

  if (message.type === 'GET_TAB_MEDIA_STREAMS') {
    const rawStreams = tabId ? (tabMediaStreams.get(tabId) || []) : [];
    const senderFrame = sender.frameId ?? 0;
    const streams = [...rawStreams].sort((a, b) => {
      const aMatch = (a.frameId ?? 0) === senderFrame ? 0 : 1;
      const bMatch = (b.frameId ?? 0) === senderFrame ? 0 : 1;
      return aMatch - bMatch;
    });
    const verifiedTitle = (tabId ? tabTitles.get(tabId) : null) ||
                          (sender.tab && sender.tab.title ? cleanTitle(sender.tab.title) : 'Video');
    sendResponse({ streams, pageTitle: verifiedTitle, frameId: senderFrame });
    return true;
  }

  if (message.type === 'QUERY_REMOTE_FORMATS') {
    fetch(`${MDM_API_BASE}/api/video-formats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: message.url }),
      signal: AbortSignal.timeout(4500)
    })
      .then(res => res.ok ? res.json() : { formats: [] })
      .then(data => sendResponse(data || { formats: [] }))
      .catch(() => sendResponse({ formats: [] }));
    return true;
  }

  if (message.type === 'CAPTURE_MAGNET') {
    fetch(`${MDM_API_BASE}/api/torrent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ magnetUri: message.uri })
    }).then(res => res.json()).then(sendResponse).catch(err => sendResponse({ error: err.message }));
    return true;
  }

  if (message.type === 'CAPTURE_VIDEO_STREAM' || message.type === 'CAPTURE_VIDEO_URL') {
    const targetUrl = message.url || message.videoUrl;
    const finalTitle = cleanTitle(message.title || (tabId ? tabTitles.get(tabId) : '') || (sender.tab ? sender.tab.title : ''));
    const tabUrl = sender.tab ? sender.tab.url : '';

    getCookiesHeaderForUrl(targetUrl, tabUrl).then((cookie) =>
      fetch(`${MDM_API_BASE}/api/video-stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: targetUrl,
          title: finalTitle,
          format: message.format || 'best',
          referrer: tabUrl,
          cookie,
          userAgent: navigator.userAgent || ''
        })
      }).then(res => res.json())
    ).then(sendResponse).catch(err => sendResponse({ error: err.message }));
    return true;
  }
});

// 4. CONTEXT MENU SETUP
try {
  if (typeof chrome !== 'undefined' && chrome.contextMenus) {
    chrome.runtime.onInstalled.addListener(() => {
      try {
        chrome.contextMenus.create({
          id: 'mdm-download-context',
          title: '⚡ Download with MDM',
          contexts: ['link', 'image', 'video', 'audio']
        }, () => {
          if (chrome.runtime.lastError) {}
        });
      } catch {}
    });

    if (chrome.contextMenus.onClicked) {
      chrome.contextMenus.onClicked.addListener((info, tab) => {
        const targetUrl = info.linkUrl || info.srcUrl || info.pageUrl;
        if (!targetUrl) return;

        if (targetUrl.startsWith('magnet:')) {
          fetch(`${MDM_API_BASE}/api/torrent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ magnetUri: targetUrl })
          }).catch(console.error);
          return;
        }

        getCookiesHeaderForUrl(targetUrl, tab ? tab.url : '').then((cookie) =>
          fetch(`${MDM_API_BASE}/api/intercept`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: targetUrl,
              referrer: tab ? tab.url : '',
              cookie,
              userAgent: navigator.userAgent || '',
              filename: '',
              isTorrent: /\.torrent(\?.*)?$/i.test(targetUrl)
            })
          })
        ).catch(console.error);
      });
    }
  }
} catch (err) {
  console.warn('[MDM Extension] Context menu initialization skipped:', err);
}
