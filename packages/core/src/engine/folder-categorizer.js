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
   * Generates the organized destination path inside MDM directory (categorized or custom category dir)
   * Automatically auto-numbers filename (1).ext if file already exists.
   */
  static getDestinationPath(filename, isTorrent = false, overrideCategory = null) {
    const category = overrideCategory || this.getCategoryForFile(filename, isTorrent);
    const catDir = this.getDirForCategory(category);
    if (!fs.existsSync(catDir)) {
      fs.mkdirSync(catDir, { recursive: true });
    }

    return this.ensureUniquePath(path.join(catDir, filename));
  }

  static ensureUniquePath(targetPath) {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    let candidate = targetPath;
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
