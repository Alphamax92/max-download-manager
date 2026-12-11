import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

export class DownloadLedger {
  /**
   * @param {string} [dbPath]
   */
  constructor(dbPath) {
    if (!dbPath) {
      const appData = process.env.APPDATA || (process.platform === 'darwin' 
        ? path.join(os.homedir(), 'Library', 'Application Support') 
        : path.join(os.homedir(), '.config'));
      const mdmDir = path.join(appData, 'mdm');
      if (!fs.existsSync(mdmDir)) {
        fs.mkdirSync(mdmDir, { recursive: true });
      }
      dbPath = path.join(mdmDir, 'ledger.db');
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;');
    } catch {}
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS downloads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL,
        canonical_url TEXT NOT NULL,
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        etag TEXT,
        last_modified TEXT,
        content_hash TEXT,
        info_hash TEXT,
        os_file_id TEXT,
        volume_serial TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        completed_at INTEGER,
        last_verified_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_canonical_url ON downloads(canonical_url);
      CREATE INDEX IF NOT EXISTS idx_etag ON downloads(etag);
      CREATE INDEX IF NOT EXISTS idx_content_hash ON downloads(content_hash);
      CREATE INDEX IF NOT EXISTS idx_info_hash ON downloads(info_hash);
      CREATE INDEX IF NOT EXISTS idx_os_file_id ON downloads(os_file_id);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const extraColumns = [
      'description TEXT',
      'segments_json TEXT',
      'downloaded_bytes INTEGER DEFAULT 0',
      'referrer TEXT',
      'format TEXT',
      "task_type TEXT DEFAULT 'http'",
      'error_message TEXT',
      'category TEXT',
      'max_connections INTEGER DEFAULT 8'
    ];
    for (const colDef of extraColumns) {
      try {
        this.db.exec(`ALTER TABLE downloads ADD COLUMN ${colDef}`);
      } catch {}
    }
  }

  getDefaultSettings() {
    return {
      downloadDir: path.join(os.homedir(), 'Downloads', 'MDM'),
      categorizeFolders: true,
      categoryPaths: {},
      maxConnections: 8,
      maxConcurrentDownloads: 4,
      speedLimitKbps: 0,
      defaultVideoQuality: 'best',
      showFloatingGrabber: true,
      showOnThumbnails: true,
      autoIntercept: true,
      askBeforeDownload: true,
      autoRemuxTs: true,
      focusOnIntercept: false,
      duplicateCheck: true,
      launchAtStartup: true,
      startMinimizedAtStartup: true,
      theme: 'dark'
    };
  }

  getSettings() {
    const defaults = this.getDefaultSettings();
    try {
      const rows = this.db.prepare('SELECT key, value FROM settings').all();
      const loaded = { ...defaults };
      for (const row of rows) {
        if (row.key in defaults) {
          try {
            loaded[row.key] = JSON.parse(row.value);
          } catch {
            loaded[row.key] = row.value;
          }
        }
      }
      return loaded;
    } catch {
      return defaults;
    }
  }

  updateSettings(partial) {
    const current = this.getSettings();
    const defaults = this.getDefaultSettings();
    const next = { ...current };
    const upsert = this.db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    for (const [k, v] of Object.entries(partial || {})) {
      if (k in defaults && v !== undefined) {
        next[k] = v;
        upsert.run(k, JSON.stringify(v));
      }
    }
    return next;
  }

  /**
   * Normalizes URLs to strip transient tracking queries (utm_*, ref, etc.)
   * @param {string} rawUrl
   * @returns {string}
   */
  normalizeUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const trackingParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', '_ga'];
      for (const p of trackingParams) {
        parsed.searchParams.delete(p);
      }
      return parsed.toString();
    } catch {
      return rawUrl;
    }
  }

  /**
   * Record a new download task
   */
  recordDownload({
    url,
    filename,
    filePath,
    fileSize,
    etag = null,
    lastModified = null,
    contentHash = null,
    infoHash = null,
    osFileId = null,
    volumeSerial = null,
    status = 'in_progress',
    description = null,
    referrer = null,
    format = null,
    taskType = 'http',
    category = null,
    maxConnections = 8,
  }) {
    const canonicalUrl = this.normalizeUrl(url);
    const now = Date.now();

    const stmt = this.db.prepare(`
      INSERT INTO downloads (
        url, canonical_url, filename, file_path, file_size,
        etag, last_modified, content_hash, info_hash, os_file_id,
        volume_serial, status, created_at, completed_at, last_verified_at,
        description, referrer, format, task_type, category, max_connections
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = stmt.run(
      url,
      canonicalUrl,
      filename,
      filePath,
      fileSize,
      etag,
      lastModified,
      contentHash,
      infoHash,
      osFileId,
      volumeSerial,
      status,
      now,
      status === 'completed' ? now : null,
      now,
      description,
      referrer,
      format,
      taskType,
      category,
      maxConnections
    );

    return result.lastInsertRowid;
  }

  /**
   * Update download status, file size, and file hash upon completion
   */
  markCompleted(id, { contentHash, osFileId, finalPath, fileSize = null, filename = null }) {
    const now = Date.now();
    const validSize = (fileSize && fileSize > 1) ? fileSize : null;
    const stmt = this.db.prepare(`
      UPDATE downloads 
      SET status = 'completed', 
          content_hash = COALESCE(?, content_hash),
          os_file_id = COALESCE(?, os_file_id),
          file_path = COALESCE(?, file_path),
          filename = COALESCE(?, filename),
          file_size = COALESCE(?, file_size),
          downloaded_bytes = COALESCE(?, file_size),
          segments_json = NULL,
          error_message = NULL,
          completed_at = ?,
          last_verified_at = ?
      WHERE id = ?
    `);
    stmt.run(contentHash, osFileId, finalPath, filename, validSize, validSize, now, now, id);
  }

  updateConvertedFile(id, { filename, filePath, fileSize }) {
    if (!id) return;
    this.db.prepare(`
      UPDATE downloads
      SET filename = ?, file_path = ?, file_size = ?, downloaded_bytes = ?, last_verified_at = ?
      WHERE id = ?
    `).run(filename, filePath, fileSize, fileSize, Date.now(), id);
  }

  saveCheckpoint(id, { segmentsJson = null, downloadedBytes = null, fileSize = null, status = null, errorMessage = undefined } = {}) {
    if (!id) return;
    try {
      const sets = ['last_verified_at = ?'];
      const vals = [Date.now()];
      if (segmentsJson !== null) {
        sets.push('segments_json = ?');
        vals.push(typeof segmentsJson === 'string' ? segmentsJson : JSON.stringify(segmentsJson));
      }
      if (downloadedBytes !== null) {
        sets.push('downloaded_bytes = ?');
        vals.push(downloadedBytes);
      }
      if (fileSize !== null && fileSize > 1) {
        sets.push('file_size = ?');
        vals.push(fileSize);
      }
      if (status !== null) {
        sets.push('status = ?');
        vals.push(status);
      }
      if (errorMessage !== undefined) {
        sets.push('error_message = ?');
        vals.push(errorMessage);
      }
      vals.push(id);
      this.db.prepare(`UPDATE downloads SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    } catch {}
  }

  updateUrl(id, newUrl, newReferrer = null) {
    if (!id || !newUrl) return;
    const canonical = this.normalizeUrl(newUrl);
    if (newReferrer) {
      this.db.prepare('UPDATE downloads SET url = ?, canonical_url = ?, referrer = ?, error_message = NULL, last_verified_at = ? WHERE id = ?')
        .run(newUrl, canonical, newReferrer, Date.now(), id);
    } else {
      this.db.prepare('UPDATE downloads SET url = ?, canonical_url = ?, error_message = NULL, last_verified_at = ? WHERE id = ?')
        .run(newUrl, canonical, Date.now(), id);
    }
  }

  listIncompleteDownloads() {
    try {
      return this.db.prepare(`
        SELECT * FROM downloads 
        WHERE status IN ('in_progress', 'paused', 'queued', 'failed') 
        ORDER BY id ASC
      `).all();
    } catch {
      return [];
    }
  }

  updateSize(id, fileSize) {
    if (!id || !fileSize || fileSize <= 1) return;
    try {
      this.db.prepare('UPDATE downloads SET file_size = ? WHERE id = ?').run(fileSize, id);
    } catch {}
  }

  /**
   * Update status (e.g. 'paused', 'in_progress', 'cancelled')
   */
  updateStatus(id, status) {
    if (!id) return;
    try {
      const stmt = this.db.prepare(`
        UPDATE downloads 
        SET status = ?, last_verified_at = ?
        WHERE id = ?
      `);
      stmt.run(status, Date.now(), id);
    } catch {}
  }

  deleteDownload(id) {
    if (!id) return;
    try {
      this.db.prepare('DELETE FROM downloads WHERE id = ?').run(Number(id));
    } catch {}
  }

  clearFailedDownloads() {
    try {
      return this.db.prepare("DELETE FROM downloads WHERE status IN ('failed', 'cancelled')").run().changes;
    } catch {
      return 0;
    }
  }

  /**
   * Update current verified location when moved or renamed
   */
  updateLocation(id, newPath) {
    const stmt = this.db.prepare(`
      UPDATE downloads 
      SET file_path = ?, last_verified_at = ?
      WHERE id = ?
    `);
    stmt.run(newPath, Date.now(), id);
  }

  /**
   * Find any matching download by Torrent InfoHash
   */
  findByInfoHash(infoHash) {
    const stmt = this.db.prepare(`
      SELECT * FROM downloads 
      WHERE info_hash = ? COLLATE NOCASE 
      ORDER BY id DESC LIMIT 1
    `);
    return stmt.get(infoHash);
  }

  /**
   * Find duplicate by ETag and File Size (highest precision HTTP fingerprint)
   */
  findByEtagAndSize(etag, fileSize) {
    if (!etag) return null;
    const stmt = this.db.prepare(`
      SELECT * FROM downloads 
      WHERE etag = ? AND file_size = ? 
      ORDER BY id DESC LIMIT 1
    `);
    return stmt.get(etag, fileSize);
  }

  /**
   * Find duplicate by Canonical URL
   */
  findByCanonicalUrl(url) {
    const canonical = this.normalizeUrl(url);
    const stmt = this.db.prepare(`
      SELECT * FROM downloads 
      WHERE canonical_url = ? 
      ORDER BY id DESC LIMIT 1
    `);
    return stmt.get(canonical);
  }

  /**
   * Find duplicate by Content SHA-256 hash
   */
  findByHash(contentHash) {
    if (!contentHash) return null;
    const stmt = this.db.prepare(`
      SELECT * FROM downloads 
      WHERE content_hash = ? 
      ORDER BY id DESC LIMIT 1
    `);
    return stmt.get(contentHash);
  }

  getDownloadById(id) {
    if (!id) return null;
    try {
      const stmt = this.db.prepare('SELECT * FROM downloads WHERE id = ?');
      return stmt.get(Number(id)) || null;
    } catch {
      return null;
    }
  }

  /**
   * Get all active or historical downloads for dashboard
   */
  listDownloads(limit = null) {
    const useLimit = typeof limit === 'number' && limit > 0;
    const stmt = useLimit
      ? this.db.prepare('SELECT * FROM downloads ORDER BY id DESC LIMIT ?')
      : this.db.prepare('SELECT * FROM downloads ORDER BY id DESC');
    const rows = useLimit ? stmt.all(limit) : stmt.all();
    const fixStmt = this.db.prepare('UPDATE downloads SET file_size = ? WHERE id = ?');
    for (const row of rows) {
      if ((row.file_size == null || row.file_size <= 1) && row.file_path && fs.existsSync(row.file_path)) {
        try {
          const realSize = fs.statSync(row.file_path).size;
          if (realSize > 1) {
            row.file_size = realSize;
            fixStmt.run(realSize, row.id);
          }
        } catch {}
      }
    }
    return rows;
  }
}
