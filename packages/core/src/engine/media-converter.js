import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FolderCategorizer } from './folder-categorizer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class MediaConverter {
  static findFfmpeg() {
    const candidates = [
      process.resourcesPath ? path.join(process.resourcesPath, 'bin', 'ffmpeg.exe') : '',
      path.resolve(__dirname, '../../bin/ffmpeg.exe'),
      path.resolve(__dirname, '../bin/ffmpeg.exe'),
      path.resolve(__dirname, 'bin/ffmpeg.exe')
    ].filter(Boolean);
    return candidates.find(p => fs.existsSync(p)) || candidates[0];
  }

  static _runFfmpeg(bin, args) {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe']
      });
      let stderr = '';
      child.stderr.on('data', chunk => {
        stderr += chunk.toString();
        if (stderr.length > 4000) stderr = stderr.slice(-3000);
      });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stderr }));
    });
  }

  /**
   * Losslessly remuxes an MPEG-TS (.ts) file into .mp4 using bundled FFmpeg,
   * automatically falling back to transcode only if the stream codec is incompatible with MP4.
   */
  static async remuxTsToMp4(inputPath, outputPath = null, { deleteOriginal = false } = {}) {
    if (!inputPath || !fs.existsSync(inputPath)) {
      throw new Error(`Input file not found: ${inputPath}`);
    }

    const bin = this.findFfmpeg();
    if (!fs.existsSync(bin)) {
      throw new Error(`ffmpeg.exe not found at ${bin}`);
    }

    const dir = path.dirname(inputPath);
    const baseName = path.basename(inputPath, path.extname(inputPath)) || `video_${Date.now()}`;
    const targetRaw = outputPath || path.join(dir, `${baseName}.mp4`);
    const finalOutput = FolderCategorizer.ensureUniquePath(targetRaw);

    // Strategy 1: Lossless stream copy + AAC ADTS bitstream filter (fastest, zero quality loss)
    let mode = 'remux';
    let res = await this._runFfmpeg(bin, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputPath,
      '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart',
      finalOutput
    ]);

    // Strategy 1b: Lossless copy without AAC bitstream filter (for MP3/AC3 audio or video-only TS)
    if (res.code !== 0 || !fs.existsSync(finalOutput) || fs.statSync(finalOutput).size < 256) {
      try { if (fs.existsSync(finalOutput)) fs.unlinkSync(finalOutput); } catch {}
      res = await this._runFfmpeg(bin, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', inputPath,
        '-c', 'copy', '-movflags', '+faststart',
        finalOutput
      ]);
    }

    // Strategy 2: Re-encode fallback if codecs are incompatible with MP4 container
    if (res.code !== 0 || !fs.existsSync(finalOutput) || fs.statSync(finalOutput).size < 256) {
      try { if (fs.existsSync(finalOutput)) fs.unlinkSync(finalOutput); } catch {}
      mode = 'transcode';
      res = await this._runFfmpeg(bin, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', inputPath,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
        '-c:a', 'aac', '-movflags', '+faststart',
        finalOutput
      ]);
    }

    if (res.code !== 0 || !fs.existsSync(finalOutput) || fs.statSync(finalOutput).size < 256) {
      throw new Error(`FFmpeg conversion failed: ${res.stderr.trim() || `exit code ${res.code}`}`);
    }

    const fileSize = fs.statSync(finalOutput).size;

    if (deleteOriginal && path.normalize(finalOutput) !== path.normalize(inputPath)) {
      try { fs.unlinkSync(inputPath); } catch {}
    }

    return {
      outputPath: finalOutput,
      filename: path.basename(finalOutput),
      fileSize,
      mode
    };
  }
}
