import EventEmitter from 'node:events';
import { MagnetParser } from './magnet.js';
import { FileTracker } from '../ledger/file-tracker.js';

export class TorrentTask extends EventEmitter {
  /**
   * @param {Object} config
   * @param {string} config.magnetUri
   * @param {string} config.destinationDir
   * @param {import('../ledger/database.js').DownloadLedger} config.ledger
   * @param {boolean} [config.sequential=false]
   */
  constructor({ magnetUri, destinationDir, ledger, sequential = false }) {
    super();
    this.magnetUri = magnetUri;
    this.destinationDir = destinationDir;
    this.ledger = ledger;
    this.sequential = sequential;

    this.parsed = MagnetParser.parse(magnetUri);
    this.infoHash = this.parsed.infoHash;
    this.displayName = this.parsed.displayName;
    this.ledgerId = null;
    this.isAborted = false;
  }

  /**
   * Probes for duplicate InfoHash and starts swarm fetching
   */
  async start(forceDownload = false) {
    this.emit('status', { state: 'CHECKING_LEDGER', infoHash: this.infoHash });

    // Step 1: Query Ledger for Duplicate Torrent
    const existing = this.ledger.findByInfoHash(this.infoHash);
    if (existing && !forceDownload) {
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
      return { status: 'DUPLICATE_HALTED', reminder };
    }

    // Step 2: Record in Ledger
    this.ledgerId = this.ledger.recordDownload({
      url: this.magnetUri,
      filename: this.displayName,
      filePath: this.destinationDir,
      fileSize: this.parsed.exactLength || 0,
      infoHash: this.infoHash,
      status: 'in_progress'
    });

    this.emit('status', { 
      state: 'CONNECTING_SWARM', 
      infoHash: this.infoHash,
      trackers: this.parsed.trackers.length,
      sequential: this.sequential
    });

    // In a full environment, librqbit or WebTorrent node engine connects to peers.
    // Here we simulate the progress events for the UI telemetry and zero-merge file writing.
    return {
      status: 'INITIALIZED',
      infoHash: this.infoHash,
      displayName: this.displayName,
      destinationDir: this.destinationDir
    };
  }

  abort() {
    this.isAborted = true;
    this.emit('status', { state: 'ABORTED' });
  }
}
