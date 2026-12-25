import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

export class FolderCategorizer {
  static CATEGORIES = {
    Programs: ['exe', 'msi', 'bat', 'cmd', 'apk', 'appx', 'dmg', 'bin'],
    Compressed: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'img', 'tgz'],
    Video: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'ts', 'm4v'],
    Music: ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'opus'],
    Documents: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'epub', 'mobi', 'csv'],
    Torrents: ['torrent']
  };

  static customBaseDir = null;
  static categorizeEnabled = true;
  static categoryPaths = {};

  static setBaseMdmDir(dir) {
    if (dir && typeof dir === 'string' && dir.trim().length > 0) {
      this.customBaseDir = dir.trim();
    }
  }

  static setCategorizeEnabled(enabled) {
    this.categorizeEnabled = enabled !== false;
  }

  static setCategoryPaths(pathsMap) {
    this.categoryPaths = (pathsMap && typeof pathsMap === 'object') ? { ...pathsMap } : {};
  }

  static getBaseMdmDir() {
    return this.customBaseDir || path.join(os.homedir(), 'Downloads', 'MDM');
  }

  static getDirForCategory(category) {
    if (this.categoryPaths && this.categoryPaths[category]) {
      return this.categoryPaths[category];
    }
    const baseDir = this.getBaseMdmDir();
    return this.categorizeEnabled ? path.join(baseDir, category) : baseDir;
  }

  /**
   * Determine subfolder category from filename or torrent flag
   */
  static getCategoryForFile(filename, isTorrent = false) {
    if (isTorrent) return 'Torrents';
    const clean = filename ? filename.split(/[/\\]/).pop() : '';
    const ext = clean.includes('.') ? clean.split('.').pop().toLowerCase() : '';
    
    for (const [category, exts] of Object.entries(this.CATEGORIES)) {
      if (exts.includes(ext)) {
        return category;
      }
    }
    return 'General';
  }

  /**
   * Sanitizes and clamps filename length so Windows/NTFS (255-char component cap / 260 MAX_PATH)
   * never throws ENOENT on long video titles, while preserving file extensions and trailing tags.
   */
  static clampFilePath(targetPath, maxFilenameChars = 180, maxFullPathChars = 240) {
    const dir = path.dirname(targetPath);
    const rawBase = path.basename(targetPath);
    const ext = path.extname(rawBase);
    let stem = path.basename(rawBase, ext)
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/[\s.]+$/g, '')
      .trim() || 'download';

    const dirWithSepLen = dir.length + 1;
    const byFullPath = Math.max(24, maxFullPathChars - dirWithSepLen - ext.length - 6);
    const byComponent = Math.max(24, maxFilenameChars - ext.length - 6);
    const maxStemLen = Math.min(byFullPath, byComponent);

    if (stem.length > maxStemLen) {
      const tagMatch = stem.match(/(\s*\([^()]{1,16}\))$/);
      if (tagMatch && maxStemLen > tagMatch[1].length + 12) {
        const prefixLen = maxStemLen - tagMatch[1].length;
        stem = (stem.slice(0, prefixLen).replace(/[\s._-]+$/g, '').trim() || 'download') + tagMatch[1];
      } else {
        stem = stem.slice(0, maxStemLen).replace(/[\s._-]+$/g, '').trim() || 'download';
      }
    }

    return path.join(dir, `${stem}${ext}`);
  }

  /**
   * Generates the organized destination path inside MDM directory (categorized or custom category dir)
   * Automatically auto-numbers filename (1).ext if file already exists.
   */
  static getDestinationPath(filename, isTorrent = false, overrideCategory = null) {
    const category = overrideCategory || this.getCategoryForFile(filename, isTorrent);
    const catDir = this.getDirForCategory(category);
    if (!fs.existsSync(catDir)) {
      fs.mkdirSync(catDir, { recursive: true });
    }

    if (isTorrent) {
      return this.clampFilePath(path.join(catDir, filename));
    }
    return this.ensureUniquePath(path.join(catDir, filename));
  }

  static ensureUniquePath(targetPath) {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    let candidate = this.clampFilePath(targetPath);
    if (fs.existsSync(candidate)) {
      const ext = path.extname(candidate);
      const nameWithoutExt = path.basename(candidate, ext);
      let counter = 1;
      while (fs.existsSync(path.join(dir, `${nameWithoutExt} (${counter})${ext}`))) {
        counter++;
      }
      candidate = path.join(dir, `${nameWithoutExt} (${counter})${ext}`);
    }
    return candidate;
  }

  /**
   * Ensures the main MDM folder and all subfolders exist on disk
   */
  static ensureAllDirectories() {
    const base = this.getBaseMdmDir();
    const categories = ['Programs', 'Compressed', 'Video', 'Music', 'Documents', 'Torrents', 'General'];
    
    if (!fs.existsSync(base)) {
      fs.mkdirSync(base, { recursive: true });
    }

    for (const cat of categories) {
      const dir = path.join(base, cat);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
    return base;
  }
}
