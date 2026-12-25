import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, spawn } from 'node:child_process';
import os from 'node:os';
import { DownloadTask } from '../engine/http-client.js';
import { StreamExtractorTask } from '../engine/stream-extractor.js';
import { TorrentTask } from '../torrent/torrent-client.js';
import { FolderCategorizer } from '../engine/folder-categorizer.js';
import { BandwidthLimiter } from '../engine/rate-limiter.js';
import { MediaConverter } from '../engine/media-converter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class RpcServer {
  /**
   * @param {Object} options
   * @param {import('../ledger/database.js').DownloadLedger} options.ledger
   * @param {import('../ledger/preflight.js').PreflightInspector} options.preflight
   * @param {number} [options.port=8765]
   * @param {Function} [options.onDownloadIntercepted]
   */
  constructor({ ledger, preflight, port = 8765, onDownloadIntercepted = null, onDownloadPrompt = null, onAction = null, onSettingsChanged = null, getAppUpdateState = null, onAppUpdateAction = null }) {
    this.ledger = ledger;
    this.preflight = preflight;
    this.port = port;
    this.onDownloadIntercepted = onDownloadIntercepted;
    this.onDownloadPrompt = onDownloadPrompt;
    this.onAction = onAction;
    this.onSettingsChanged = onSettingsChanged;
    this.getAppUpdateState = getAppUpdateState;
    this.onAppUpdateAction = onAppUpdateAction;
    this.activeTasks = new Map();
    this.pendingPrompts = new Map();
    this.pendingRefresh = null;
    this.lastRefreshResult = null;
    this.uiDistPath = path.resolve(__dirname, '../../../ui');
    this.limiter = new BandwidthLimiter(0);

    this.applySettings(this.ledger.getSettings());
    this._restoreIncompleteTasks();
  }

  applySettings(settings) {
    if (!settings) return;
    if (settings.downloadDir) {
      FolderCategorizer.setBaseMdmDir(settings.downloadDir);
    }
    FolderCategorizer.setCategorizeEnabled(settings.categorizeFolders !== false);
    FolderCategorizer.setCategoryPaths(settings.categoryPaths || {});
    FolderCategorizer.ensureAllDirectories();
    if (this.limiter) {
      this.limiter.setLimitKbps(settings.speedLimitKbps || 0);
    }
    this._pumpQueue();
    if (typeof this.onSettingsChanged === 'function') {
      this.onSettingsChanged(settings);
    }
  }

  _registerTask(task, taskId = null) {
    const id = taskId || `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    this.activeTasks.set(id, task);

    task.on('progress', snapshot => {
      task._lastSnapshot = snapshot;
    });
    task.on('error', err => {
      console.warn('[MDM Task Error]', err.message);
      task._lastSnapshot = {
        ...(task._lastSnapshot || {}),
        isError: true,
        errorMessage: err.message
      };
      this._pumpQueue();
    });
    task.on('status', (st) => {
      if (st && (st.state === 'PAUSED' || st.state === 'ERROR' || st.state === 'ABORTED')) {
        this._pumpQueue();
      }
    });
    task.on('completed', () => {
      this.activeTasks.delete(id);
      this._pumpQueue();
    });

    return id;
  }

  _restoreIncompleteTasks() {
    try {
      const incomplete = this.ledger.listIncompleteDownloads();
      for (const rec of incomplete) {
        if (rec.task_type === 'stream') continue;
        // Skip 0-byte dead failed links in active queue (they remain visible in the Failed tab from ledger)
        if (rec.status === 'failed' && (!rec.downloaded_bytes || rec.downloaded_bytes <= 0)) continue;
        const isTorrentRec = rec.task_type === 'torrent' || rec.info_hash != null;
        const task = isTorrentRec
          ? TorrentTask.restoreFromRecord(rec, { ledger: this.ledger })
          : DownloadTask.restoreFromRecord(rec, {
              ledger: this.ledger,
              preflight: this.preflight,
              limiter: this.limiter
            });
        // Interrupted in-progress tasks come back paused so user doesn't get surprised on launch, ready to Resume
        if (rec.status === 'in_progress') {
          this.ledger.updateStatus(rec.id, 'paused');
        }
        this._registerTask(task, `restored_${rec.id}`);
      }
    } catch (err) {
      console.warn('[MDM] Restore incomplete warning:', err.message);
    }
  }

  _getRunningCount() {
    let running = 0;
    for (const task of this.activeTasks.values()) {
      if (!task.isPaused && !task.isQueued && !task.isError && !task.isAborted && !task._completed) {
        running++;
      }
    }
    return running;
  }

  _pumpQueue() {
    const settings = this.ledger.getSettings();
    const maxConcurrent = Math.max(1, Number(settings.maxConcurrentDownloads) || 4);
    let running = this._getRunningCount();

    if (running >= maxConcurrent) return;

    for (const task of this.activeTasks.values()) {
      if (running >= maxConcurrent) break;
      if (task.isQueued && !task.isError && !task.isAborted && !task._completed) {
        running++;
        Promise.resolve(task.resume()).catch(() => {});
      }
    }
  }

  _extractFilename(url, providedFilename, title, mime = '') {
    let candidate = '';
    if (providedFilename && providedFilename.trim()) {
      candidate = path.basename(providedFilename.trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
    } else if (title && title.trim()) {
      candidate = title.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
    } else {
      try {
        const parsed = new URL(url);
        const dload = parsed.searchParams.get('dload') || parsed.searchParams.get('filename');
        if (dload) {
          candidate = path.basename(decodeURIComponent(dload).trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
        } else {
          const segments = parsed.pathname.split('/').filter(Boolean);
          let name = segments.length > 0 ? decodeURIComponent(segments[segments.length - 1]) : 'download.bin';
          if (name.includes('?')) name = name.split('?')[0];
          candidate = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'download.bin';
        }
      } catch {
        candidate = 'download.bin';
      }
    }

    // Ensure valid file extension when Chrome/URL title truncation (e.g. unescaped '#' in filename) stripped '.mp4'
    const hasKnownExt = /\.[a-z0-9]{2,6}$/i.test(candidate);
    if (!hasKnownExt) {
      let inferredExt = '';
      try {
        const parsed = new URL(url);
        const dload = parsed.searchParams.get('dload') || parsed.searchParams.get('filename') || '';
        const dExt = dload.match(/\.([a-z0-9]{2,6})$/i);
        if (dExt) {
          inferredExt = `.${dExt[1].toLowerCase()}`;
        } else {
          const cleanPath = parsed.pathname.replace(/\/+$/, '');
          const pExt = cleanPath.match(/\.([a-z0-9]{2,6})$/i);
          if (pExt) inferredExt = `.${pExt[1].toLowerCase()}`;
        }
      } catch {}

      if (!inferredExt && mime) {
        const m = String(mime).toLowerCase();
        if (m.includes('video/mp4')) inferredExt = '.mp4';
        else if (m.includes('video/webm')) inferredExt = '.webm';
        else if (m.includes('matroska')) inferredExt = '.mkv';
        else if (m.includes('quicktime')) inferredExt = '.mov';
        else if (m.includes('video/mp2t') || m.includes('mpegurl')) inferredExt = '.ts';
        else if (m.includes('audio/mpeg')) inferredExt = '.mp3';
      }

      if (inferredExt) {
        candidate = `${candidate}${inferredExt}`;
      } else if (title && title.trim() && !providedFilename) {
        candidate = `${candidate}.mp4`;
      }
    }

    return candidate || 'download.bin';
  }

  _isStreamingTarget(url, mime = '') {
    if (!url) return false;
    const lowerMime = String(mime || '').toLowerCase();
    if (lowerMime.includes('mpegurl') || lowerMime.includes('dash+xml') || lowerMime.includes('video/mp2t')) {
      return true;
    }

    let pathname = url;
    try {
      pathname = new URL(url).pathname.toLowerCase();
    } catch {
      pathname = url.split('?')[0].split('#')[0].toLowerCase();
    }
    pathname = pathname.replace(/\/+$/, '');

    if (/\.(m3u8|mpd)$/i.test(pathname)) {
      return true;
    }

    // Direct CDN media/binary files (including URLs ending in '.mp4/?token=...') must
    // go through multi-connection HTTP range DownloadTask, never single-stream yt-dlp.
    if (
      /\.(mp4|m4v|webm|mkv|mov|avi|flv|wmv|ts|m4a|mp3|aac|ogg|wav|flac|zip|rar|7z|tar|gz|iso|exe|msi|apk|pdf|bin)$/i.test(pathname) ||
      lowerMime.startsWith('video/mp4') ||
      lowerMime.startsWith('video/webm') ||
      lowerMime.startsWith('application/octet-stream')
    ) {
      return false;
    }

    return (
      url.includes('youtube.com') ||
      url.includes('youtu.be') ||
      url.includes('vimeo.com') ||
      url.includes('tiktok.com') ||
      url.includes('twitter.com') ||
      url.includes('x.com') ||
      url.includes('facebook.com') ||
      url.includes('dailymotion.com') ||
      url.includes('twitch.tv') ||
      url.includes('cumzie.com') ||
      url.includes('eporner.com') ||
      url.includes('spankbang.com') ||
      url.includes('xhamster.com') ||
      url.includes('pornhub.com') ||
      url.includes('xvideos.com') ||
      url.includes('internetchicks.com') ||
      url.includes('tapecontent.net') ||
      url.includes('streamtape.com') ||
      url.includes('pimpbunny.com')
    );
  }

  _getActivePendingRefresh() {
    if (!this.pendingRefresh) return null;
    if (Date.now() - this.pendingRefresh.startedAt > 5 * 60 * 1000) {
      this.pendingRefresh = null;
      return null;
    }
    return this.pendingRefresh;
  }

  _doesStreamMatchRefresh(candidateUrl, tabUrl, candidateName, pending) {
    if (!candidateUrl || !pending) return false;
    try {
      const cand = new URL(candidateUrl);
      const old = new URL(pending.oldUrl || 'http://invalid.local/');

      if (pending.referrer && tabUrl) {
        try {
          const refU = new URL(pending.referrer);
          const tabU = new URL(tabUrl);
          if (refU.origin !== tabU.origin) return false;
          // Prefer same page path if referrer has one
          if (refU.pathname && refU.pathname !== '/' && tabU.pathname !== refU.pathname) return false;
        } catch {}
      }

      // 1. Exact path match on different host/token query (very common on signed CDN links)
      const candStem = cand.pathname.split('/').pop() || '';
      const oldStem = old.pathname.split('/').pop() || '';
      if (candStem && oldStem && candStem.toLowerCase() === oldStem.toLowerCase()) return true;

      // 2. Match target filename stem
      const targetNameBase = (pending.filename || '').replace(/\.[^.]+$/, '').toLowerCase();
      const candFileBase = (candidateName || candStem || '').replace(/\.[^.]+$/, '').toLowerCase();
      if (targetNameBase && candFileBase && (candFileBase === targetNameBase || candFileBase.includes(targetNameBase))) {
        return true;
      }

      // 3. Same referrer page + same file extension (e.g. .mp4 or .m3u8)
      if (pending.referrer && tabUrl) {
        const oldExt = (oldStem.split('.').pop() || '').toLowerCase();
        const candExt = (candStem.split('.').pop() || '').toLowerCase();
        if (oldExt && candExt && oldExt === candExt) return true;
      }
    } catch {}
    return false;
  }

  async _applyRefreshToTask({ taskId, ledgerId = null, newUrl, newReferrer = '' }) {
    let task = taskId ? this.activeTasks.get(taskId) : null;
    if (!task && ledgerId) {
      for (const [id, t] of this.activeTasks.entries()) {
        if (t.ledgerId === Number(ledgerId)) {
          task = t;
          taskId = id;
          break;
        }
      }
    }
    if (!task && ledgerId) {
      const rec = this.ledger.getDownloadById(Number(ledgerId));
      if (rec && rec.info_hash == null) {
        task = DownloadTask.restoreFromRecord(rec, {
          ledger: this.ledger,
          preflight: this.preflight,
          limiter: this.limiter
        });
        taskId = this._registerTask(task, `restored_${rec.id}`);
      }
    }
    if (!task) return null;

    if (task._lastSnapshot) {
      task._lastSnapshot.isError = false;
      task._lastSnapshot.errorMessage = '';
    }
    if (typeof task.refreshUrl === 'function') {
      await task.refreshUrl(newUrl, true, newReferrer || null);
    } else {
      task.url = newUrl.trim();
      if (newReferrer) task.headers = { ...(task.headers || {}), Referer: newReferrer };
      await task.resume();
    }
    return { taskId, task };
  }

  _isTorrentRequest({ url = '', filename = '', mime = '', isTorrent = false, torrentBase64 = null, preflightResult = null } = {}) {
    if (isTorrent || torrentBase64 || (preflightResult && preflightResult.isTorrent)) return true;
    const u = String(url || '').trim();
    const f = String(filename || '').trim().toLowerCase();
    const m = String(mime || '').trim().toLowerCase();
    if (u.startsWith('magnet:')) return true;
    if (m.includes('bittorrent')) return true;
    if (f.endsWith('.torrent')) return true;
    if (/\.torrent(\?.*)?$/i.test(u)) return true;
    return false;
  }

  async handleExternalInput(rawInput) {
    const input = String(rawInput || '').trim();
    if (!input) return null;
    const settings = this.ledger.getSettings();
    const isLocalTorrentFile = !input.startsWith('magnet:') && fs.existsSync(input) && /\.torrent$/i.test(input);
    let filename = path.basename(input);
    let torrentBase64 = null;
    let displayTitle = filename.replace(/\.torrent$/i, '');

    if (isLocalTorrentFile) {
      try {
        torrentBase64 = fs.readFileSync(input).toString('base64');
      } catch {}
    } else if (input.startsWith('magnet:')) {
      const p = this.preflight.parseMagnet(input);
      displayTitle = p.displayName || 'Torrent Download';
      filename = displayTitle;
    }

    if (settings.askBeforeDownload !== false && this.onDownloadPrompt) {
      return await this._createDownloadPrompt({
        url: input,
        filename,
        title: displayTitle,
        isTorrent: true,
        torrentBase64
      });
    }

    return this._launchDownloadTask({
      url: input,
      filename,
      title: displayTitle,
      isTorrent: true,
      torrentBase64,
      force: settings.duplicateCheck === false
    });
  }

  _launchDownloadTask({ url, filename, title = '', format = 'best', referrer = '', cookie = '', userAgent = '', mime = '', category = '', destinationPath = '', description = null, connections = null, startPaused = false, force = true, preflightResult = null, isTorrent: forceTorrent = false, torrentBase64 = null }) {
    const settings = this.ledger.getSettings();
    const isTorrent = this._isTorrentRequest({ url, filename, mime, isTorrent: forceTorrent, torrentBase64, preflightResult });
    const resolvedTorrentBase64 = torrentBase64 || (preflightResult && preflightResult.torrentBase64) || null;
    // Only route actual streaming sites, manifests (.m3u8/.mpd), or explicit audio extraction to StreamExtractorTask;
    // direct video file URLs with quality tags (e.g. 1080p MP4) use our instant 8-connection HTTP engine.
    const isAudioConvert = format === 'audio' && !/\.mp3(\?.*)?$/i.test(url || '');
    const isStreaming = !isTorrent && (this._isStreamingTarget(url, mime) || isAudioConvert);

    const cleanName = isTorrent ? (filename || title || 'Torrent Download').replace(/\.torrent$/i, '') : filename;
    const resolvedCategory = category || (isTorrent ? 'Torrents' : (isStreaming ? (format === 'audio' ? 'Music' : 'Video') : FolderCategorizer.getCategoryForFile(cleanName, false)));
    const resolvedDest = destinationPath
      ? (isTorrent ? destinationPath : FolderCategorizer.ensureUniquePath(destinationPath))
      : FolderCategorizer.getDestinationPath(cleanName, isTorrent, resolvedCategory);

    let task;
    if (isTorrent) {
      const destDir = path.dirname(resolvedDest);
      task = new TorrentTask({
        magnetUri: (url && url.startsWith('magnet:')) ? url : '',
        torrentUrl: (url && !url.startsWith('magnet:')) ? url : '',
        torrentBase64: resolvedTorrentBase64,
        referrer: referrer || '',
        destinationDir: destDir,
        ledger: this.ledger,
        sequential: false,
        filename: (preflightResult && preflightResult.filename) || cleanName,
        totalSize: (preflightResult && preflightResult.fileSize) || 0,
        infoHash: (preflightResult && preflightResult.infoHash) || null
      });
    } else if (isStreaming) {
      task = new StreamExtractorTask({
        url,
        title: title || filename.replace(/\.[^.]+$/, ''),
        format: format || settings.defaultVideoQuality || 'best',
        referrer: referrer || '',
        cookie: cookie || '',
        userAgent: userAgent || '',
        destinationPath: resolvedDest,
        category: resolvedCategory,
        ledger: this.ledger
      });
    } else {
      const reqHeaders = {};
      if (referrer) reqHeaders.Referer = referrer;
      if (cookie) reqHeaders.Cookie = cookie;
      if (userAgent) reqHeaders['User-Agent'] = userAgent;
      task = new DownloadTask({
        url,
        destinationPath: resolvedDest,
        ledger: this.ledger,
        preflight: this.preflight,
        maxConnections: connections || settings.maxConnections || 8,
        headers: reqHeaders,
        limiter: this.limiter,
        category: resolvedCategory,
        description,
        preflightResult
      });
      task.filename = path.basename(resolvedDest);
      task.url = url;
      task.destinationPath = resolvedDest;
      task.category = resolvedCategory;
    }

    const maxConcurrent = Math.max(1, Number(settings.maxConcurrentDownloads) || 4);
    const shouldQueue = !startPaused && (this._getRunningCount() >= maxConcurrent);
    const taskId = this._registerTask(task);

    if (this.onDownloadIntercepted && settings.focusOnIntercept === true) {
      this.onDownloadIntercepted(task);
    }

    if (startPaused) {
      if (typeof task.queuePaused === 'function') {
        task.queuePaused({ status: 'paused' });
      } else {
        task.isPaused = true;
      }
      return { taskId, task, destinationPath: resolvedDest };
    }

    if (shouldQueue) {
      if (typeof task.queuePaused === 'function') {
        task.queuePaused({ status: 'queued' });
      } else {
        task.isPaused = true;
        task.isQueued = true;
      }
      return { taskId, task, destinationPath: resolvedDest, queued: true };
    }

    task.start(force).then((res) => {
      if (!res || res.status === 'COMPLETED' || res.status === 'ABORTED') {
        this.activeTasks.delete(taskId);
        this._pumpQueue();
      }
    }).catch((err) => {
      const msg = (err && err.message) ? err.message : 'Download failed';
      task.isError = true;
      task.errorMessage = msg;
      task._lastSnapshot = {
        ...(task._lastSnapshot || {}),
        isError: true,
        errorMessage: msg
      };
      if (this.ledger) {
        if (!task.ledgerId) {
          task.ledgerId = this.ledger.recordDownload({
            url: task.url || url,
            filename: task.filename || cleanName,
            filePath: task.destinationPath || resolvedDest,
            fileSize: task.totalSize || 0,
            status: 'failed',
            description: description || null,
            referrer: referrer || null,
            taskType: isTorrent ? 'torrent' : (isStreaming ? 'stream' : 'http'),
            category: resolvedCategory,
            maxConnections: task.maxConnections || 8
          });
        }
        this.ledger.saveCheckpoint(task.ledgerId, { status: 'failed', errorMessage: msg });
      }
      this._pumpQueue();
    });

    return { taskId, task, destinationPath: resolvedDest };
  }

  _getDiskSpace(targetPath) {
    try {
      let checkPath = targetPath || FolderCategorizer.getBaseMdmDir();
      while (checkPath && !fs.existsSync(checkPath)) {
        const parent = path.dirname(checkPath);
        if (parent === checkPath) break;
        checkPath = parent;
      }
      const stats = fs.statfsSync(checkPath || os.homedir());
      const bsize = Number(stats.bsize || 4096);
      const totalBytes = Number(stats.blocks || 0) * bsize;
      const freeBytes = Number(stats.bavail ?? stats.bfree ?? 0) * bsize;
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      const usedPercent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
      return {
        path: targetPath || FolderCategorizer.getBaseMdmDir(),
        totalBytes,
        freeBytes,
        usedBytes,
        usedPercent
      };
    } catch {
      return {
        path: targetPath || FolderCategorizer.getBaseMdmDir(),
        totalBytes: 0,
        freeBytes: 0,
        usedBytes: 0,
        usedPercent: 0
      };
    }
  }

  async _createDownloadPrompt({ url, filename, title = '', format = 'best', referrer = '', cookie = '', userAgent = '', mime = '', isStreaming = false, connections = null, isTorrent: forceTorrent = false, torrentBase64 = null }) {
    const settings = this.ledger.getSettings();
    let isTorrent = this._isTorrentRequest({ url, filename, mime, isTorrent: forceTorrent, torrentBase64 });
    const displayName = isTorrent ? (filename || title || 'Torrent Download').replace(/\.torrent$/i, '') : filename;
    const category = isTorrent ? 'Torrents' : (isStreaming ? (format === 'audio' ? 'Music' : 'Video') : FolderCategorizer.getCategoryForFile(displayName, false));
    const destinationPath = FolderCategorizer.getDestinationPath(displayName, isTorrent, category);
    const disk = this._getDiskSpace(path.dirname(destinationPath));

    const promptId = `prompt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const promptObj = {
      id: promptId,
      url,
      title: title || displayName,
      filename: displayName,
      category,
      destinationPath,
      fileSize: null,
      format,
      referrer,
      cookie,
      userAgent,
      mime,
      isStreaming,
      isTorrent,
      torrentBase64: torrentBase64 || null,
      connections: connections || settings.maxConnections || 8,
      isDuplicate: false,
      duplicateInfo: null,
      probeDone: false,
      rememberCategoryPath: Boolean(settings.categoryPaths && settings.categoryPaths[category]),
      categorySavedDir: FolderCategorizer.getDirForCategory(category),
      availableDiskBytes: disk.freeBytes
    };

    this.pendingPrompts.set(promptId, promptObj);

    // Quick synchronous pre-check against disk/ledger + background HTTP/.torrent probe
    if (settings.duplicateCheck !== false || isTorrent) {
      const catDir = FolderCategorizer.getDirForCategory(category);
      const exactDiskPath = path.join(catDir, displayName);
      if (displayName && displayName !== 'download.bin' && fs.existsSync(exactDiskPath)) {
        try {
          const st = fs.statSync(exactDiskPath);
          if (st.size > 0) {
            promptObj.isDuplicate = true;
            promptObj.duplicateInfo = {
              title: `You already downloaded "${displayName}"`,
              description: `A file with this name already exists in your ${category} folder.`,
              location: exactDiskPath,
              state: 'EXISTS',
              existingSize: st.size,
              filename: displayName
            };
          }
        } catch {}
      }

      const probeHeaders = {};
      if (referrer) probeHeaders.Referer = referrer;
      if (cookie) probeHeaders.Cookie = cookie;
      if (userAgent) probeHeaders['User-Agent'] = userAgent;
      const probeTargetPromise = this.preflight.probe(url, {
        headers: probeHeaders,
        torrentBase64: torrentBase64 || null
      })
        .then((probe) => {
          if (probe) {
            promptObj.preflightResult = probe;
            if (probe.isTorrent) {
              isTorrent = true;
              promptObj.isTorrent = true;
              promptObj.category = 'Torrents';
              if (probe.torrentBase64) promptObj.torrentBase64 = probe.torrentBase64;
              const tName = probe.filename || promptObj.filename;
              if (tName) {
                promptObj.filename = tName;
                promptObj.title = tName;
                promptObj.destinationPath = FolderCategorizer.getDestinationPath(tName, true, 'Torrents');
              }
            }
            if (probe.fileSize && probe.fileSize > 1) {
              promptObj.fileSize = probe.fileSize;
            }
            if (!probe.isTorrent && probe.filename && !title && (!filename || filename === 'download.bin')) {
              promptObj.filename = probe.filename;
              promptObj.category = FolderCategorizer.getCategoryForFile(probe.filename, isTorrent);
              promptObj.destinationPath = FolderCategorizer.getDestinationPath(probe.filename, isTorrent, promptObj.category);
            }
            if (probe.isDuplicate && !promptObj.isDuplicate) {
              promptObj.isDuplicate = true;
              promptObj.duplicateInfo = {
                ...probe.message,
                fileStatus: probe.fileStatus || null,
                existingSize: probe.fileSize || null,
                filename: probe.filename || promptObj.filename
              };
            }
          }
          promptObj.probeDone = true;
        })
        .catch(() => {
          promptObj.probeDone = true;
        });

      // Wait briefly (50ms) for instant hits (or cached .torrent buffer) while dialog opens immediately
      await Promise.race([
        probeTargetPromise,
        new Promise(r => setTimeout(r, isTorrent && torrentBase64 ? 250 : 50))
      ]);
    } else {
      promptObj.probeDone = true;
    }

    if (this.onDownloadPrompt) {
      this.onDownloadPrompt(promptObj);
    }
    return promptObj;
  }

  start() {
    const server = http.createServer(async (req, res) => {
      // CORS headers
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
      }

      const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;

      try {
        // API Route: Intercept from Chrome
        if (pathname === '/api/intercept' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const pendingRef = this._getActivePendingRefresh();
          if (pendingRef && body.url && body.fromRefresh !== false) {
            const applied = await this._applyRefreshToTask({
              taskId: pendingRef.taskId,
              ledgerId: pendingRef.ledgerId,
              newUrl: body.url,
              newReferrer: body.referrer || ''
            });
            if (applied) {
              this.pendingRefresh = null;
              this.lastRefreshResult = { taskId: applied.taskId, newUrl: body.url, resolvedAt: Date.now() };
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, refreshed: true, taskId: applied.taskId }));
            }
          }
          const settings = this.ledger.getSettings();
          const rawFilename = this._extractFilename(body.url, body.filename, body.title, body.mime || '');
          const isTorrent = this._isTorrentRequest({
            url: body.url,
            filename: rawFilename,
            mime: body.mime || '',
            isTorrent: body.isTorrent === true,
            torrentBase64: body.torrentBase64 || null
          });
          const isStreamingSite = !isTorrent && this._isStreamingTarget(body.url, body.mime || '');

          if (settings.askBeforeDownload !== false && body.skipPrompt !== true && this.onDownloadPrompt) {
            const promptObj = await this._createDownloadPrompt({
              url: body.url,
              filename: rawFilename,
              title: body.title || (rawFilename !== 'download.bin' ? rawFilename.replace(/\.[^.]+$/, '') : ''),
              format: body.format || settings.defaultVideoQuality || 'best',
              referrer: body.referrer || '',
              cookie: body.cookie || '',
              userAgent: body.userAgent || '',
              mime: body.mime || '',
              isStreaming: isStreamingSite,
              isTorrent,
              torrentBase64: body.torrentBase64 || null
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, prompted: true, promptId: promptObj.id, destinationPath: promptObj.destinationPath }));
          }

          let cachedProbe = null;
          if ((settings.duplicateCheck !== false || isTorrent) && body.force !== true && this.onDownloadPrompt) {
            const probeHeaders = {};
            if (body.referrer) probeHeaders.Referer = body.referrer;
            if (body.cookie) probeHeaders.Cookie = body.cookie;
            if (body.userAgent) probeHeaders['User-Agent'] = body.userAgent;
            const probe = await this.preflight.probe(body.url, {
              headers: probeHeaders,
              torrentBase64: body.torrentBase64 || null
            }).catch(() => null);
            cachedProbe = probe;
            if (probe && probe.isDuplicate) {
              const promptObj = await this._createDownloadPrompt({
                url: body.url,
                filename: rawFilename,
                title: body.title || '',
                format: body.format || 'best',
                referrer: body.referrer || '',
                cookie: body.cookie || '',
                userAgent: body.userAgent || '',
                mime: body.mime || '',
                isStreaming: isStreamingSite,
                isTorrent: isTorrent || Boolean(probe.isTorrent),
                torrentBase64: body.torrentBase64 || probe.torrentBase64 || null
              });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, prompted: true, promptId: promptObj.id, duplicate: true }));
            }
          }

          const started = this._launchDownloadTask({
            url: body.url,
            filename: rawFilename,
            title: body.title || (rawFilename !== 'download.bin' ? rawFilename.replace(/\.[^.]+$/, '') : ''),
            format: body.format || settings.defaultVideoQuality || 'best',
            referrer: body.referrer || '',
            cookie: body.cookie || '',
            userAgent: body.userAgent || '',
            mime: body.mime || '',
            isTorrent,
            torrentBase64: body.torrentBase64 || null,
            force: true,
            preflightResult: cachedProbe
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, taskId: started.taskId, destinationPath: started.destinationPath }));
        }

        // API Route: Video Stream Extractor
        if (pathname === '/api/video-stream' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const pendingRef = this._getActivePendingRefresh();
          if (pendingRef && body.url) {
            const applied = await this._applyRefreshToTask({
              taskId: pendingRef.taskId,
              ledgerId: pendingRef.ledgerId,
              newUrl: body.url,
              newReferrer: body.referrer || ''
            });
            if (applied) {
              this.pendingRefresh = null;
              this.lastRefreshResult = { taskId: applied.taskId, newUrl: body.url, resolvedAt: Date.now() };
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: true, refreshed: true, taskId: applied.taskId }));
            }
          }
          const settings = this.ledger.getSettings();
          const rawFilename = this._extractFilename(body.url, body.filename, body.title, body.mime || '');
          const chosenFormat = body.format || settings.defaultVideoQuality || 'best';
          const isStreaming = this._isStreamingTarget(body.url, body.mime || '');

          if (settings.askBeforeDownload !== false && body.skipPrompt !== true && this.onDownloadPrompt) {
            const promptObj = await this._createDownloadPrompt({
              url: body.url,
              filename: rawFilename,
              title: body.title || '',
              format: chosenFormat,
              referrer: body.referrer || '',
              cookie: body.cookie || '',
              userAgent: body.userAgent || '',
              mime: body.mime || '',
              isStreaming
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, prompted: true, promptId: promptObj.id, destinationPath: promptObj.destinationPath }));
          }

          const started = this._launchDownloadTask({
            url: body.url,
            filename: rawFilename,
            title: body.title || '',
            format: chosenFormat,
            referrer: body.referrer || '',
            cookie: body.cookie || '',
            userAgent: body.userAgent || '',
            mime: body.mime || '',
            force: true
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, taskId: started.taskId, destinationPath: started.destinationPath }));
        }

        // API Route: Video Formats Query (Real available resolutions)
        if (pathname === '/api/video-formats' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const result = await StreamExtractorTask.getAvailableFormats(body.url);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(result || { formats: [] }));
        }

        // API Route: Manual Download
        if (pathname === '/api/download' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const settings = this.ledger.getSettings();
          const rawFilename = this._extractFilename(body.url, body.filename, body.title);
          const isTorrent = this._isTorrentRequest({ url: body.url, filename: rawFilename, mime: body.mime || '', isTorrent: body.isTorrent === true, torrentBase64: body.torrentBase64 || null });
          const isStreaming = !isTorrent && this._isStreamingTarget(body.url, '');

          if (settings.askBeforeDownload !== false && body.skipPrompt !== true && this.onDownloadPrompt) {
            const promptObj = await this._createDownloadPrompt({
              url: body.url,
              filename: rawFilename,
              title: body.title || '',
              format: body.format || settings.defaultVideoQuality || 'best',
              referrer: body.referrer || '',
              mime: body.mime || '',
              connections: body.connections,
              isStreaming,
              isTorrent,
              torrentBase64: body.torrentBase64 || null
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, prompted: true, promptId: promptObj.id, destinationPath: promptObj.destinationPath }));
          }

          const started = this._launchDownloadTask({
            url: body.url,
            filename: rawFilename,
            title: body.title || '',
            format: body.format || 'best',
            destinationPath: body.destinationPath || '',
            connections: body.connections,
            isTorrent,
            torrentBase64: body.torrentBase64 || null,
            force: body.force === true || settings.duplicateCheck === false
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, taskId: started.taskId, destinationPath: started.destinationPath }));
        }

        // API Route: Pending Download Prompt Endpoints
        if (pathname === '/api/prompt' && req.method === 'GET') {
          const promptId = parsedUrl.searchParams.get('id');
          const promptObj = promptId ? this.pendingPrompts.get(promptId) : null;
          if (!promptObj) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Prompt not found' }));
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(promptObj));
        }

        if (pathname === '/api/prompt/category-dir' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const cat = body.category || 'General';
          const filename = body.filename ? path.basename(body.filename) : 'download.bin';
          const settings = this.ledger.getSettings();
          const dest = FolderCategorizer.getDestinationPath(filename, cat === 'Torrents', cat);
          const categoryDir = FolderCategorizer.getDirForCategory(cat);
          const disk = this._getDiskSpace(categoryDir);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            destinationPath: dest,
            categoryDir,
            remembered: Boolean(settings.categoryPaths && settings.categoryPaths[cat]),
            availableDiskBytes: disk.freeBytes
          }));
        }

        if (pathname === '/api/prompt/browse' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const currentPath = body.currentPath || FolderCategorizer.getBaseMdmDir();
          const initialDir = fs.existsSync(path.dirname(currentPath)) ? path.dirname(currentPath) : FolderCategorizer.getBaseMdmDir();
          const initialName = path.basename(currentPath) || 'download.bin';
          const psScript = `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.SaveFileDialog; $d.InitialDirectory = '${initialDir.replace(/'/g, "''")}'; $d.FileName = '${initialName.replace(/'/g, "''")}'; $d.Title = 'Save Download As'; $d.OverwritePrompt = $false; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }`;
          exec(`powershell -NoProfile -Command "${psScript}"`, (err, stdout) => {
            const selected = (stdout || '').trim();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ canceled: !selected, path: selected || null }));
          });
          return;
        }

        if (pathname === '/api/prompt/resolve' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const promptObj = this.pendingPrompts.get(body.promptId);
          if (!promptObj) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Prompt expired' }));
          }

          const action = body.action || 'cancel';
          this.pendingPrompts.delete(body.promptId);

          if (action === 'cancel') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, action: 'cancelled' }));
          }

          if (action === 'open_existing' || action === 'reveal_existing') {
            const target = (promptObj.duplicateInfo && promptObj.duplicateInfo.location) || promptObj.destinationPath;
            const sysAction = action === 'open_existing' ? 'OPEN_FILE' : 'REVEAL_FOLDER';
            if (this.onAction) {
              this.onAction(sysAction, target);
            } else {
              const norm = path.normalize(target);
              if (sysAction === 'OPEN_FILE' && fs.existsSync(norm)) {
                spawn('cmd.exe', ['/c', 'start', '""', norm], { detached: true, stdio: 'ignore' });
              } else if (fs.existsSync(norm)) {
                spawn('explorer.exe', [`/select,${norm}`], { detached: true, stdio: 'ignore' });
              }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, action }));
          }

          // action === 'start' or 'later'
          const finalUrl = (body.url && body.url.trim()) || promptObj.url;
          const finalDest = (body.destinationPath && body.destinationPath.trim()) || promptObj.destinationPath;
          const finalCategory = body.category || promptObj.category;
          const finalFilename = path.basename(finalDest);

          // Persist remembered category directory if checked
          if (body.rememberCategoryPath && finalCategory) {
            const currentSettings = this.ledger.getSettings();
            const catPaths = { ...(currentSettings.categoryPaths || {}) };
            catPaths[finalCategory] = path.dirname(finalDest);
            const saved = this.ledger.updateSettings({ categoryPaths: catPaths });
            this.applySettings(saved);
          }

          const started = this._launchDownloadTask({
            url: finalUrl,
            filename: finalFilename,
            title: promptObj.title || finalFilename.replace(/\.[^.]+$/, ''),
            format: promptObj.format || 'best',
            referrer: promptObj.referrer || '',
            cookie: promptObj.cookie || '',
            userAgent: promptObj.userAgent || '',
            mime: promptObj.mime || '',
            category: finalCategory,
            destinationPath: finalDest,
            description: body.description || null,
            connections: promptObj.connections,
            startPaused: action === 'later',
            force: true,
            isTorrent: Boolean(promptObj.isTorrent),
            torrentBase64: promptObj.torrentBase64 || null,
            preflightResult: finalUrl === promptObj.url ? (promptObj.preflightResult || null) : null
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, action, taskId: started.taskId, destinationPath: started.destinationPath }));
        }

        // API Route: Settings (Get & Update)
        if (pathname === '/api/settings' && req.method === 'GET') {
          const settings = this.ledger.getSettings();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(settings));
        }

        if (pathname === '/api/settings' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          if (body.reset === true) {
            const defaults = this.ledger.getDefaultSettings();
            const saved = this.ledger.updateSettings(defaults);
            this.applySettings(saved);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(saved));
          }
          const saved = this.ledger.updateSettings(body);
          this.applySettings(saved);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(saved));
        }

        if (pathname === '/api/settings/browse-folder' && req.method === 'POST') {
          const psScript = `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select MDM Download Directory'; $f.ShowNewFolderButton = $true; if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }`;
          exec(`powershell -NoProfile -Command "${psScript}"`, (err, stdout) => {
            const selected = (stdout || '').trim();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ canceled: !selected, path: selected || null }));
          });
          return;
        }

        // API Route: Active Downloads (Live Real-Time Telemetry)
        if (pathname === '/api/active' && req.method === 'GET') {
          const tasks = [];
          for (const [id, task] of this.activeTasks.entries()) {
            // Always query the live supervisor for true instantaneous progress and speed
            let liveSnapshot = task.supervisor ? task.supervisor.getSnapshot() : (task._lastSnapshot || null);
            const isErr = Boolean(task.isError || (task._lastSnapshot && task._lastSnapshot.isError));
            const errMsg = task.errorMessage || (task._lastSnapshot && task._lastSnapshot.errorMessage) || '';
            if (isErr || task.isPaused || task.isQueued) {
              liveSnapshot = {
                ...(liveSnapshot || {}),
                totalSpeed: 0,
                activeConnections: 0,
                ...(isErr ? { isError: true, errorMessage: errMsg } : {})
              };
            }
            tasks.push({
              id,
              ledgerId: task.ledgerId || null,
              filename: task.filename,
              url: task.url,
              referrer: (task.headers && task.headers.Referer) || task.referrer || '',
              destinationPath: task.destinationPath,
              category: task.category,
              isPaused: Boolean(task.isPaused),
              isQueued: Boolean(task.isQueued),
              snapshot: liveSnapshot
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(tasks));
        }

        // API Route: Pause Task
        if (pathname === '/api/pause' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const task = this.activeTasks.get(body.taskId);
          if (task) {
            task.isQueued = false;
            task.pause();
            this._pumpQueue();
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }

        // API Route: Resume Task
        if (pathname === '/api/resume' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const task = this.activeTasks.get(body.taskId);
          if (task) {
            if (task._lastSnapshot) {
              task._lastSnapshot.isError = false;
              task._lastSnapshot.errorMessage = '';
            }
            await task.resume();
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }

        // API Route: Refresh Expired URL & Resume
        if (pathname === '/api/refresh-url' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          if ((!body.taskId && !body.ledgerId) || !body.newUrl) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Task or newUrl missing' }));
          }
          const applied = await this._applyRefreshToTask({
            taskId: body.taskId,
            ledgerId: body.ledgerId,
            newUrl: body.newUrl,
            newReferrer: body.newReferrer || ''
          });
          if (!applied) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Task not found' }));
          }
          if (this.pendingRefresh && (this.pendingRefresh.taskId === applied.taskId || this.pendingRefresh.ledgerId === body.ledgerId)) {
            this.pendingRefresh = null;
          }
          this.lastRefreshResult = { taskId: applied.taskId, newUrl: body.newUrl, resolvedAt: Date.now() };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, taskId: applied.taskId }));
        }

        // API Route: IDM-Style Browser Refresh Capture Workflow
        if (pathname === '/api/refresh-wait/start' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          let referrer = (body.referrer || '').trim();
          let oldUrl = (body.oldUrl || '').trim();
          let filename = (body.filename || '').trim();

          const existingTask = body.taskId ? this.activeTasks.get(body.taskId) : null;
          if (existingTask) {
            oldUrl = oldUrl || existingTask.url || '';
            filename = filename || existingTask.filename || '';
            referrer = referrer || (existingTask.headers && existingTask.headers.Referer) || existingTask.referrer || '';
          } else if (body.ledgerId) {
            const rec = this.ledger.getDownloadById(Number(body.ledgerId));
            if (rec) {
              oldUrl = oldUrl || rec.url || '';
              filename = filename || rec.filename || '';
              referrer = referrer || rec.referrer || '';
            }
          }

          this.lastRefreshResult = null;
          this.pendingRefresh = {
            taskId: body.taskId || null,
            ledgerId: body.ledgerId || null,
            filename,
            oldUrl,
            referrer,
            startedAt: Date.now()
          };

          const openUrl = (referrer && /^https?:\/\//i.test(referrer))
            ? referrer
            : (oldUrl && /^https?:\/\//i.test(oldUrl) ? oldUrl : '');

          if (body.openBrowser !== false && openUrl) {
            if (this.onAction) {
              this.onAction('OPEN_EXTERNAL_URL', openUrl);
            } else {
              spawn('cmd.exe', ['/c', 'start', '""', openUrl], { detached: true, stdio: 'ignore' });
            }
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, waiting: true, openedUrl: openUrl, pendingRefresh: this.pendingRefresh }));
        }

        if (pathname === '/api/refresh-wait/status' && req.method === 'GET') {
          const active = this._getActivePendingRefresh();
          const recentResolved = (this.lastRefreshResult && (Date.now() - this.lastRefreshResult.resolvedAt < 15000))
            ? this.lastRefreshResult
            : null;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            waiting: Boolean(active),
            pendingRefresh: active,
            resolved: !active && Boolean(recentResolved),
            lastResult: recentResolved
          }));
        }

        if (pathname === '/api/refresh-wait/cancel' && req.method === 'POST') {
          this.pendingRefresh = null;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/refresh-wait/match' && req.method === 'POST') {
          const pendingRef = this._getActivePendingRefresh();
          if (!pendingRef) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ matched: false }));
          }
          const body = await this.readJsonBody(req);
          if (!body.url || body.url === pendingRef.oldUrl) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ matched: false }));
          }
          if (!this._doesStreamMatchRefresh(body.url, body.tabUrl || '', body.rawFilename || '', pendingRef)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ matched: false }));
          }
          const applied = await this._applyRefreshToTask({
            taskId: pendingRef.taskId,
            ledgerId: pendingRef.ledgerId,
            newUrl: body.url,
            newReferrer: body.tabUrl || pendingRef.referrer || ''
          });
          if (!applied) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ matched: false }));
          }
          this.pendingRefresh = null;
          this.lastRefreshResult = { taskId: applied.taskId, newUrl: body.url, resolvedAt: Date.now() };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ matched: true, taskId: applied.taskId, newUrl: body.url }));
        }

        // API Route: Queue Controls (Start All / Pause All / Batch Add)
        if (pathname === '/api/queue/start-all' && req.method === 'POST') {
          for (const task of this.activeTasks.values()) {
            if ((task.isPaused || task.isError) && !task.isAborted && !task._completed) {
              task.isQueued = true;
              task.isError = false;
              task.errorMessage = '';
              if (task._lastSnapshot) {
                task._lastSnapshot.isError = false;
                task._lastSnapshot.errorMessage = '';
              }
              if (task.ledgerId) this.ledger.updateStatus(task.ledgerId, 'queued');
            }
          }
          this._pumpQueue();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/queue/pause-all' && req.method === 'POST') {
          for (const task of this.activeTasks.values()) {
            if (!task._completed && !task.isAborted) {
              task.isQueued = false;
              task.pause();
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/batch-download' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const urls = Array.isArray(body.urls) ? body.urls : [];
          const added = [];
          for (const rawUrl of urls) {
            const trimmed = String(rawUrl || '').trim();
            if (!trimmed) continue;
            const fname = this._extractFilename(trimmed, '', '');
            const started = this._launchDownloadTask({ url: trimmed, filename: fname, force: true });
            added.push({ url: trimmed, taskId: started.taskId, queued: Boolean(started.queued) });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, count: added.length, items: added }));
        }

        // API Route: Convert Existing .ts File to .mp4
        if (pathname === '/api/convert-ts' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          let targetPath = body.filePath || '';
          let recordId = body.id || null;

          if (!targetPath && recordId) {
            const dl = this.ledger.getDownloadById(recordId);
            if (dl && dl.file_path) targetPath = dl.file_path;
          }

          if (!targetPath || !fs.existsSync(targetPath)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Source .ts file not found on disk' }));
          }

          const deleteOriginal = body.deleteOriginal === true;
          const result = await MediaConverter.remuxTsToMp4(targetPath, null, { deleteOriginal });

          if (recordId) {
            this.ledger.updateConvertedFile(recordId, {
              filename: result.filename,
              filePath: result.outputPath,
              fileSize: result.fileSize
            });
          } else {
            this.ledger.recordDownload({
              url: `file://${targetPath}`,
              filename: result.filename,
              filePath: result.outputPath,
              fileSize: result.fileSize,
              status: 'completed',
              category: 'Video'
            });
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, ...result }));
        }

        if (pathname === '/api/convert-ts/browse' && req.method === 'POST') {
          const baseDir = FolderCategorizer.getDirForCategory('Video');
          const psScript = `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.InitialDirectory = '${baseDir.replace(/'/g, "''")}'; $d.Filter = 'MPEG-TS Video (*.ts)|*.ts|All Files (*.*)|*.*'; $d.Title = 'Select .ts Video to Convert to MP4'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }`;
          exec(`powershell -NoProfile -Command "${psScript}"`, async (err, stdout) => {
            const selected = (stdout || '').trim();
            if (!selected || !fs.existsSync(selected)) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ canceled: true }));
            }
            try {
              const result = await MediaConverter.remuxTsToMp4(selected, null, { deleteOriginal: false });
              this.ledger.recordDownload({
                url: `file://${selected}`,
                filename: result.filename,
                filePath: result.outputPath,
                fileSize: result.fileSize,
                status: 'completed',
                category: 'Video'
              });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ canceled: false, ok: true, ...result }));
            } catch (convErr) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: convErr.message }));
            }
          });
          return;
        }

        // API Route: Retry Failed Ledger Record
        if (pathname === '/api/retry' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          if (body.taskId && this.activeTasks.has(body.taskId)) {
            const t = this.activeTasks.get(body.taskId);
            if (!t.supervisor && t.destinationPath && !fs.existsSync(t.destinationPath)) {
              const clamped = FolderCategorizer.clampFilePath(t.destinationPath);
              if (clamped !== t.destinationPath) {
                t.destinationPath = FolderCategorizer.ensureUniquePath(clamped);
                t.filename = path.basename(t.destinationPath);
                if (this.ledger && t.ledgerId) {
                  try {
                    this.ledger.updateConvertedFile(t.ledgerId, {
                      filename: t.filename,
                      filePath: t.destinationPath,
                      fileSize: t.totalSize || 0
                    });
                  } catch {}
                }
              }
            }
            if (t._lastSnapshot) {
              t._lastSnapshot.isError = false;
              t._lastSnapshot.errorMessage = '';
            }
            await t.resume();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, taskId: body.taskId }));
          }
          const rec = body.ledgerId ? this.ledger.getDownloadById(Number(body.ledgerId)) : null;
          if (!rec) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Download record not found' }));
          }
          const isTorrentRec = rec.task_type === 'torrent' || rec.info_hash != null;
          const restored = isTorrentRec
            ? TorrentTask.restoreFromRecord(rec, { ledger: this.ledger })
            : (rec.task_type === 'stream'
                ? new StreamExtractorTask({
                    url: rec.url,
                    title: rec.filename.replace(/\.[^.]+$/, ''),
                    format: rec.format || 'best',
                    referrer: rec.referrer || '',
                    destinationPath: rec.file_path,
                    category: rec.category || 'Video',
                    ledger: this.ledger
                  })
                : DownloadTask.restoreFromRecord(rec, { ledger: this.ledger, preflight: this.preflight, limiter: this.limiter }));
          if (rec.task_type === 'stream') restored.ledgerId = rec.id;
          const taskId = this._registerTask(restored, `restored_${rec.id}`);
          restored.isError = false;
          restored.errorMessage = '';
          restored.isPaused = true;
          restored.resume().catch(() => {});
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, taskId }));
        }

        // API Route: Delete Single Failed/Ledger Item or Clear All Failed
        if (pathname === '/api/downloads/delete' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          if (body.id) {
            for (const [tid, t] of this.activeTasks.entries()) {
              if (t.ledgerId === Number(body.id)) {
                try { t.abort(); } catch {}
                this.activeTasks.delete(tid);
              }
            }
            this.ledger.deleteDownload(body.id);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/downloads/clear-failed' && req.method === 'POST') {
          for (const [tid, t] of Array.from(this.activeTasks.entries())) {
            const isErr = Boolean(t.isError || (t._lastSnapshot && t._lastSnapshot.isError));
            if (isErr) {
              try { t.abort(); } catch {}
              this.activeTasks.delete(tid);
            }
          }
          const removed = this.ledger.clearFailedDownloads();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, removed }));
        }

        // API Route: Cancel Task
        if (pathname === '/api/cancel' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const task = this.activeTasks.get(body.taskId);
          if (task) {
            task.abort();
            this.activeTasks.delete(body.taskId);
            this._pumpQueue();
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }

        // API Route: Torrent Download (Magnet URI, .torrent URL, or Base64 .torrent file)
        if (pathname === '/api/torrent' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const settings = this.ledger.getSettings();
          const inputUrl = body.magnetUri || body.url || body.torrentUrl || '';
          const parsedMagnet = inputUrl.startsWith('magnet:') ? this.preflight.parseMagnet(inputUrl) : null;
          const rawName = (parsedMagnet && parsedMagnet.displayName) || body.filename || this._extractFilename(inputUrl, '', 'Torrent Download');

          if (settings.askBeforeDownload !== false && body.skipPrompt !== true && this.onDownloadPrompt) {
            const promptObj = await this._createDownloadPrompt({
              url: inputUrl,
              filename: rawName,
              title: rawName.replace(/\.torrent$/i, ''),
              referrer: body.referrer || '',
              isStreaming: false,
              isTorrent: true,
              torrentBase64: body.torrentBase64 || null
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, prompted: true, promptId: promptObj.id }));
          }

          const started = this._launchDownloadTask({
            url: inputUrl,
            filename: rawName,
            title: rawName.replace(/\.torrent$/i, ''),
            referrer: body.referrer || '',
            destinationPath: body.destinationDir ? path.join(body.destinationDir, rawName.replace(/\.torrent$/i, '')) : '',
            isTorrent: true,
            torrentBase64: body.torrentBase64 || null,
            force: body.force === true
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, taskId: started.taskId, destinationPath: started.destinationPath }));
        }

        // API Route: Probe target
        if (pathname === '/api/probe' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const probe = await this.preflight.probe(body.target, body.options || {});
          
          if (!probe.isTorrent && probe.filename) {
            probe.suggestedPath = FolderCategorizer.getDestinationPath(probe.filename, false);
            probe.category = FolderCategorizer.getCategoryForFile(probe.filename, false);
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(probe));
        }

        if (pathname === '/api/disk-space' && req.method === 'GET') {
          const target = parsedUrl.searchParams.get('path') || FolderCategorizer.getBaseMdmDir();
          const disk = this._getDiskSpace(target);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(disk));
        }

        // API Route: Download Ledger History
        if (pathname === '/api/downloads' && req.method === 'GET') {
          const limitParam = parseInt(parsedUrl.searchParams.get('limit') || '', 10);
          const downloads = this.ledger.listDownloads(limitParam > 0 ? limitParam : null);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(downloads));
        }

        // API Route: System Action (Open File / Reveal Folder)
        if (pathname === '/api/action' && req.method === 'POST') {
          const body = await this.readJsonBody(req);
          const { action, targetPath, id } = body;
          const mdmBase = FolderCategorizer.getBaseMdmDir();

          let resolvedPath = targetPath;
          if (!resolvedPath && id) {
            const dl = this.ledger.getDownloadById(id);
            if (dl && dl.file_path) resolvedPath = dl.file_path;
          }

          if (resolvedPath && !fs.existsSync(resolvedPath)) {
            const basename = path.basename(resolvedPath);
            const pureName = basename.replace(/\s*\(\d+\)\.[^.]+$/, '').replace(/\.[^.]+$/, '');
            const possibleFolders = ['Video', 'Music', 'Programs', 'Compressed', 'Documents', 'General'];
            for (const sub of possibleFolders) {
              const candidate = path.join(mdmBase, sub, basename);
              if (fs.existsSync(candidate)) {
                resolvedPath = candidate;
                break;
              }
              try {
                const subDir = path.join(mdmBase, sub);
                if (fs.existsSync(subDir)) {
                  const dirFiles = fs.readdirSync(subDir);
                  const match = dirFiles.find(f => f.startsWith(pureName) || pureName.startsWith(f.replace(/\.[^.]+$/, '')));
                  if (match) {
                    resolvedPath = path.join(subDir, match);
                    break;
                  }
                }
              } catch {}
            }
          }

          if (this.onAction) {
            this.onAction(action, resolvedPath);
          } else {
            const finalPath = resolvedPath ? path.normalize(resolvedPath) : '';
            if (action === 'OPEN_FILE') {
              if (finalPath && fs.existsSync(finalPath)) {
                spawn('cmd.exe', ['/c', 'start', '""', finalPath], { detached: true, stdio: 'ignore' });
              } else {
                const parent = (finalPath && fs.existsSync(path.dirname(finalPath))) ? path.dirname(finalPath) : mdmBase;
                spawn('explorer.exe', [parent], { detached: true, stdio: 'ignore' });
              }
            } else if (action === 'REVEAL_FOLDER') {
              if (finalPath && fs.existsSync(finalPath)) {
                spawn('explorer.exe', [`/select,${finalPath}`], { detached: true, stdio: 'ignore' });
              } else {
                const parent = (finalPath && fs.existsSync(path.dirname(finalPath))) ? path.dirname(finalPath) : mdmBase;
                spawn('explorer.exe', [parent], { detached: true, stdio: 'ignore' });
              }
            } else if (action === 'OPEN_MDM_ROOT') {
              spawn('explorer.exe', [mdmBase], { detached: true, stdio: 'ignore' });
            }
          }

          if (action === 'RESTORE_WINDOW' && this.onDownloadIntercepted) {
            this.onDownloadIntercepted();
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/app-update' && req.method === 'GET') {
          const state = this.getAppUpdateState
            ? this.getAppUpdateState()
            : { version: '1.0.0', status: 'dev', isPackaged: false, progressPercent: 0, latestVersion: null, error: null };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(state));
        }

        if (pathname === '/api/app-update/check' && req.method === 'POST') {
          const state = this.onAppUpdateAction
            ? await this.onAppUpdateAction('check')
            : { version: '1.0.0', status: 'dev', isPackaged: false };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(state || {}));
        }

        if (pathname === '/api/app-update/install' && req.method === 'POST') {
          const state = this.onAppUpdateAction
            ? await this.onAppUpdateAction('install')
            : { ok: false };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(state || { ok: true }));
        }

        // Static files for Desktop Dashboard UI
        let filePath = path.join(this.uiDistPath, pathname === '/' ? 'index.html' : pathname);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          const mimeTypes = {
            '.html': 'text/html',
            '.css': 'text/css',
            '.js': 'application/javascript',
            '.json': 'application/json',
            '.svg': 'image/svg+xml',
            '.png': 'image/png'
          };
          res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
          return fs.createReadStream(filePath).pipe(res);
        }

        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
      } catch (err) {
        console.error('[MDM Route Error]', err.stack || err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });

    return new Promise((resolve, reject) => {
      server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          console.log(`[MDM] Port ${this.port} is already active (shared daemon). Reusing existing instance.`);
          resolve(server);
        } else {
          console.error('[MDM] Server error:', err);
          reject(err);
        }
      });

      server.listen(this.port, '127.0.0.1', () => {
        console.log(`[MDM] Core Engine & Dashboard running on http://127.0.0.1:${this.port}`);
        resolve(server);
      });
    });
  }

  readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', chunk => { data += chunk; });
      req.on('end', () => {
        try {
          if (!data) return resolve({});
          try {
            resolve(JSON.parse(data));
          } catch {
            const sanitized = data.replace(/\\"/g, '"');
            resolve(JSON.parse(sanitized));
          }
        } catch {
          resolve({});
        }
      });
      req.on('error', reject);
    });
  }
}
