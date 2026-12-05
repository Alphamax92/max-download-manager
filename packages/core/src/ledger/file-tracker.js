import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export class FileTracker {
  /**
   * Checks the physical existence and status of a previously downloaded file.
   * Handles cases where the file was moved to common directories or deleted.
   * 
   * @param {Object} record - Database download record
   * @returns {Object} status
   */
  static verifyFileStatus(record) {
    const originalPath = record.file_path;

    // 1. Check if file is still at its recorded path
    if (fs.existsSync(originalPath)) {
      try {
        const stat = fs.statSync(originalPath);
        return {
          status: 'ACTIVE_EXISTS',
          currentPath: originalPath,
          moved: false,
          originalPath,
          sizeOnDisk: stat.size,
          downloadDate: new Date(record.created_at).toISOString(),
          record
        };
      } catch {
        // Fall through
      }
    }

    // 2. If missing from original path, check if it was moved to common user folders
    const basename = record.filename || path.basename(originalPath);
    const searchDirs = [
      path.join(os.homedir(), 'Downloads'),
      path.join(os.homedir(), 'Desktop'),
      path.join(os.homedir(), 'Documents'),
      path.join(os.homedir(), 'Videos'),
      path.join(os.homedir(), 'Music'),
      path.dirname(originalPath),
    ];

    for (const dir of searchDirs) {
      if (!fs.existsSync(dir)) continue;
      const candidate = path.join(dir, basename);
      if (candidate !== originalPath && fs.existsSync(candidate)) {
        try {
          const stat = fs.statSync(candidate);
          // If size matches, it's very high probability the same file moved by the user
          if (stat.size === record.file_size) {
            return {
              status: 'ACTIVE_MOVED',
              currentPath: candidate,
              moved: true,
              originalPath,
              sizeOnDisk: stat.size,
              downloadDate: new Date(record.created_at).toISOString(),
              record
            };
          }
        } catch {
          // Continue searching
        }
      }
    }

    // 3. File is no longer on disk (historical deletion)
    return {
      status: 'HISTORICAL_DELETED',
      currentPath: null,
      moved: false,
      originalPath,
      downloadDate: new Date(record.created_at).toISOString(),
      record
    };
  }

  /**
   * Generates a persistent OS identifier for a newly written file
   */
  static getFileIdentifier(filePath) {
    try {
      const stat = fs.statSync(filePath);
      return {
        ino: stat.ino?.toString() || null,
        dev: stat.dev?.toString() || null,
      };
    } catch {
      return { ino: null, dev: null };
    }
  }
}
