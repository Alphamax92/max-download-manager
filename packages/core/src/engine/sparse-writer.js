import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function enableNtfsSparseFlag(filePath) {
  if (process.platform !== 'win32') return false;
  try {
    await execFileAsync('fsutil', ['sparse', 'setflag', filePath, '1'], { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * High-performance direct sparse-file writer.
 * Eliminates the legacy IDM post-download 99% file merging freeze
 * by writing byte streams concurrently to their exact target offsets.
 */
export class SparseFileWriter {
  /**
   * @param {string} destinationPath
   * @param {number} totalSize
   */
  constructor(destinationPath, totalSize) {
    this.destinationPath = destinationPath;
    this.totalSize = totalSize;
    this.fileHandle = null;
    this.isOpen = false;
    this.isSparse = false;
  }

  /**
   * Pre-allocates the destination file as a fast sparse container
   */
  async initialize() {
    const dir = path.dirname(this.destinationPath);
    if (!fs.existsSync(dir)) {
      await fsp.mkdir(dir, { recursive: true });
    }

    // Open for read + write, create if not exists, truncate to 0 first
    this.fileHandle = await fsp.open(this.destinationPath, 'w+');
    this.isOpen = true;

    // Enable Windows NTFS sparse flag BEFORE truncate() so high-offset multi-connection
    // writes do not stall synchronously waiting for OS ValidDataLength zero-filling.
    if (this.totalSize > 0) {
      this.isSparse = await enableNtfsSparseFlag(this.destinationPath);
      await this.fileHandle.truncate(this.totalSize);
    }
  }

  /**
   * Dynamically expands file size (e.g. when Content-Length arrives on C0 GET response)
   */
  async ensureSize(totalSize) {
    if (!totalSize || totalSize <= 0) return;
    this.totalSize = totalSize;
    if (!this.isOpen || !this.fileHandle) return;
    if (!this.isSparse) {
      this.isSparse = await enableNtfsSparseFlag(this.destinationPath);
    }
    const stat = await this.fileHandle.stat();
    if (stat.size < totalSize) {
      await this.fileHandle.truncate(totalSize);
    }
  }

  /**
   * Reopens an existing file handle in read+write mode without truncating already written data
   */
  async reopenExisting() {
    if (this._closingPromise) {
      try { await this._closingPromise; } catch {}
    }
    if (this.isOpen && this.fileHandle) return;
    if (fs.existsSync(this.destinationPath)) {
      this.fileHandle = await fsp.open(this.destinationPath, 'r+');
      this.isOpen = true;
    } else {
      await this.initialize();
    }
  }

  /**
   * Concurrently writes a buffer chunk at an exact byte position (pwrite)
   * 
   * @param {Uint8Array|Buffer} buffer - Byte buffer received from network socket
   * @param {number} offset - Exact destination byte offset in the target file
   * @returns {Promise<number>} bytesWritten
   */
  async writeChunk(buffer, offset) {
    if (!this.isOpen || !this.fileHandle) {
      throw new Error(`File is not open for writing: ${this.destinationPath}`);
    }

    const { bytesWritten } = await this.fileHandle.write(buffer, 0, buffer.length, offset);
    return bytesWritten;
  }

  /**
   * Flushes OS disk caches and closes the file handle
   */
  async finalize() {
    if (this.isOpen && this.fileHandle) {
      await this.fileHandle.sync(); // fsync to ensure data integrity
      await this.fileHandle.close();
      this.isOpen = false;
      this.fileHandle = null;
    }
  }

  /**
   * Emergency close on cancellation or failure
   */
  async abort() {
    if (this.isOpen && this.fileHandle) {
      const fh = this.fileHandle;
      this.isOpen = false;
      this.fileHandle = null;
      this._closingPromise = (async () => {
        try {
          await fh.close();
        } catch {
          // Ignore
        }
      })();
      await this._closingPromise;
      this._closingPromise = null;
    }
  }
}
