import EventEmitter from 'node:events';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FolderCategorizer } from './folder-categorizer.js';
import { MediaConverter } from './media-converter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class StreamExtractorTask extends EventEmitter {
  /**
   * @param {Object} options
   * @param {string} options.url
   * @param {string} [options.title]
   * @param {string} [options.format] - 'best', '1080p', '720p', '480p', 'audio'
   * @param {import('../ledger/database.js').DownloadLedger} options.ledger
   */
  constructor({ url, title = '', format = 'best', referrer = '', cookie = '', userAgent = '', destinationPath = '', category = '', ledger }) {
    super();
    this.url = url;
    this.title = title;
    this.format = format;
    this.referrer = referrer;
    this.cookie = cookie;
    this.userAgent = userAgent;
    this.ledger = ledger;
    this.destinationPath = destinationPath || '';
    this.category = category || (format === 'audio' ? 'Music' : 'Video');
    this.filename = destinationPath
      ? path.basename(destinationPath)
      : (title ? `${title}.${format === 'audio' ? 'mp3' : 'mp4'}` : 'video_download.mp4');
    this.isPaused = false;
    this.isQueued = false;
    this.isAborted = false;
    this._completed = false;
    this._runGen = 0;
    this.childProcess = null;
    this._hlsController = null;
    this._lastSnapshot = {
      progressPercent: 0,
      totalDownloaded: 0,
      totalSize: 0,
      totalSpeed: 0,
      etaSeconds: 0,
      activeConnections: 1,
      isCompleted: false
    };

    const possiblePaths = [
      process.resourcesPath ? path.join(process.resourcesPath, 'bin', 'yt-dlp.exe') : '',
      path.resolve(__dirname, '../../bin/yt-dlp.exe'),
      path.resolve(__dirname, '../bin/yt-dlp.exe'),
      path.resolve(__dirname, 'bin/yt-dlp.exe')
    ].filter(Boolean);
    this.ytDlpBin = possiblePaths.find(p => fs.existsSync(p)) || possiblePaths[0];

    const possibleFfmpeg = [
      process.resourcesPath ? path.join(process.resourcesPath, 'bin', 'ffmpeg.exe') : '',
      path.resolve(__dirname, '../../bin/ffmpeg.exe'),
      path.resolve(__dirname, '../bin/ffmpeg.exe'),
      path.resolve(__dirname, 'bin/ffmpeg.exe')
    ].filter(Boolean);
    this.ffmpegBin = possibleFfmpeg.find(p => fs.existsSync(p)) || possibleFfmpeg[0];
    this.stderrOutput = '';
  }

  _killChildProcessTree(proc) {
    if (!proc) return;
    const pid = proc.pid;
    try { proc.stdout?.destroy(); } catch {}
    try { proc.stderr?.destroy(); } catch {}
    if (process.platform === 'win32' && pid) {
      try {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        });
      } catch {}
    }
    try { proc.kill('SIGKILL'); } catch {}
  }

  start() {
    return new Promise(async (resolve, reject) => {
      this.isPaused = false;
      this.isQueued = false;
      const myGen = ++this._runGen;
      const isAudio = this.format === 'audio';
      this.category = this.category || (isAudio ? 'Music' : 'Video');
      const outputDir = this.destinationPath
        ? path.dirname(this.destinationPath)
        : FolderCategorizer.getDirForCategory(this.category);

      if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
      }

      const rawBase = this.destinationPath
        ? path.basename(this.destinationPath)
        : this.title;
      const cleanTitle = (rawBase && rawBase !== 'video_download')
        ? rawBase.replace(/[\\/:*?"<>|]/g, '_').replace(/\.(mp4|m4v|webm|mkv|mov|avi|ts|m3u8|mp3|m4a|aac|flac)$/i, '').trim()
        : `video_${Date.now()}`;
      
      const targetExt = isAudio ? 'mp3' : 'mp4';
      const targetFile = this.destinationPath || FolderCategorizer.ensureUniquePath(path.join(outputDir, `${cleanTitle}.${targetExt}`));
      this.destinationPath = targetFile;
      this.filename = path.basename(targetFile);

      const isDirectHls = /\.m3u8(\?.*)?$/i.test(this.url || '') && !isAudio;
      if (isDirectHls) {
        try {
          const res = await this._downloadHlsParallel(targetFile, myGen);
          return resolve(res);
        } catch (hlsFastErr) {
          if (myGen !== this._runGen || this.isPaused || this.isAborted) {
            return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
          }
          console.warn('[MDM] Native parallel HLS fell back to yt-dlp:', hlsFastErr.message);
        }
      }

      if (fs.existsSync(this.ytDlpBin)) {
        try {
          const res = await this._downloadWithYtDlp(outputDir, cleanTitle, myGen);
          return resolve(res);
        } catch (ytErr) {
          if (myGen !== this._runGen || this.isPaused || this.isAborted) {
            return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
          }
          console.warn('[MDM] yt-dlp failed, attempting native FFmpeg fallback:', ytErr.message);
          if (fs.existsSync(this.ffmpegBin)) {
            try {
              const res = await this._downloadWithFfmpeg(targetFile, myGen);
              return resolve(res);
            } catch (ffmpegErr) {
              if (myGen !== this._runGen || this.isPaused || this.isAborted) {
                return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
              }
              const combinedErr = new Error(`Download failed: ${ytErr.message}; FFmpeg fallback: ${ffmpegErr.message}`);
              this.emit('error', combinedErr);
              return reject(combinedErr);
            }
          } else {
            this.emit('error', ytErr);
            return reject(ytErr);
          }
        }
      } else if (fs.existsSync(this.ffmpegBin)) {
        try {
          const res = await this._downloadWithFfmpeg(targetFile, myGen);
          return resolve(res);
        } catch (ffmpegErr) {
          if (myGen !== this._runGen || this.isPaused || this.isAborted) {
            return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
          }
          this.emit('error', ffmpegErr);
          return reject(ffmpegErr);
        }
      } else {
        const err = new Error('No media download engine found (yt-dlp or ffmpeg missing)');
        this.emit('error', err);
        return reject(err);
      }
    });
  }

  _downloadWithYtDlp(outputDir, cleanTitle, gen = this._runGen) {
    return new Promise((resolve, reject) => {
      if (gen !== this._runGen || this.isPaused || this.isAborted) {
        return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
      }
      const isAudio = this.format === 'audio';
      const outputTemplate = cleanTitle 
        ? path.join(outputDir, `${cleanTitle}.%(ext)s`)
        : path.join(outputDir, '%(title)s [%(id)s].%(ext)s');

      const binDir = path.dirname(this.ytDlpBin);
      const args = [
        '--newline',
        '--no-colors',
        '--no-playlist',
        '--ffmpeg-location', binDir,
        '-N', '16',
        '--concurrent-fragments', '16',
        '--http-chunk-size', '10M',
        '--buffer-size', '16K',
        '--hls-use-mpegts',
        '--user-agent', this.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        '--add-header', 'Accept:*/*',
        '--add-header', 'Accept-Language:en-US,en;q=0.9',
        '--add-header', 'Sec-Ch-Ua:"Chromium";v="131", "Not_A Brand";v="24"',
        '--add-header', 'Sec-Ch-Ua-Mobile:?0',
        '--add-header', 'Sec-Ch-Ua-Platform:"Windows"',
        '-o', outputTemplate
      ];

      if (this.referrer) {
        args.push('--referer', this.referrer);
      }
      if (this.cookie) {
        args.push('--add-header', `Cookie:${this.cookie}`);
      }

      const resMatch = (this.format || '').match(/(\d+)p?/);
      const settings = this.ledger ? this.ledger.getSettings() : { autoRemuxTs: true };
      if (isAudio) {
        args.push('-x', '--audio-format', 'mp3');
      } else {
        args.push('--merge-output-format', 'mp4');
        if (settings.autoRemuxTs !== false) {
          args.push('--remux-video', 'mp4');
        }
        if (resMatch) {
          const height = parseInt(resMatch[1], 10);
          args.push('-f', `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best/b`);
        } else {
          args.push('-f', 'bestvideo+bestaudio/best/b');
        }
      }

      args.push(this.url);

      this.emit('status', { state: 'DOWNLOADING', engine: 'yt-dlp' });

      try {
        this.childProcess = spawn(this.ytDlpBin, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (err) {
        return reject(err);
      }

      this.stderrOutput = '';
      const child = this.childProcess;
      child.stdout.on('data', (chunk) => {
        if (gen !== this._runGen || this.isPaused || this.isAborted) return;
        const text = chunk.toString();
        const lines = text.split(/\r?\n/);
        for (const line of lines) {
          this._parseYtDlpOutput(line);
        }
      });

      child.stderr.on('data', (chunk) => {
        if (gen !== this._runGen || this.isPaused || this.isAborted) return;
        const text = chunk.toString();
        this.stderrOutput += text;
        if (this.stderrOutput.length > 4000) {
          this.stderrOutput = this.stderrOutput.slice(-3000);
        }
      });

      child.on('close', async (code) => {
        if (this.childProcess === child) this.childProcess = null;
        if (gen !== this._runGen || this.isAborted || this.isPaused) {
          return resolve({ status: this.isPaused ? 'PAUSED' : 'ABORTED' });
        }

        let fileSucceeded = false;
        if (this.destinationPath && fs.existsSync(this.destinationPath)) {
          try {
            if (fs.statSync(this.destinationPath).size > 50 * 1024) fileSucceeded = true;
          } catch {}
        }

        if (code === 0 || fileSucceeded) {
          await this._finalizeDownload();
          resolve({ status: 'COMPLETED', destinationPath: this.destinationPath });
        } else {
          const errDetail = this.stderrOutput.split(/\r?\n/).filter(Boolean).slice(-3).join(' ') || `Exit code ${code}`;
          reject(new Error(errDetail));
        }
      });

      child.on('error', reject);
    });
  }

  async _downloadHlsParallel(targetFile, gen = this._runGen) {
    if (gen !== this._runGen || this.isPaused || this.isAborted) {
      return { status: this.isAborted ? 'ABORTED' : 'PAUSED' };
    }
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': '*/*'
    };
    if (this.referrer) headers['Referer'] = this.referrer;

    const controller = new AbortController();
    this._hlsController = controller;
    const combineSignal = (timeoutMs) => AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);

    try {
      let playlistUrl = this.url;
      let plRes = await fetch(playlistUrl, { headers, redirect: 'follow', signal: combineSignal(10000) });
      if (!plRes.ok) throw new Error(`HTTP ${plRes.status} loading HLS playlist`);
      playlistUrl = plRes.url || playlistUrl;
      let plText = await plRes.text();

      // If master playlist, select best matching variant by requested resolution (or highest bandwidth)
      if (plText.includes('#EXT-X-STREAM-INF')) {
        const lines = plText.split(/\r?\n/);
        const variants = [];
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
            const next = (lines[i + 1] || '').trim();
            if (next && !next.startsWith('#')) {
              const resMatch = lines[i].match(/RESOLUTION=\d+x(\d+)/i);
              const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/i);
              variants.push({
                url: new URL(next, playlistUrl).href,
                height: resMatch ? parseInt(resMatch[1], 10) : 0,
                bw: bwMatch ? parseInt(bwMatch[1], 10) : 0
              });
            }
          }
        }
        if (variants.length === 0) throw new Error('Empty master playlist');
        const reqRes = (this.format || '').match(/(\d+)p?/);
        let chosen = null;
        if (reqRes) {
          const targetH = parseInt(reqRes[1], 10);
          chosen = variants.filter(v => v.height > 0 && v.height <= targetH).sort((a, b) => b.height - a.height || b.bw - a.bw)[0];
        }
        if (!chosen) chosen = variants.sort((a, b) => b.height - a.height || b.bw - a.bw)[0];
        playlistUrl = chosen.url;
        plRes = await fetch(playlistUrl, { headers, redirect: 'follow', signal: combineSignal(10000) });
        if (!plRes.ok) throw new Error(`HTTP ${plRes.status} loading HLS variant`);
        playlistUrl = plRes.url || playlistUrl;
        plText = await plRes.text();
      }

      // Encrypted or fMP4 init-map streams delegate cleanly to yt-dlp / FFmpeg
      if (plText.includes('#EXT-X-KEY') || plText.includes('#EXT-X-MAP')) {
        throw new Error('Encrypted/fMP4 HLS requires yt-dlp');
      }

      const segUrls = [];
      for (const rawLine of plText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        segUrls.push(new URL(line, playlistUrl).href);
      }
      if (segUrls.length === 0) throw new Error('No segments in HLS playlist');

      this.emit('status', { state: 'DOWNLOADING', engine: 'hls-parallel' });
      const tmpTsPath = targetFile.toLowerCase().endsWith('.ts')
        ? targetFile
        : `${targetFile}.part.ts`;
      const fh = await fsp.open(tmpTsPath, 'w');

      const concurrency = Math.min(12, segUrls.length);
      const buffers = new Map();
      let nextToFetch = 0;
      let nextToWrite = 0;
      let completedSegs = 0;
      let totalDownloaded = 0;
      const startedAt = Date.now();
      let flushPromise = Promise.resolve();

      const drainOrdered = () => {
        flushPromise = flushPromise.then(async () => {
          while (buffers.has(nextToWrite)) {
            if (gen !== this._runGen || this.isPaused || this.isAborted) return;
            const buf = buffers.get(nextToWrite);
            buffers.delete(nextToWrite);
            await fh.write(buf);
            nextToWrite++;
          }
        });
        return flushPromise;
      };

      const fetchSeg = async () => {
        while (true) {
          if (gen !== this._runGen || this.isPaused || this.isAborted) return;
          const idx = nextToFetch++;
          if (idx >= segUrls.length) return;

          // Keep bounded memory ahead of sequential disk writer (max ~24 buffered segments)
          while ((idx - nextToWrite) >= concurrency * 2) {
            if (gen !== this._runGen || this.isPaused || this.isAborted) return;
            await new Promise(res => setTimeout(res, 20));
          }

          let segBuf = null;
          let lastErr = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const r = await fetch(segUrls[idx], { headers, redirect: 'follow', signal: combineSignal(20000) });
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              segBuf = Buffer.from(await r.arrayBuffer());
              break;
            } catch (e) {
              lastErr = e;
              if (gen !== this._runGen || this.isPaused || this.isAborted) return;
              await new Promise(res => setTimeout(res, 250 * (attempt + 1)));
            }
          }
          if (!segBuf) throw lastErr || new Error(`Segment ${idx} failed`);

          buffers.set(idx, segBuf);
          completedSegs++;
          totalDownloaded += segBuf.length;

          const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
          const totalSpeed = Math.round(totalDownloaded / elapsedSec);
          const pct = Math.min(99.5, Math.round((completedSegs / segUrls.length) * 1000) / 10);
          const estTotal = Math.round((totalDownloaded / Math.max(1, completedSegs)) * segUrls.length);
          const etaSeconds = totalSpeed > 0 ? Math.max(0, Math.ceil((estTotal - totalDownloaded) / totalSpeed)) : 0;

          this._lastSnapshot = {
            progressPercent: pct,
            totalDownloaded,
            totalSize: estTotal,
            totalSpeed,
            etaSeconds,
            activeConnections: concurrency,
            isCompleted: false
          };
          this.emit('progress', this._lastSnapshot);
          await drainOrdered();
        }
      };

      try {
        await Promise.all(Array.from({ length: concurrency }, () => fetchSeg()));
        await drainOrdered();
      } finally {
        try { await fh.close(); } catch {}
      }

      if (gen !== this._runGen || this.isPaused || this.isAborted) {
        return { status: this.isAborted ? 'ABORTED' : 'PAUSED' };
      }

      const settings = this.ledger ? this.ledger.getSettings() : { autoRemuxTs: true };
      if (!targetFile.toLowerCase().endsWith('.ts') && settings.autoRemuxTs !== false && fs.existsSync(this.ffmpegBin)) {
        const res = await MediaConverter.remuxTsToMp4(tmpTsPath, targetFile, { deleteOriginal: true });
        this.destinationPath = res.outputPath;
        this.filename = res.filename;
      } else if (tmpTsPath !== targetFile) {
        fs.renameSync(tmpTsPath, targetFile);
        this.destinationPath = targetFile;
        this.filename = path.basename(targetFile);
      }

      await this._finalizeDownload();
      return { status: 'COMPLETED', destinationPath: this.destinationPath };
    } finally {
      if (this._hlsController === controller) this._hlsController = null;
    }
  }

  _downloadWithFfmpeg(destinationPath, gen = this._runGen) {
    return new Promise((resolve, reject) => {
      if (gen !== this._runGen || this.isPaused || this.isAborted) {
        return resolve({ status: this.isAborted ? 'ABORTED' : 'PAUSED' });
      }
      if (!fs.existsSync(this.ffmpegBin)) {
        return reject(new Error('ffmpeg binary not found'));
      }

      const headers = [
        'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept: */*',
        'Accept-Language: en-US,en;q=0.9'
      ];
      if (this.referrer) {
        headers.push(`Referer: ${this.referrer}`);
      }

      const args = [
        '-hide_banner',
        '-loglevel', 'info',
        '-headers', headers.join('\r\n') + '\r\n',
        '-i', this.url,
        '-c', 'copy',
        '-bsf:a', 'aac_adtstoasc',
        '-y',
        destinationPath
      ];

      this.emit('status', { state: 'DOWNLOADING', engine: 'ffmpeg' });

      try {
        this.childProcess = spawn(this.ffmpegBin, args, {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe']
        });
      } catch (err) {
        return reject(err);
      }

      let lastBytes = 0;
      let lastTime = Date.now();
      let ffmpegStderr = '';
      const child = this.childProcess;

      child.stderr.on('data', (chunk) => {
        if (gen !== this._runGen || this.isPaused || this.isAborted) return;
        const text = chunk.toString();
        ffmpegStderr += text;
        if (ffmpegStderr.length > 4000) ffmpegStderr = ffmpegStderr.slice(-3000);

        const sizeMatch = text.match(/size=\s*(\d+)\s*kB/i);
        const timeMatch = text.match(/time=\s*(\d+):(\d+):([\d\.]+)/i);
        const bitrateMatch = text.match(/bitrate=\s*([\d\.]+)\s*kbits\/s/i);

        let totalDownloaded = this._lastSnapshot.totalDownloaded || 0;
        if (sizeMatch) {
          totalDownloaded = parseInt(sizeMatch[1], 10) * 1024;
        }

        const now = Date.now();
        const elapsed = (now - lastTime) / 1000;
        let totalSpeed = this._lastSnapshot.totalSpeed || 0;
        if (elapsed >= 0.5) {
          const delta = totalDownloaded - lastBytes;
          if (delta > 0) {
            totalSpeed = Math.round(delta / elapsed);
          } else if (bitrateMatch) {
            totalSpeed = Math.round((parseFloat(bitrateMatch[1]) * 1000) / 8);
          }
          lastBytes = totalDownloaded;
          lastTime = now;
        }

        let progressPercent = this._lastSnapshot.progressPercent || 0;
        if (timeMatch) {
          const hours = parseInt(timeMatch[1], 10);
          const mins = parseInt(timeMatch[2], 10);
          const secs = parseFloat(timeMatch[3]);
          const currentSec = hours * 3600 + mins * 60 + secs;
          if (this.duration && this.duration > 0) {
            progressPercent = Math.min(99.5, Math.round((currentSec / this.duration) * 1000) / 10);
          } else {
            progressPercent = Math.min(99, Math.max(progressPercent, Math.round(Math.log10(totalDownloaded + 1) * 12)));
          }
        }

        this._lastSnapshot = {
          progressPercent,
          totalDownloaded,
          totalSize: this.duration ? Math.round((totalDownloaded / (progressPercent || 1)) * 100) : totalDownloaded,
          totalSpeed,
          etaSeconds: 0,
          activeConnections: 1,
          isCompleted: false
        };
        this.emit('progress', this._lastSnapshot);
      });

      child.on('close', async (code) => {
        if (this.childProcess === child) this.childProcess = null;
        if (gen !== this._runGen || this.isAborted || this.isPaused) {
          return resolve({ status: this.isPaused ? 'PAUSED' : 'ABORTED' });
        }

        let fileSucceeded = false;
        if (fs.existsSync(destinationPath)) {
          try {
            if (fs.statSync(destinationPath).size > 20 * 1024) fileSucceeded = true;
          } catch {}
        }

        if (code === 0 || fileSucceeded) {
          this.destinationPath = destinationPath;
          this.filename = path.basename(destinationPath);
          await this._finalizeDownload();
          resolve({ status: 'COMPLETED', destinationPath: this.destinationPath });
        } else {
          const errDetail = ffmpegStderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' ') || `FFmpeg exit code ${code}`;
          reject(new Error(errDetail));
        }
      });

      child.on('error', reject);
    });
  }

  _parseYtDlpOutput(line) {
    if (!line) return;
    try {
      const cleanLine = line.trim();

      // Detect destination path
      // [download] Destination: C:\Users\...\video.mp4
      if (cleanLine.includes('[download] Destination:')) {
        const match = cleanLine.match(/\[download\] Destination:\s+(.+)$/);
        if (match && match[1]) {
          this.destinationPath = match[1].trim();
          this.filename = path.basename(this.destinationPath);
        }
      }

      // Detect Already downloaded
      if (cleanLine.includes('has already been downloaded')) {
        const match = cleanLine.match(/\[download\]\s+(.+?)\s+has already been downloaded/);
        if (match && match[1]) {
          this.destinationPath = match[1].trim();
          this.filename = path.basename(this.destinationPath);
        }
      }

      if (cleanLine.includes('[Merger] Merging formats into')) {
        const match = cleanLine.match(/\[Merger\]\s+Merging formats into\s+"?(.+?)"?$/);
        if (match && match[1]) {
          this.destinationPath = match[1].trim().replace(/^"/, '').replace(/"$/, '');
          this.filename = path.basename(this.destinationPath);
        }
      }

      if (cleanLine.includes('[VideoRemuxer]') && cleanLine.includes('Destination:')) {
        const match = cleanLine.match(/Destination:\s+"?(.+?)"?$/);
        if (match && match[1]) {
          this.destinationPath = match[1].trim().replace(/^"/, '').replace(/"$/, '');
          this.filename = path.basename(this.destinationPath);
        }
      }

      if (cleanLine.includes('[ExtractAudio] Destination:')) {
        const match = cleanLine.match(/\[ExtractAudio\]\s+Destination:\s+"?(.+?)"?$/);
        if (match && match[1]) {
          this.destinationPath = match[1].trim().replace(/^"/, '').replace(/"$/, '');
          this.filename = path.basename(this.destinationPath);
        }
      }

    // Comprehensive download progress regex for standard, HLS, and fragmented streams
    if (cleanLine.startsWith('[download]')) {
      let pct = null;
      const pctMatch = cleanLine.match(/\[download\]\s+([\d\.]+)%/);
      if (pctMatch) pct = parseFloat(pctMatch[1]);

      const fragMatch = cleanLine.match(/\(frag\s+(\d+)\/(\d+)\)/i);
      if (fragMatch) {
        const cur = parseInt(fragMatch[1], 10);
        const tot = parseInt(fragMatch[2], 10);
        if (tot > 0) {
          const fragPct = Math.round((cur / tot) * 1000) / 10;
          if (pct === null || pct === 0 || fragPct > pct) {
            pct = fragPct;
          }
        }
      }

      const sizeMatch = cleanLine.match(/of\s+~?\s*([\d\.]+)\s*(KiB|MiB|GiB|B)/i);
      let totalSize = this._lastSnapshot.totalSize || 0;
      if (sizeMatch) {
        totalSize = this._toByteMultiplier(parseFloat(sizeMatch[1]), sizeMatch[2]);
      }

      let totalSpeed = this._lastSnapshot.totalSpeed || 0;
      const speedMatch = cleanLine.match(/at\s+~?\s*([\d\.]+)\s*(KiB|MiB|GiB|B)\/s/i);
      if (speedMatch) {
        totalSpeed = this._toByteMultiplier(parseFloat(speedMatch[1]), speedMatch[2]);
      }

      let etaSeconds = 0;
      const etaMatch = cleanLine.match(/ETA\s+(\d+:\d+(?::\d+)?)/i);
      if (etaMatch) {
        const parts = etaMatch[1].split(':').map(Number);
        if (parts.length === 2) etaSeconds = parts[0] * 60 + parts[1];
        else if (parts.length === 3) etaSeconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
      } else if (totalSpeed > 0 && totalSize > 0 && pct !== null) {
        const remaining = totalSize * (1 - (pct / 100));
        etaSeconds = Math.max(0, Math.ceil(remaining / totalSpeed));
      }

      if (pct !== null) {
        const totalDownloaded = totalSize > 0 ? Math.round((pct / 100) * totalSize) : 0;
        this._lastSnapshot = {
          progressPercent: Math.min(100, Math.max(0, pct)),
          totalDownloaded,
          totalSize,
          totalSpeed,
          etaSeconds,
          activeConnections: 8,
          isCompleted: pct >= 100
        };
        this.emit('progress', this._lastSnapshot);
      }
    }
    } catch (err) {
      // Ignore parsing errors for non-standard lines
    }
  }

  _toByteMultiplier(val, unit) {
    if (unit === 'KiB') return Math.round(val * 1024);
    if (unit === 'MiB') return Math.round(val * 1024 * 1024);
    if (unit === 'GiB') return Math.round(val * 1024 * 1024 * 1024);
    return Math.round(val);
  }

  async _finalizeDownload() {
    if (this._completed || this.isPaused || this.isAborted) return;
    this._completed = true;

    const outputDir = this.destinationPath
      ? path.dirname(this.destinationPath)
      : FolderCategorizer.getDirForCategory(this.category || 'Video');

    if (!this.destinationPath || !fs.existsSync(this.destinationPath)) {
      try {
        const files = fs.readdirSync(outputDir)
          .map(f => ({ name: f, full: path.join(outputDir, f), stat: fs.statSync(path.join(outputDir, f)) }))
          .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
        if (files.length > 0 && (Date.now() - files[0].stat.mtimeMs < 60000)) {
          this.destinationPath = files[0].full;
          this.filename = files[0].name;
        }
      } catch {}
    }

    const settings = this.ledger ? this.ledger.getSettings() : { autoRemuxTs: true };
    if (this.destinationPath && fs.existsSync(this.destinationPath) && this.destinationPath.toLowerCase().endsWith('.ts') && settings.autoRemuxTs !== false) {
      try {
        const conv = await MediaConverter.remuxTsToMp4(this.destinationPath, null, { deleteOriginal: true });
        this.destinationPath = conv.outputPath;
        this.filename = conv.filename;
      } catch (convErr) {
        console.warn('[MDM] Stream auto-remux TS->MP4 skipped:', convErr.message);
      }
    }

    let finalSize = 0;
    if (this.destinationPath && fs.existsSync(this.destinationPath)) {
      try {
        finalSize = fs.statSync(this.destinationPath).size;
      } catch {}
    }

    if (this.ledger) {
      this.ledger.recordDownload({
        url: this.url,
        filename: this.filename,
        filePath: this.destinationPath,
        fileSize: finalSize || this._lastSnapshot.totalSize || 0,
        status: 'completed'
      });
    }

    this._lastSnapshot.isCompleted = true;
    this._lastSnapshot.progressPercent = 100;
    this.emit('completed', {
      destinationPath: this.destinationPath,
      totalSize: finalSize
    });
  }

  pause() {
    if (this._completed) return;
    this.isPaused = true;
    this.isQueued = false;
    this._runGen++;
    if (this._lastSnapshot) {
      this._lastSnapshot.totalSpeed = 0;
      this._lastSnapshot.etaSeconds = 0;
      this._lastSnapshot.activeConnections = 0;
    }
    const proc = this.childProcess;
    this.childProcess = null;
    this._killChildProcessTree(proc);
    if (this._hlsController) {
      try { this._hlsController.abort(); } catch {}
      this._hlsController = null;
    }
    this.emit('status', { state: 'PAUSED' });
  }

  queuePaused({ status = 'paused' } = {}) {
    this.isPaused = true;
    this.isQueued = status === 'queued';
    this.emit('status', { state: this.isQueued ? 'QUEUED' : 'PAUSED' });
  }

  async refreshUrl(newUrl, autoResume = true, newReferrer = null) {
    if (!newUrl || this._completed) return;
    this.url = newUrl.trim();
    if (newReferrer) this.referrer = newReferrer;
    this.isError = false;
    this.errorMessage = '';
    if (autoResume) {
      this.isPaused = true;
      this.resume();
    }
  }

  resume() {
    if ((!this.isPaused && !this.isError && !this.isQueued) || this._completed || this.isAborted) return;
    this.isPaused = false;
    this.isQueued = false;
    this.isError = false;
    this.errorMessage = '';
    this.start().catch((err) => {
      this.isError = true;
      this.errorMessage = err.message;
      this.emit('error', err);
    });
  }

  abort() {
    this.isAborted = true;
    this.isQueued = false;
    this._runGen++;
    const proc = this.childProcess;
    this.childProcess = null;
    this._killChildProcessTree(proc);
    if (this._hlsController) {
      try { this._hlsController.abort(); } catch {}
      this._hlsController = null;
    }
    this.emit('status', { state: 'ABORTED' });
  }

  /**
   * Fast query for real available video formats & resolutions via yt-dlp
   * @param {string} url
   */
  static async getAvailableFormats(url) {
    const possiblePaths = [
      process.resourcesPath ? path.join(process.resourcesPath, 'bin', 'yt-dlp.exe') : '',
      path.resolve(__dirname, '../../bin/yt-dlp.exe'),
      path.resolve(__dirname, '../bin/yt-dlp.exe'),
      path.resolve(__dirname, 'bin/yt-dlp.exe')
    ].filter(Boolean);
    const bin = possiblePaths.find(p => fs.existsSync(p));
    if (!bin) return null;

    return new Promise((resolve) => {
      const child = spawn(bin, [
        '-J',
        '--no-playlist',
        '--skip-download',
        '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        '--add-header', 'Accept:*/*',
        url
      ], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let jsonStr = '';
      child.stdout.on('data', chunk => { jsonStr += chunk.toString(); });
      child.stderr.on('data', () => {});

      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve(null);
      }, 7000);

      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0 || !jsonStr) return resolve(null);
        try {
          const info = JSON.parse(jsonStr);
          const rawFormats = info.formats || [];
          
          // Group by clean resolution
          const resMap = new Map();
          for (const f of rawFormats) {
            if (f.vcodec && f.vcodec !== 'none') {
              const h = f.height;
              if (h && (!resMap.has(h) || (f.tbr || 0) > (resMap.get(h).tbr || 0))) {
                resMap.set(h, f);
              }
            }
          }

          const heights = Array.from(resMap.keys()).sort((a, b) => b - a);
          const items = [];

          for (const h of heights) {
            const f = resMap.get(h);
            const ext = f.ext || 'mp4';
            const sizeBytes = f.filesize || f.filesize_approx || 0;
            const sizeStr = sizeBytes > 0 ? `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB` : '';
            let qualityLabel = `${h}p`;
            if (h >= 2160) qualityLabel = '4K (2160p)';
            else if (h >= 1440) qualityLabel = '2K (1440p)';
            else if (h >= 1080) qualityLabel = '1080p Full HD';
            else if (h >= 720) qualityLabel = '720p HD';
            else if (h >= 480) qualityLabel = '480p SD';

            items.push({
              format: `${h}p`,
              label: `${qualityLabel} • ${ext.toUpperCase()}${sizeStr ? ` (${sizeStr})` : ''}`,
              ext,
              height: h,
              sizeStr
            });
          }

          // Audio option
          items.push({
            format: 'audio',
            label: '🎵 Download Audio (MP3)',
            ext: 'mp3',
            height: 0,
            sizeStr: ''
          });

          resolve({
            title: info.title || '',
            duration: info.duration || 0,
            formats: items
          });
        } catch {
          resolve(null);
        }
      });

      child.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
  }
}
