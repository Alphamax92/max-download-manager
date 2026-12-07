import EventEmitter from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import WebTorrent from 'webtorrent';
import parseTorrent, { toMagnetURI } from 'parse-torrent';
import { MagnetParser } from './magnet.js';
import { FileTracker } from '../ledger/file-tracker.js';

let sharedClient = null;

function getSharedWebTorrentClient() {
  if (!sharedClient || sharedClient.destroyed) {
    sharedClient = new WebTorrent({
      utp: false,
      dht: true,
      tracker: true,
      lsd: true,
      webSeeds: true
    });
    sharedClient.on('error', (err) => {
      console.warn('[MDM WebTorrent Client Error]', err?.message || err);
    });
  }
  return sharedClient;
}

export class TorrentTask extends EventEmitter {
  /**
   * @param {Object} config
   * @param {string} [config.magnetUri]
   * @param {Buffer} [config.torrentBuffer]
   * @param {string} [config.torrentBase64]
   * @param {string} [config.torrentUrl]
   * @param {string} [config.referrer]
   * @param {string} config.destinationDir
   * @param {import('../ledger/database.js').DownloadLedger} config.ledger
   * @param {boolean} [config.sequential=false]
   */
  constructor({
    magnetUri = '',
    torrentBuffer = null,
    torrentBase64 = null,
    torrentUrl = '',
    referrer = '',
    destinationDir,
    ledger,
    sequential = false,
    filename = '',
    totalSize = 0,
    infoHash = null
  }) {
    super();
    this.magnetUri = magnetUri || '';
    this.torrentUrl = torrentUrl || (!this.magnetUri.startsWith('magnet:') ? this.magnetUri : '');
    this.url = this.magnetUri || this.torrentUrl;
    this.referrer = referrer || '';
    this.destinationDir = destinationDir;
    this.ledger = ledger;
    this.sequential = sequential;

    this.torrentBuffer = torrentBuffer || (torrentBase64 ? Buffer.from(torrentBase64, 'base64') : null);
    this.infoHash = infoHash || null;
    this.displayName = filename || 'Torrent Download';
    this.filename = this.displayName;
    this.totalSize = totalSize || 0;
    this.destinationPath = destinationDir;
    this.category = 'Torrents';
    this.ledgerId = null;

    this.isPaused = false;
    this.isQueued = false;
    this.isAborted = false;
    this.isError = false;
    this.errorMessage = '';
    this._completed = false;
    this._torrent = null;
    this._progressTimer = null;
    this._runGen = 0;

    if (this.magnetUri && this.magnetUri.startsWith('magnet:')) {
      try {
        const parsed = MagnetParser.parse(this.magnetUri);
        this.infoHash = this.infoHash || parsed.infoHash;
        this.displayName = filename || parsed.displayName || 'Torrent Download';
        this.filename = this.displayName;
        this.totalSize = totalSize || parsed.exactLength || 0;
      } catch {}
    }

    this._lastSnapshot = {
      progressPercent: 0,
      totalDownloaded: 0,
      totalSize: this.totalSize,
      totalSpeed: 0,
      etaSeconds: null,
      activeConnections: 0,
      isCompleted: false,
      isError: false,
      errorMessage: '',
      segments: []
    };
  }

  /**
   * Resolves metadata from magnet URI, raw Buffer, local .torrent file, or HTTP .torrent URL
   */
  static async resolveSource({ magnetUri = '', torrentBuffer = null, torrentBase64 = null, torrentUrl = '', referrer = '' }) {
    let rawBuf = torrentBuffer || (torrentBase64 ? Buffer.from(torrentBase64, 'base64') : null);
    const input = (magnetUri || torrentUrl || '').trim();

    if (!rawBuf && input && !input.startsWith('magnet:')) {
      if (fs.existsSync(input)) {
        rawBuf = fs.readFileSync(input);
      } else if (/^https?:\/\//i.test(input)) {
        const headers = {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept': 'application/x-bittorrent, */*'
        };
        if (referrer) headers['Referer'] = referrer;
        const res = await fetch(input, { headers, redirect: 'follow', signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching .torrent file`);
        rawBuf = Buffer.from(await res.arrayBuffer());
      }
    }

    if (rawBuf) {
      const parsed = await parseTorrent(rawBuf);
      if (!parsed || !parsed.infoHash) {
        throw new Error('Invalid .torrent file payload (missing InfoHash)');
      }
      const totalSize = parsed.length || (Array.isArray(parsed.files) ? parsed.files.reduce((a, f) => a + (f.length || 0), 0) : 0);
      return {
        infoHash: parsed.infoHash.toLowerCase(),
        displayName: parsed.name || 'Torrent Download',
        totalSize,
        files: parsed.files || [],
        announce: parsed.announce || [],
        torrentBuffer: rawBuf,
        magnetUri: toMagnetURI(parsed)
      };
    }

    if (input.startsWith('magnet:')) {
      const parsed = MagnetParser.parse(input);
      return {
        infoHash: parsed.infoHash,
        displayName: parsed.displayName || 'Torrent Download',
        totalSize: parsed.exactLength || 0,
        files: [],
        announce: parsed.trackers || [],
        torrentBuffer: null,
        magnetUri: input
      };
    }

    throw new Error('Unsupported torrent input');
  }

  _buildSegmentsFromTorrent(torrent) {
    const bitfield = torrent?.bitfield;
    const numPieces = torrent?.pieces?.length || 0;
    if (!bitfield || numPieces === 0) return [];
    const buckets = Math.min(16, numPieces);
    const perBucket = numPieces / buckets;
    const segments = [];
    for (let b = 0; b < buckets; b++) {
      const start = Math.floor(b * perBucket);
      const end = Math.max(start + 1, Math.floor((b + 1) * perBucket));
      let done = 0;
      for (let i = start; i < end; i++) {
        if (bitfield.get(i)) done++;
      }
      const pct = ((done / (end - start)) * 100);
      segments.push({
        id: b,
        startOffset: start,
        endOffset: end - 1,
        percent: Math.round(pct * 10) / 10,
        isActive: pct > 0 && pct < 100
      });
    }
    return segments;
  }

  _updateSnapshotFromTorrent(torrent) {
    if (!torrent) return this._lastSnapshot;
    const totalSize = torrent.length || this.totalSize || 0;
    const totalDownloaded = Math.min(totalSize || torrent.downloaded, torrent.downloaded || 0);
    const progressPercent = totalSize > 0
      ? Math.min(100, Math.round((torrent.progress || 0) * 1000) / 10)
      : Math.round((torrent.progress || 0) * 1000) / 10;
    const totalSpeed = Math.round(torrent.downloadSpeed || 0);
    const etaMs = Number.isFinite(torrent.timeRemaining) ? torrent.timeRemaining : null;
    const etaSeconds = (etaMs !== null && etaMs >= 0 && totalSpeed > 0) ? Math.round(etaMs / 1000) : null;

    this._lastSnapshot = {
      progressPercent,
      totalDownloaded,
      totalSize,
      totalSpeed,
      etaSeconds,
      activeConnections: torrent.numPeers || 0,
      isCompleted: Boolean(torrent.done),
      isError: false,
      errorMessage: '',
      segments: this._buildSegmentsFromTorrent(torrent)
    };
    return this._lastSnapshot;
  }

  _clearTimers() {
    if (this._progressTimer) {
      clearInterval(this._progressTimer);
      this._progressTimer = null;
    }
  }

  _detachTorrentSwarm({ destroyStore = false } = {}) {
    this._clearTimers();
    const t = this._torrent;
    this._torrent = null;
    if (t && !t.destroyed) {
      try {
        t.destroy({ destroyStore });
      } catch {}
    }
  }

  async _ensureResolvedSource() {
    if (this.torrentBuffer && this.infoHash) return;
    if (!this.torrentBuffer && this.torrentUrl && !this.torrentUrl.startsWith('magnet:')) {
      const meta = await TorrentTask.resolveSource({
        torrentUrl: this.torrentUrl,
        referrer: this.referrer
      });
      this.infoHash = meta.infoHash;
      this.displayName = meta.displayName || this.displayName;
      this.filename = this.displayName;
      this.totalSize = meta.totalSize || this.totalSize;
      this.torrentBuffer = meta.torrentBuffer;
      if (meta.magnetUri) this.magnetUri = meta.magnetUri;
      this.url = this.magnetUri || this.torrentUrl;
    } else if (!this.infoHash && this.magnetUri.startsWith('magnet:')) {
      const meta = await TorrentTask.resolveSource({ magnetUri: this.magnetUri });
      this.infoHash = meta.infoHash;
      this.displayName = meta.displayName || this.displayName;
      this.filename = this.displayName;
      this.totalSize = meta.totalSize || this.totalSize;
    }
  }

  /**
   * Probes for duplicate InfoHash and starts real BitTorrent swarm download
   */
  start(forceDownload = false) {
    return new Promise(async (resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
      this.isPaused = false;
      this.isQueued = false;
      this.isError = false;
      this.errorMessage = '';
      const myGen = ++this._runGen;

      try {
        this.emit('status', { state: 'CHECKING_LEDGER', infoHash: this.infoHash });
        await this._ensureResolvedSource();
        if (myGen !== this._runGen || this.isPaused || this.isAborted) {
          return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
        }

        if (this.infoHash && this.ledger) {
          const existing = this.ledger.findByInfoHash(this.infoHash);
          if (existing && existing.status === 'completed' && !forceDownload) {
            const fileStatus = FileTracker.verifyFileStatus(existing);
            const reminder = {
              isDuplicate: true,
              isTorrent: true,
              infoHash: this.infoHash,
              displayName: this.displayName,
              fileStatus,
              message: {
                title: `Torrent Already Downloaded: "${this.displayName}"`,
                description: fileStatus.status === 'ACTIVE_EXISTS'
                  ? `This torrent is already downloaded and located at ${fileStatus.currentPath}.`
                  : `You previously downloaded this torrent on ${new Date(existing.created_at).toLocaleDateString()}, but the files were moved or removed.`,
                location: fileStatus.currentPath,
                state: fileStatus.status === 'ACTIVE_EXISTS' ? 'EXISTS' : 'DELETED',
                actions: fileStatus.status === 'ACTIVE_EXISTS'
                  ? ['OPEN_FOLDER', 'SEED_EXISTING', 'REDOWNLOAD']
                  : ['REDOWNLOAD', 'CANCEL']
              }
            };
            this.emit('duplicateDetected', reminder);
            return resolve({ status: 'DUPLICATE_HALTED', reminder });
          }
        }

        if (!fs.existsSync(this.destinationDir)) {
          fs.mkdirSync(this.destinationDir, { recursive: true });
        }

        // Persist .torrent file cache beside ledger DB for reliable pause/resume across restarts
        if (this.torrentBuffer && this.infoHash && this.ledger?.dbPath) {
          try {
            const cacheDir = path.join(path.dirname(this.ledger.dbPath), 'torrents');
            if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
            fs.writeFileSync(path.join(cacheDir, `${this.infoHash}.torrent`), this.torrentBuffer);
          } catch {}
        }

        this.destinationPath = path.join(this.destinationDir, this.displayName);

        if (this.ledgerId && this.ledger) {
          this.ledger.saveCheckpoint(this.ledgerId, {
            fileSize: this.totalSize || null,
            status: 'in_progress',
            errorMessage: null
          });
        } else if (this.ledger) {
          this.ledgerId = this.ledger.recordDownload({
            url: this.url || this.magnetUri || this.torrentUrl,
            filename: this.displayName,
            filePath: this.destinationPath,
            fileSize: this.totalSize || 0,
            infoHash: this.infoHash,
            referrer: this.referrer || null,
            taskType: 'torrent',
            category: 'Torrents',
            status: 'in_progress'
          });
        }

        this.emit('status', { state: 'CONNECTING_SWARM', infoHash: this.infoHash });
        await this._attachToSwarm(myGen);
      } catch (err) {
        if (myGen !== this._runGen || this.isPaused || this.isAborted) {
          return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
        }
        this.isError = true;
        this.errorMessage = err.message || 'Torrent initialization failed';
        if (this.ledgerId && this.ledger) {
          this.ledger.saveCheckpoint(this.ledgerId, { status: 'failed', errorMessage: this.errorMessage });
        }
        this.emit('error', err);
        reject(err);
      }
    });
  }

  _attachToSwarm(gen) {
    return new Promise((resolve, reject) => {
      if (gen !== this._runGen || this.isPaused || this.isAborted) {
        return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
      }

      const client = getSharedWebTorrentClient();
      const source = this.torrentBuffer || this.magnetUri || this.torrentUrl;

      // Avoid WebTorrent duplicate-infoHash collision if paused swarm was still shutting down
      const prev = this.infoHash ? client.get(this.infoHash) : null;
      if (prev && typeof prev.destroy === 'function') {
        try { prev.destroy({ destroyStore: false }); } catch {}
      }

      const torrent = client.add(source, {
        path: this.destinationDir,
        strategy: this.sequential ? 'sequential' : 'rarest'
      });
      this._torrent = torrent;

      const onMetadata = () => {
        if (gen !== this._runGen || this.isPaused || this.isAborted) return;
        if (torrent.name) {
          this.displayName = torrent.name;
          this.filename = torrent.name;
        }
        if (torrent.length) {
          this.totalSize = torrent.length;
        }
        if (torrent.files && torrent.files.length === 1) {
          this.destinationPath = path.join(this.destinationDir, torrent.files[0].path);
        } else if (torrent.name) {
          this.destinationPath = path.join(this.destinationDir, torrent.name);
        }

        if (this.ledgerId && this.ledger) {
          try {
            this.ledger.db.prepare(
              'UPDATE downloads SET filename = ?, file_path = ?, file_size = ?, info_hash = COALESCE(info_hash, ?) WHERE id = ?'
            ).run(this.filename, this.destinationPath, this.totalSize, torrent.infoHash || this.infoHash, this.ledgerId);
          } catch {}
        }

        this.emit('progress', this._updateSnapshotFromTorrent(torrent));
      };

      torrent.on('metadata', onMetadata);
      if (torrent.metadata) onMetadata();

      this._clearTimers();
      this._progressTimer = setInterval(() => {
        if (gen !== this._runGen || this.isPaused || this.isAborted || this._completed) {
          this._clearTimers();
          return;
        }
        const snap = this._updateSnapshotFromTorrent(torrent);
        this.emit('progress', snap);
        if (this.ledgerId && this.ledger && snap.totalDownloaded > 0) {
          this.ledger.saveCheckpoint(this.ledgerId, {
            downloadedBytes: snap.totalDownloaded,
            fileSize: snap.totalSize > 1 ? snap.totalSize : null
          });
        }
      }, 450);

      torrent.on('done', () => {
        if (gen !== this._runGen || this.isPaused || this.isAborted || this._completed) return;
        this._completed = true;
        this._updateSnapshotFromTorrent(torrent);
        this._lastSnapshot.progressPercent = 100;
        this._lastSnapshot.isCompleted = true;
        this._lastSnapshot.totalSpeed = 0;

        if (this.ledgerId && this.ledger) {
          let osIdent = { ino: null };
          try {
            if (fs.existsSync(this.destinationPath) && fs.statSync(this.destinationPath).isFile()) {
              osIdent = FileTracker.getFileIdentifier(this.destinationPath);
            }
          } catch {}
          this.ledger.markCompleted(this.ledgerId, {
            contentHash: torrent.infoHash || this.infoHash,
            osFileId: osIdent.ino,
            finalPath: this.destinationPath,
            fileSize: torrent.length || this.totalSize,
            filename: this.filename
          });
        }

        this._detachTorrentSwarm({ destroyStore: false });
        const result = { status: 'COMPLETED', destinationPath: this.destinationPath, infoHash: this.infoHash };
        this.emit('completed', result);
        if (this._resolve) this._resolve(result);
        resolve(result);
      });

      torrent.on('error', (err) => {
        this._clearTimers();
        if (gen !== this._runGen || this.isPaused || this.isAborted) {
          return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
        }
        this.isError = true;
        this.errorMessage = err?.message || 'BitTorrent swarm error';
        if (this.ledgerId && this.ledger) {
          this.ledger.saveCheckpoint(this.ledgerId, { status: 'failed', errorMessage: this.errorMessage });
        }
        this.emit('error', err);
        reject(err);
      });
    });
  }

  pause() {
    if (this._completed) return;
    this.isPaused = true;
    this.isQueued = false;
    this._runGen++;
    this._detachTorrentSwarm({ destroyStore: false });
    if (this._lastSnapshot) {
      this._lastSnapshot.totalSpeed = 0;
      this._lastSnapshot.activeConnections = 0;
    }
    if (this.ledgerId && this.ledger) {
      this.ledger.saveCheckpoint(this.ledgerId, { status: 'paused', errorMessage: null });
    }
    this.emit('status', { state: 'PAUSED' });
  }

  queuePaused({ status = 'paused' } = {}) {
    if (this._completed) return;
    this.isPaused = true;
    this.isQueued = status === 'queued';
    if (!this.ledgerId && this.ledger) {
      this.ledgerId = this.ledger.recordDownload({
        url: this.url || this.magnetUri || this.torrentUrl,
        filename: this.displayName,
        filePath: path.join(this.destinationDir, this.displayName),
        fileSize: this.totalSize || 0,
        infoHash: this.infoHash,
        referrer: this.referrer || null,
        taskType: 'torrent',
        category: 'Torrents',
        status
      });
    } else if (this.ledgerId && this.ledger) {
      this.ledger.updateStatus(this.ledgerId, status);
    }
    this.emit('status', { state: status === 'queued' ? 'QUEUED' : 'PAUSED' });
  }

  async resume() {
    if ((!this.isPaused && !this.isError && !this.isQueued) || this._completed || this.isAborted) return;
    return this.start(true);
  }

  async refreshUrl(newUrl, autoResume = true, newReferrer = null) {
    if (!newUrl || this._completed) return;
    this.url = newUrl.trim();
    if (this.url.startsWith('magnet:')) {
      this.magnetUri = this.url;
      this.torrentUrl = '';
    } else {
      this.torrentUrl = this.url;
      this.torrentBuffer = null;
    }
    if (newReferrer) this.referrer = newReferrer;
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

  abort() {
    this.isAborted = true;
    this.isQueued = false;
    this._runGen++;
    this._detachTorrentSwarm({ destroyStore: false });
    if (this.ledgerId && this.ledger && !this._completed) {
      this.ledger.updateStatus(this.ledgerId, 'cancelled');
    }
    this.emit('status', { state: 'ABORTED' });
  }

  static restoreFromRecord(record, { ledger }) {
    let cachedBuffer = null;
    if (record.info_hash && ledger?.dbPath) {
      const cachePath = path.join(path.dirname(ledger.dbPath), 'torrents', `${record.info_hash}.torrent`);
      if (fs.existsSync(cachePath)) {
        try { cachedBuffer = fs.readFileSync(cachePath); } catch {}
      }
    }

    const destinationDir = record.file_path ? path.dirname(record.file_path) : path.join(process.env.USERPROFILE || '', 'Downloads', 'MDM', 'Torrents');
    const task = new TorrentTask({
      magnetUri: record.url && record.url.startsWith('magnet:') ? record.url : '',
      torrentUrl: record.url && !record.url.startsWith('magnet:') ? record.url : '',
      torrentBuffer: cachedBuffer,
      referrer: record.referrer || '',
      destinationDir,
      ledger,
      filename: record.filename,
      totalSize: record.file_size || 0,
      infoHash: record.info_hash || null
    });
    task.ledgerId = record.id;
    task.destinationPath = record.file_path || task.destinationPath;
    task.isQueued = record.status === 'queued';
    task.isPaused = true;
    task.isError = record.status === 'failed';
    task.errorMessage = record.error_message || '';
    const dlBytes = record.downloaded_bytes || 0;
    const pct = task.totalSize > 0 ? Math.min(100, Math.round((dlBytes / task.totalSize) * 1000) / 10) : 0;
    task._lastSnapshot = {
      progressPercent: pct,
      totalDownloaded: dlBytes,
      totalSize: task.totalSize,
      totalSpeed: 0,
      etaSeconds: null,
      activeConnections: 0,
      isCompleted: false,
      isError: task.isError,
      errorMessage: task.errorMessage,
      segments: []
    };
    return task;
  }
}
