import EventEmitter from 'node:events';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { SparseFileWriter } from './sparse-writer.js';
import { DynamicSupervisor } from './dynamic-supervisor.js';
import { FileTracker } from '../ledger/file-tracker.js';
import { MediaConverter } from './media-converter.js';
import { FolderCategorizer } from './folder-categorizer.js';

const DNS_CACHE_TTL_MS = 60000;
const dnsCache = new Map();

function cachedLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  const opts = options || {};
  const key = `${hostname}:${opts.family || 0}:${opts.all ? 1 : 0}:${opts.hints || 0}`;
  const hit = dnsCache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    if (opts.all) {
      return process.nextTick(callback, null, hit.addresses.slice());
    }
    return process.nextTick(callback, null, hit.address, hit.family);
  }

  dns.lookup(hostname, opts, (err, address, family) => {
    if (!err) {
      dnsCache.set(key, opts.all
        ? { addresses: Array.isArray(address) ? address.slice() : [], expiresAt: Date.now() + DNS_CACHE_TTL_MS }
        : { address, family, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
    }
    if (opts.all) {
      callback(err, address);
    } else {
      callback(err, address, family);
    }
  });
}

const sharedHttpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 64, maxCachedSessions: 128, lookup: cachedLookup });
const sharedHttpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 64, maxCachedSessions: 128, lookup: cachedLookup });
const WRITE_COALESCE_BYTES = 262144; // 256 KB per disk write flush (reduces NTFS/libuv syscall overhead ~16x)

export class DownloadTask extends EventEmitter {
  /**
   * @param {Object} config
   * @param {string} config.url
   * @param {string} config.destinationPath
   * @param {import('../ledger/database.js').DownloadLedger} config.ledger
   * @param {import('../ledger/preflight.js').PreflightInspector} config.preflight
   * @param {number} [config.maxConnections=8]
   * @param {Object} [config.headers]
   */
  constructor({ url, destinationPath, ledger, preflight, maxConnections = 8, headers = {}, limiter = null, category = 'General', description = null, preflightResult = null }) {
    super();
    this.url = url;
    this.destinationPath = destinationPath;
    this.ledger = ledger;
    this.preflight = preflight;
    this.maxConnections = maxConnections;
    this.headers = headers;
    this.limiter = limiter;
    this.category = category;
    this.description = description;
    this.preflightResult = preflightResult;

    this.sparseWriter = null;
    this.supervisor = null;
    this.ledgerId = null;
    this.hasher = crypto.createHash('sha256');
    this.totalSize = 0;
    this.isAborted = false;
    this.isPaused = false;
    this.isQueued = false;
    this.isError = false;
    this.errorMessage = '';
    this._completed = false;
    this._wasRestored = false;
    this._lastCheckpointAt = 0;
    this._workersActive = 0;
    this._workerSeq = 0;
    this._resolvedRedirectUrl = false;
    this._runGen = 0;
    this._resolve = null;
    this._reject = null;
    this.activeControllers = new Set();
    this._activeStreams = new Set();
  }

  _haltAllNetworkIO() {
    this._runGen++;
    for (const ctrl of this.activeControllers) {
      try { ctrl.abort(); } catch {}
    }
    this.activeControllers.clear();
    for (const streamRef of this._activeStreams) {
      try { if (streamRef.res) streamRef.res.destroy(new Error('Aborted')); } catch {}
      try { if (streamRef.req) streamRef.req.destroy(new Error('Aborted')); } catch {}
    }
    this._activeStreams.clear();
  }

  /**
   * Restores an interrupted, paused, queued, or failed DownloadTask directly from SQLite ledger row
   */
  static restoreFromRecord(record, { ledger, preflight, limiter = null }) {
    const headers = record.referrer ? { Referer: record.referrer } : {};
    let resolvedDest = record.file_path;
    let resolvedName = record.filename;
    if (resolvedDest && !fs.existsSync(resolvedDest)) {
      const clamped = FolderCategorizer.clampFilePath(resolvedDest);
      if (clamped !== resolvedDest) {
        resolvedDest = FolderCategorizer.ensureUniquePath(clamped);
        resolvedName = path.basename(resolvedDest);
        if (ledger && record.id) {
          try {
            ledger.updateConvertedFile(record.id, {
              filename: resolvedName,
              filePath: resolvedDest,
              fileSize: record.file_size || 0
            });
          } catch {}
        }
      }
    }

    const task = new DownloadTask({
      url: record.url,
      destinationPath: resolvedDest,
      ledger,
      preflight,
      maxConnections: record.max_connections || 8,
      headers,
      limiter,
      category: record.category || 'General',
      description: record.description || null
    });

    task.ledgerId = record.id;
    task.filename = resolvedName;
    task.totalSize = record.file_size || 0;
    task.isQueued = record.status === 'queued';
    task.isPaused = true;
    task.isError = record.status === 'failed';
    task.errorMessage = record.error_message || (task.isError ? 'Interrupted before completion' : '');
    task._wasRestored = true;

    let savedSegments = null;
    if (record.segments_json) {
      try {
        const parsed = JSON.parse(record.segments_json);
        if (Array.isArray(parsed) && parsed.length > 0) savedSegments = parsed;
      } catch {}
    }

    if (savedSegments && task.totalSize > 0 && fs.existsSync(task.destinationPath)) {
      task.sparseWriter = new SparseFileWriter(task.destinationPath, task.totalSize);
      task.supervisor = new DynamicSupervisor({
        totalSize: task.totalSize,
        maxConnections: task.maxConnections,
        initialSegments: savedSegments
      });
      task._wireSupervisor(task.totalSize);
      const snap = task.supervisor.getSnapshot();
      snap.isError = task.isError;
      snap.errorMessage = task.errorMessage;
      task._lastSnapshot = snap;
    } else {
      const dlBytes = record.downloaded_bytes || 0;
      const pct = task.totalSize > 0 ? Math.min(100, (dlBytes / task.totalSize) * 100) : 0;
      task._lastSnapshot = {
        totalSize: task.totalSize,
        totalDownloaded: dlBytes,
        progressPercent: pct,
        totalSpeed: 0,
        etaSeconds: null,
        activeConnections: 0,
        isCompleted: false,
        isError: task.isError,
        errorMessage: task.errorMessage,
        segments: savedSegments || []
      };
    }

    return task;
  }

  _wireSupervisor(totalSize) {
    if (!this.supervisor) return;
    this.supervisor.on('segmentsUpdated', snapshot => {
      this._saveCheckpoint(false, snapshot);
      this.emit('progress', snapshot);
    });
    this.supervisor.on('dynamicSplit', data => {
      this._saveCheckpoint(true);
      this.emit('dynamicSplit', data);
    });
    this.supervisor.on('completed', async () => {
      await this._finalizeAndComplete(this.totalSize || totalSize);
    });
  }

  _saveCheckpoint(force = false, snapshot = null) {
    if (!this.ledger || !this.ledgerId || !this.supervisor || this._completed) return;
    const now = Date.now();
    if (!force && now - this._lastCheckpointAt < 1500) return;
    this._lastCheckpointAt = now;
    const snap = snapshot || this.supervisor.getSnapshot();
    this.ledger.saveCheckpoint(this.ledgerId, {
      segmentsJson: this.supervisor.serializeSegments(),
      downloadedBytes: snap.totalDownloaded,
      fileSize: this.totalSize > 1 ? this.totalSize : null
    });
  }

  /**
   * Starts the accelerated download lifecycle
   */
  start(forceDownload = false) {
    return new Promise(async (resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
      this.isQueued = false;
      this.isPaused = false;
      const myGen = ++this._runGen;

      try {
        // Step 1: IDM-style zero-probe fast start when duplicate check isn't blocking:
        // start C0 directly on a normal GET and spawn C1..CN from C0's response headers.
        const canReuseProbe = this.preflightResult && !this.preflightResult.error &&
          (this.preflightResult.fileSize > 0 || this.preflightResult.finalUrl);
        let probeResult = null;
        if (canReuseProbe) {
          probeResult = this.preflightResult;
        } else if (!forceDownload) {
          this.emit('status', { state: 'PROBING' });
          probeResult = await this.preflight.probe(this.url, { headers: this.headers });
        }

        if (myGen !== this._runGen || this.isPaused || this.isAborted) {
          return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
        }

        if (probeResult && probeResult.finalUrl) {
          this.url = probeResult.finalUrl;
        }

        if (probeResult && probeResult.isDuplicate && !forceDownload) {
          this.emit('duplicateDetected', {
            probeResult,
            actions: probeResult.message.actions,
            message: probeResult.message
          });
          return resolve({ status: 'DUPLICATE_HALTED', probeResult });
        }

        const totalSize = (probeResult && probeResult.fileSize) || 0;
        this.totalSize = totalSize;
        const supportsRanges = probeResult ? (probeResult.supportsRanges !== false) : true;
        let urlName = 'download.bin';
        try {
          const base = decodeURIComponent(new URL(this.url).pathname.split('/').pop() || '');
          if (base) urlName = base;
        } catch {}
        const filename = this.filename || (probeResult && probeResult.filename) || (this.destinationPath ? path.basename(this.destinationPath) : '') || urlName;

        // Step 2: Record or update in Ledger
        if (this.ledgerId) {
          this.ledger.saveCheckpoint(this.ledgerId, {
            fileSize: totalSize,
            status: 'in_progress',
            errorMessage: null
          });
        } else {
          this.ledgerId = this.ledger.recordDownload({
            url: this.url,
            filename,
            filePath: this.destinationPath,
            fileSize: totalSize,
            etag: probeResult?.etag || null,
            lastModified: probeResult?.lastModified || null,
            status: 'in_progress',
            description: this.description,
            referrer: this.headers?.Referer || null,
            taskType: 'http',
            category: this.category,
            maxConnections: this.maxConnections
          });
        }

        // Step 3: Initialize Sparse File Writer
        this.sparseWriter = new SparseFileWriter(this.destinationPath, totalSize);
        await this.sparseWriter.initialize();
        if (myGen !== this._runGen || this.isPaused || this.isAborted) {
          if (this.sparseWriter) await this.sparseWriter.abort().catch(() => {});
          if (this.ledgerId && this.ledger) {
            this.ledger.updateStatus(this.ledgerId, this.isAborted ? 'cancelled' : 'paused');
          }
          return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
        }

        // Step 4: Initialize Dynamic Supervisor
        const effectiveConnections = supportsRanges ? this.maxConnections : 1;
        this.supervisor = new DynamicSupervisor({
          totalSize,
          maxConnections: effectiveConnections
        });

        this._wireSupervisor(totalSize);
        this._saveCheckpoint(true);

        this.emit('status', { state: 'DOWNLOADING', totalSize, connections: effectiveConnections });

        // Step 5: Spawn Worker Pool
        this._spawnWorkers(myGen);
      } catch (err) {
        if (myGen !== this._runGen || this.isPaused || this.isAborted) {
          return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
        }
        this.emit('error', err);
        reject(err);
      }
    });
  }

  _spawnWorkers(gen = this._runGen) {
    if (gen !== this._runGen || this.isAborted || this.isPaused || !this.supervisor || this.supervisor.isCompleted) return;
    if (this._workersActive === 0) {
      this._workerSeq = 0;
    }
    const targetConnections = (!this.totalSize || this.totalSize <= 1)
      ? 1
      : (this.supervisor.maxConnections || this.maxConnections);
    const toSpawn = Math.max(0, targetConnections - this._workersActive);
    for (let i = 0; i < toSpawn; i++) {
      const workerId = this._workerSeq++;
      this._workersActive++;
      this.runWorker(workerId, gen)
        .catch(() => {})
        .finally(() => {
          this._workersActive = Math.max(0, this._workersActive - 1);
        });
    }
  }

  async _finalizeAndComplete(totalSize) {
    if (this._completed) return;
    this._completed = true;

    try {
      if (this.sparseWriter) {
        await this.sparseWriter.finalize();
      }

      let actualSize = totalSize;
      try {
        if (fs.existsSync(this.destinationPath)) {
          const statSize = fs.statSync(this.destinationPath).size;
          if (statSize > 0) actualSize = statSize;
        }
      } catch {}

      let remuxedTs = false;
      const settings = this.ledger ? this.ledger.getSettings() : { autoRemuxTs: true };
      if (this.destinationPath && this.destinationPath.toLowerCase().endsWith('.ts') && settings.autoRemuxTs !== false) {
        try {
          const res = await MediaConverter.remuxTsToMp4(this.destinationPath, null, { deleteOriginal: true });
          this.destinationPath = res.outputPath;
          this.filename = res.filename;
          actualSize = res.fileSize;
          remuxedTs = true;
        } catch (convErr) {
          console.warn('[MDM] Auto-remux TS->MP4 skipped:', convErr.message);
        }
      }

      let contentHash;
      if (this._wasRestored || remuxedTs) {
        contentHash = await this._computeFileHash(this.destinationPath);
      } else {
        contentHash = this.hasher.digest('hex');
      }
      const osIdent = FileTracker.getFileIdentifier(this.destinationPath);

      this.ledger.markCompleted(this.ledgerId, {
        contentHash,
        osFileId: osIdent.ino,
        finalPath: this.destinationPath,
        fileSize: actualSize,
        filename: this.filename
      });

      this.emit('completed', {
        destinationPath: this.destinationPath,
        totalSize: actualSize,
        contentHash,
        ledgerId: this.ledgerId
      });

      if (this._resolve) {
        this._resolve({ status: 'COMPLETED', destinationPath: this.destinationPath, contentHash });
      }
    } catch (err) {
      if (this._reject) this._reject(err);
    }
  }

  _computeFileHash(filePath) {
    return new Promise((resolve) => {
      try {
        const hash = crypto.createHash('sha256');
        const s = fs.createReadStream(filePath);
        s.on('data', d => hash.update(d));
        s.on('end', () => resolve(hash.digest('hex')));
        s.on('error', () => resolve(null));
      } catch {
        resolve(null);
      }
    });
  }

  /**
   * Pause the active download (preserving partial progress and segments on disk & SQLite)
   */
  pause(options = {}) {
    if (this._completed) return;
    if (this.isPaused && !this.isQueued && !options.isError) return;
    this.isPaused = true;
    this.isQueued = false;
    if (options.isError) {
      this.isError = true;
      this.errorMessage = options.errorMessage || 'Download interrupted';
    }
    this._haltAllNetworkIO();
    if (this.supervisor) {
      this.supervisor.resetActiveFlags();
    }
    if (this._lastSnapshot) {
      this._lastSnapshot.totalSpeed = 0;
      this._lastSnapshot.activeConnections = 0;
    }
    this._saveCheckpoint(true);
    if (this.sparseWriter) {
      this.sparseWriter.abort().catch(() => {});
    }
    if (this.ledgerId) {
      this.ledger.saveCheckpoint(this.ledgerId, {
        status: options.isError ? 'failed' : 'paused',
        errorMessage: options.isError ? this.errorMessage : null
      });
    }
    this.emit('status', { state: options.isError ? 'ERROR' : 'PAUSED', error: this.errorMessage });
  }

  /**
   * Queues download without starting network transfers (Download Later or Concurrency Queue)
   */
  queuePaused({ status = 'paused' } = {}) {
    if (this._completed) return;
    this.isPaused = true;
    this.isQueued = status === 'queued';
    const filename = this.filename || 'download.bin';
    if (!this.ledgerId && this.ledger) {
      this.ledgerId = this.ledger.recordDownload({
        url: this.url,
        filename,
        filePath: this.destinationPath,
        fileSize: this.totalSize || 0,
        status,
        description: this.description,
        referrer: this.headers?.Referer || null,
        taskType: 'http',
        category: this.category,
        maxConnections: this.maxConnections
      });
    } else if (this.ledgerId && this.ledger) {
      this.ledger.updateStatus(this.ledgerId, status);
    }
    this.emit('status', { state: status === 'queued' ? 'QUEUED' : 'PAUSED' });
  }

  /**
   * Updates the download URL (e.g. when a signed CDN link expired) and resumes from saved segments
   */
  async refreshUrl(newUrl, autoResume = true, newReferrer = null) {
    if (!newUrl || this._completed) return;
    this.url = newUrl.trim();
    this.preflightResult = null;
    if (newReferrer) {
      this.headers = { ...(this.headers || {}), Referer: newReferrer };
    }
    this.isError = false;
    this.errorMessage = '';
    if (this.ledgerId && this.ledger) {
      this.ledger.updateUrl(this.ledgerId, this.url, newReferrer);
    }
    if (autoResume) {
      this.isPaused = true;
      await this.resume();
    }
  }

  /**
   * Resume the download from last recorded segment offsets (or start if queued later)
   */
  async resume() {
    if ((!this.isPaused && !this.isError && !this.isQueued) || this._completed || this.isAborted) return;
    this.isPaused = false;
    this.isQueued = false;
    this.isError = false;
    this.errorMessage = '';
    const myGen = ++this._runGen;
    if (!this.supervisor) {
      return this.start(true).catch((err) => {
        this.pause({ isError: true, errorMessage: err.message });
        this.emit('error', err);
      });
    }
    if (this.sparseWriter && !this.sparseWriter.isOpen) {
      await this.sparseWriter.reopenExisting();
    }
    if (myGen !== this._runGen || this.isPaused || this.isAborted) return;
    if (this.supervisor) {
      this.supervisor.resetActiveFlags();
    }
    if (this.ledgerId) {
      this.ledger.saveCheckpoint(this.ledgerId, { status: 'in_progress', errorMessage: null });
    }
    this.emit('status', { state: 'DOWNLOADING' });
    this._spawnWorkers(myGen);
  }

  /**
   * Worker loop with exponential backoff and adaptive step-back
   */
  async runWorker(workerId, gen = this._runGen) {
    let emptyRetries = 0;
    let consecutiveErrors = 0;

    while (gen === this._runGen && !this.isAborted && !this.isPaused && !this.supervisor.isCompleted) {
      const segment = this.supervisor.requestWorkOrSplit();
      if (!segment) {
        emptyRetries++;
        if (emptyRetries > 8 || this.supervisor.isCompleted) {
          break;
        }
        await new Promise(r => setTimeout(r, 200));
        continue;
      }

      if (gen !== this._runGen || this.isAborted || this.isPaused) {
        segment.isActive = false;
        segment.speed = 0;
        break;
      }

      emptyRetries = 0;

      let useFreshSocket = false;
      try {
        await this.downloadSegment(workerId, segment, gen, useFreshSocket);
        consecutiveErrors = 0;
      } catch (err) {
        segment.isActive = false;
        segment.speed = 0;
        if (gen !== this._runGen || this.isAborted || this.isPaused) break;

        consecutiveErrors++;
        const isTransientReset = consecutiveErrors === 1 && /hang up|ECONNRESET|EPIPE|ERR_STREAM_PREMATURE_CLOSE/i.test(err.message || '');
        if (isTransientReset) {
          try {
            await this.downloadSegment(workerId, segment, gen, true);
            consecutiveErrors = 0;
            continue;
          } catch (retryErr) {
            err = retryErr;
            if (gen !== this._runGen || this.isAborted || this.isPaused) break;
          }
        }

        const isImmediateAbort = /Link expired or file changed|HTTP 416\b/i.test(err.message || '');
        const isPermanentHttp = isImmediateAbort || /HTTP (401|403|404|410)\b/.test(err.message || '');
        const maxRetries = isImmediateAbort ? 1 : (isPermanentHttp ? 2 : 12);

        if (consecutiveErrors >= maxRetries) {
          if (this._workersActive > 1 && !isPermanentHttp) {
            console.warn(`[MDM] Worker ${workerId} stepping back (${err.message}); ${this._workersActive - 1} workers still running`);
            break;
          }
          const stallMsg = isImmediateAbort ? err.message : `Download stalled: ${err.message}`;
          const stallErr = new Error(stallMsg);
          this.pause({ isError: true, errorMessage: stallErr.message });
          this.emit('error', stallErr);
          break;
        }

        const backoffMs = Math.min(10000, 400 * Math.pow(1.6, consecutiveErrors - 1));
        await new Promise(r => setTimeout(r, backoffMs));
      }
    }
  }

  /**
   * Opens a raw HTTP/HTTPS response stream using pooled keep-alive + cached TLS sessions
   */
  _openRawStream(targetUrl, headers, controller, redirectsLeft = 5, forceFreshSocket = false) {
    return new Promise((resolve, reject) => {
      if (controller.signal.aborted) {
        return reject(new Error('Aborted'));
      }

      let parsed;
      try {
        parsed = new URL(targetUrl);
      } catch (e) {
        return reject(e);
      }

      const transport = parsed.protocol === 'https:' ? https : http;
      const agent = forceFreshSocket ? false : (parsed.protocol === 'https:' ? sharedHttpsAgent : sharedHttpAgent);
      let activeRes = null;
      const req = transport.get(parsed, {
        agent,
        lookup: cachedLookup,
        autoSelectFamilyAttemptTimeout: 100,
        highWaterMark: 262144,
        headers: { ...headers, Connection: forceFreshSocket ? 'close' : 'keep-alive' }
      }, (res) => {
        activeRes = res;
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).href;
          return this._openRawStream(nextUrl, headers, controller, redirectsLeft - 1, forceFreshSocket).then(resolve, reject);
        }
        resolve({ req, res, finalUrl: parsed.href });
      });

      const connectTimer = setTimeout(() => {
        req.destroy(new Error('Connection timed out (25s)'));
      }, 25000);

      req.once('response', () => clearTimeout(connectTimer));
      req.once('error', (err) => {
        clearTimeout(connectTimer);
        reject(err);
      });

      const onAbort = () => {
        clearTimeout(connectTimer);
        try { if (activeRes) activeRes.destroy(new Error('Aborted')); } catch {}
        try { req.destroy(new Error('Aborted')); } catch {}
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Executes Range request on a dedicated socket with per-chunk 35s idle watchdog
   */
  async downloadSegment(workerId, segment, gen = this._runGen, forceFreshSocket = false) {
    if (gen !== this._runGen || this.isPaused || this.isAborted) {
      segment.isActive = false;
      segment.speed = 0;
      return;
    }

    if (segment.endOffset > 0 && segment.currentOffset > segment.endOffset) {
      this.supervisor.completeSegment(segment.id);
      return;
    }

    const rangeHeader = segment.endOffset > 0
      ? `bytes=${segment.currentOffset}-${segment.endOffset}`
      : undefined;

    const reqHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      ...this.headers,
      ...(rangeHeader ? { 'Range': rangeHeader } : {})
    };

    const controller = new AbortController();
    this.activeControllers.add(controller);

    let streamRef = null;
    const bufferedChunks = [];
    let bufferedBytes = 0;

    const flushWriteBuffer = async () => {
      if (bufferedBytes <= 0 || !this.sparseWriter?.isOpen) return;
      const outBuf = bufferedChunks.length === 1 ? bufferedChunks[0] : Buffer.concat(bufferedChunks, bufferedBytes);
      bufferedChunks.length = 0;
      bufferedBytes = 0;

      const writePos = segment.currentOffset;
      await this.sparseWriter.writeChunk(outBuf, writePos);
      this.supervisor.recordProgress(segment.id, outBuf.length);
      if (segment.startOffset === 0) {
        this.hasher.update(outBuf);
      }
    };

    try {
      const { req, res, finalUrl } = await this._openRawStream(this.url, reqHeaders, controller, 5, forceFreshSocket);
      streamRef = { req, res, controller };
      this._activeStreams.add(streamRef);

      if (gen !== this._runGen || this.isAborted || this.isPaused) {
        try { res.destroy(); } catch {}
        try { req.destroy(); } catch {}
        return;
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        if (res.statusCode === 416) {
          throw new Error('HTTP 416 (link expired or range rejected) — use Refresh Address to resume');
        }
        if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 410) {
          throw new Error(`HTTP ${res.statusCode} (access denied or expired link) — use Refresh Address or reload source page`);
        }
        throw new Error(`HTTP ${res.statusCode} downloading range ${rangeHeader}`);
      }

      // Guard against CDNs serving a small expired-link placeholder video instead of the original file
      if (this.totalSize > 1) {
        const cr = res.headers['content-range'];
        let remoteTotal = 0;
        if (cr) {
          const match = String(cr).match(/\/(\d+)/);
          if (match) remoteTotal = parseInt(match[1], 10);
        } else if (res.statusCode === 200 && res.headers['content-length']) {
          remoteTotal = parseInt(String(res.headers['content-length']), 10);
        }
        if (remoteTotal > 0 && remoteTotal !== this.totalSize) {
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
          throw new Error(`Link expired or file changed on server (expected ${this.totalSize} B, got ${remoteTotal} B) — use Refresh Address`);
        }
      }

      if (workerId === 0 && finalUrl && finalUrl !== this.url && !this._resolvedRedirectUrl) {
        this._resolvedRedirectUrl = true;
        this.url = finalUrl;
      }

      // If server does not support ranges and returned 200 OK for a non-zero worker, exit gracefully
      if (res.statusCode === 200 && workerId > 0) {
        try { res.destroy(); } catch {}
        try { req.destroy(); } catch {}
        return;
      }

      // Dynamic size discovery from C0 response headers (200 OK + Accept-Ranges or 206)
      if ((!this.totalSize || this.totalSize <= 1) && this.supervisor && this.supervisor.segments.length === 1) {
        const cr = res.headers['content-range'];
        const cl = res.headers['content-length'];
        const acceptRanges = String(res.headers['accept-ranges'] || '').toLowerCase();
        const canSplit = res.statusCode === 206 || acceptRanges === 'bytes' || Boolean(cr);

        let discoveredSize = 0;
        if (cr) {
          const match = String(cr).match(/\/(\d+)/);
          if (match) discoveredSize = parseInt(match[1], 10);
        } else if (cl) {
          const parsedCl = parseInt(String(cl), 10);
          if (res.statusCode !== 206 || parsedCl > 1) discoveredSize = parsedCl;
        }
        if (discoveredSize > 1) {
          this.totalSize = discoveredSize;
          if (this.ledger && this.ledgerId) {
            this.ledger.updateSize(this.ledgerId, discoveredSize);
          }
          this.supervisor.totalSize = discoveredSize;
          this.supervisor.maxConnections = canSplit ? this.maxConnections : 1;
          if (this.supervisor.segments[0]) {
            this.supervisor.segments[0].endOffset = discoveredSize - 1;
          }
          if (this.sparseWriter) {
            await this.sparseWriter.ensureSize(discoveredSize);
            if (gen !== this._runGen || this.isAborted || this.isPaused) {
              try { res.destroy(); } catch {}
              try { req.destroy(); } catch {}
              return;
            }
          }
          this.supervisor.emit('segmentsUpdated', this.supervisor.getSnapshot());
          this.emit('status', { state: 'DOWNLOADING', totalSize: discoveredSize, connections: this.supervisor.maxConnections });
          if (canSplit && gen === this._runGen && !this.isPaused && !this.isAborted) {
            this._spawnWorkers(gen);
          }
        }
      }

      // Enforce 35s socket idle timeout per incoming chunk
      req.setTimeout(35000, () => {
        req.destroy(new Error('Stream read timed out (35s idle)'));
      });

      for await (const value of res) {
        if (gen !== this._runGen || this.isAborted || this.isPaused || this.supervisor.isCompleted || !this.sparseWriter?.isOpen) {
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
          break;
        }

        if (!value || value.length === 0) continue;

        let chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (segment.endOffset > 0) {
          const plannedPos = segment.currentOffset + bufferedBytes;
          const maxWritable = (segment.endOffset + 1) - plannedPos;
          if (maxWritable <= 0) {
            await flushWriteBuffer();
            try { res.destroy(); } catch {}
            try { req.destroy(); } catch {}
            if (gen === this._runGen && !this.isPaused && !this.isAborted) {
              this.supervisor.completeSegment(segment.id);
            }
            return;
          }
          if (chunk.length > maxWritable) {
            chunk = chunk.subarray(0, maxWritable);
          }
        }

        if (this.limiter && this.limiter.bytesPerSec > 0) {
          await this.limiter.acquire(chunk.length, controller.signal);
          if (gen !== this._runGen || this.isAborted || this.isPaused || !this.sparseWriter?.isOpen) {
            try { res.destroy(); } catch {}
            try { req.destroy(); } catch {}
            break;
          }
        }

        bufferedChunks.push(chunk);
        bufferedBytes += chunk.length;

        const reachedEnd = segment.endOffset > 0 && (segment.currentOffset + bufferedBytes) > segment.endOffset;
        if (bufferedBytes >= WRITE_COALESCE_BYTES || reachedEnd) {
          await flushWriteBuffer();
          if (gen !== this._runGen || this.isAborted || this.isPaused) {
            try { res.destroy(); } catch {}
            try { req.destroy(); } catch {}
            break;
          }
        }

        if (segment.endOffset > 0 && segment.currentOffset > segment.endOffset) {
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
          this.supervisor.completeSegment(segment.id);
          return;
        }
      }

      if (bufferedBytes > 0 && gen === this._runGen && !this.isAborted && this.sparseWriter?.isOpen) {
        await flushWriteBuffer();
      }

      if (gen === this._runGen && !this.isAborted && !this.isPaused) {
        if ((!this.totalSize || this.totalSize <= 1) && segment.endOffset === 0 && segment.currentOffset > 0) {
          this.totalSize = segment.currentOffset;
          this.supervisor.totalSize = segment.currentOffset;
          segment.endOffset = segment.currentOffset - 1;
          if (this.ledger && this.ledgerId) {
            this.ledger.updateSize(this.ledgerId, this.totalSize);
          }
        }
        if (segment.endOffset > 0 && segment.currentOffset + 2048 < segment.endOffset) {
          throw new Error('Premature stream end before segment completion');
        }
        this.supervisor.completeSegment(segment.id);
      }
    } finally {
      try {
        if (bufferedBytes > 0 && !this.isAborted && this.sparseWriter?.isOpen) {
          await flushWriteBuffer();
        }
      } catch {}
      this.activeControllers.delete(controller);
      if (streamRef) {
        this._activeStreams.delete(streamRef);
      }
    }
  }

  abort() {
    this.isAborted = true;
    this.isQueued = false;
    this._haltAllNetworkIO();
    if (this.sparseWriter) {
      this.sparseWriter.abort().catch(() => {});
    }
    if (this.ledgerId && this.ledger && !this._completed) {
      this.ledger.updateStatus(this.ledgerId, 'cancelled');
    }
    this.emit('status', { state: 'ABORTED' });
  }
}
