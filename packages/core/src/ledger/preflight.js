import { FileTracker } from './file-tracker.js';

export class PreflightInspector {
  /**
   * @param {import('./database.js').DownloadLedger} ledger
   */
  constructor(ledger) {
    this.ledger = ledger;
  }

  /**
   * Parse magnet URI for InfoHash and display name
   * @param {string} magnetUri
   */
  parseMagnet(magnetUri) {
    try {
      const url = new URL(magnetUri);
      const xt = url.searchParams.get('xt') || '';
      const dn = url.searchParams.get('dn') || 'Torrent Download';
      const match = xt.match(/urn:btih:([a-zA-Z0-9]+)/i);
      const infoHash = match ? match[1].toLowerCase() : null;
      return { infoHash, displayName: dn };
    } catch {
      return { infoHash: null, displayName: 'Torrent Download' };
    }
  }

  /**
   * Probe a target URL or Magnet link before initiating any download data transfer
   * 
   * @param {string} target - HTTP URL or Magnet URI
   * @param {Object} [options] - Custom headers, cookies, referer
   */
  async probe(target, options = {}) {
    // 1. BitTorrent Magnet Link Probe
    if (target.startsWith('magnet:')) {
      const { infoHash, displayName } = this.parseMagnet(target);
      if (!infoHash) {
        return { isTorrent: true, valid: false, error: 'Invalid Magnet URI' };
      }

      const existing = this.ledger.findByInfoHash(infoHash);
      if (existing) {
        const fileStatus = FileTracker.verifyFileStatus(existing);
        return {
          isDuplicate: true,
          isTorrent: true,
          infoHash,
          target,
          displayName,
          fileStatus,
          message: this.generateReminderMessage(fileStatus, displayName),
          canResume: true
        };
      }

      return {
        isDuplicate: false,
        isTorrent: true,
        infoHash,
        target,
        displayName,
        canResume: true
      };
    }

    // 2. HTTP/HTTPS Pre-flight Probe
    try {
      const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Ch-Ua': '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        ...(options.headers || {})
      };
      if (options.referer) headers['Referer'] = options.referer;
      if (options.cookie) headers['Cookie'] = options.cookie;

      // Ultra-fast Range probe (bytes=0-0): simultaneously tests range support and retrieves exact total size
      let response;
      headers['Range'] = 'bytes=0-0';
      try {
        response = await fetch(target, { 
          method: 'GET', 
          headers, 
          redirect: 'follow',
          signal: AbortSignal.timeout(1500)
        });
      } catch {
        // Fallback to quick HEAD request
        delete headers['Range'];
        response = await fetch(target, { 
          method: 'HEAD', 
          headers, 
          redirect: 'follow',
          signal: AbortSignal.timeout(1200)
        });
      }

      // If HEAD returned 403/405, retry with 1-byte Range request
      if (!response.ok && (response.status === 405 || response.status === 403)) {
        try { await response.body?.cancel?.(); } catch {}
        headers['Range'] = 'bytes=0-0';
        response = await fetch(target, { 
          method: 'GET', 
          headers, 
          redirect: 'follow',
          signal: AbortSignal.timeout(2500)
        });
      }

      try { await response.body?.cancel?.(); } catch {}

      let contentLength = null;
      const contentRange = response.headers.get('content-range');
      if (contentRange) {
        const match = contentRange.match(/\/(\d+)/);
        if (match) contentLength = parseInt(match[1], 10);
      }
      if (!contentLength) {
        const clHeader = response.headers.get('content-length');
        if (clHeader) {
          const parsedCl = parseInt(clHeader, 10);
          if (response.status !== 206 || parsedCl > 1) {
            contentLength = parsedCl;
          }
        }
      }
      const etag = response.headers.get('etag');
      const lastModified = response.headers.get('last-modified');
      const acceptRanges = response.headers.get('accept-ranges') === 'bytes' || response.status === 206;
      const contentDisposition = response.headers.get('content-disposition');
      
      // Determine suggested filename
      let filename = 'download';
      if (contentDisposition) {
        const match = contentDisposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
        if (match && match[1]) filename = decodeURIComponent(match[1]);
      } else {
        const parsed = new URL(response.url || target);
        const segments = parsed.pathname.split('/').filter(Boolean);
        if (segments.length > 0) {
          filename = decodeURIComponent(segments[segments.length - 1]);
        }
      }

      // Check for duplicate in ledger
      let duplicateRecord = null;
      if (etag && contentLength) {
        duplicateRecord = this.ledger.findByEtagAndSize(etag, contentLength);
      }
      if (!duplicateRecord) {
        duplicateRecord = this.ledger.findByCanonicalUrl(target);
      }

      if (duplicateRecord) {
        const fileStatus = FileTracker.verifyFileStatus(duplicateRecord);
        return {
          isDuplicate: true,
          isTorrent: false,
          target,
          finalUrl: response.url || target,
          filename: duplicateRecord.filename || filename,
          fileSize: contentLength || duplicateRecord.file_size,
          etag,
          lastModified,
          supportsRanges: acceptRanges,
          fileStatus,
          message: this.generateReminderMessage(fileStatus, duplicateRecord.filename || filename)
        };
      }

      return {
        isDuplicate: false,
        isTorrent: false,
        target,
        finalUrl: response.url || target,
        filename,
        fileSize: contentLength,
        etag,
        lastModified,
        supportsRanges: acceptRanges
      };
    } catch (err) {
      return {
        isDuplicate: false,
        isTorrent: false,
        target,
        error: err.message,
        supportsRanges: false
      };
    }
  }

  /**
   * Generates a clear, actionable human-readable reminder message
   */
  generateReminderMessage(fileStatus, filename) {
    const formattedDate = new Date(fileStatus.downloadDate).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });

    if (fileStatus.status === 'ACTIVE_EXISTS') {
      return {
        title: `You already downloaded "${filename}"`,
        description: `This file is already on your computer (downloaded on ${formattedDate}).`,
        location: fileStatus.currentPath,
        state: 'EXISTS',
        actions: ['OPEN_FILE', 'REVEAL_FOLDER', 'REDOWNLOAD']
      };
    }

    if (fileStatus.status === 'ACTIVE_MOVED') {
      return {
        title: `You already downloaded "${filename}" (Moved)`,
        description: `You downloaded this on ${formattedDate}. You moved it to a new location.`,
        location: fileStatus.currentPath,
        state: 'MOVED',
        actions: ['OPEN_FILE', 'REVEAL_FOLDER', 'REDOWNLOAD']
      };
    }

    return {
      title: `Previously Downloaded File`,
      description: `You downloaded "${filename}" on ${formattedDate}, but it was later removed from disk.`,
      location: null,
      state: 'DELETED',
      actions: ['REDOWNLOAD', 'CANCEL']
    };
  }
}
