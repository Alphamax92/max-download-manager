import { DownloadLedger } from '../ledger/database.js';
import { PreflightInspector } from '../ledger/preflight.js';
import { DownloadTask } from '../engine/http-client.js';
import { TorrentTask } from '../torrent/torrent-client.js';
import os from 'node:os';
import path from 'node:path';

const ledger = new DownloadLedger();
const preflight = new PreflightInspector(ledger);

/**
 * Sends a length-prefixed JSON message back to Chrome via stdout
 */
function sendNativeMessage(msg) {
  const jsonStr = JSON.stringify(msg);
  const buffer = Buffer.from(jsonStr, 'utf-8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(buffer.length, 0);

  process.stdout.write(lenBuf);
  process.stdout.write(buffer);
}

/**
 * Reads length-prefixed JSON messages from stdin
 */
let inputBuffer = Buffer.alloc(0);

process.stdin.on('data', async (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);

  while (inputBuffer.length >= 4) {
    const msgLen = inputBuffer.readUInt32LE(0);
    if (inputBuffer.length < 4 + msgLen) {
      // Wait for complete message
      break;
    }

    const msgData = inputBuffer.subarray(4, 4 + msgLen);
    inputBuffer = inputBuffer.subarray(4 + msgLen);

    try {
      const msg = JSON.parse(msgData.toString('utf-8'));
      await handleMessage(msg);
    } catch (err) {
      sendNativeMessage({ error: err.message });
    }
  }
});

async function handleMessage(msg) {
  const { type, payload } = msg;

  if (type === 'PING') {
    return sendNativeMessage({ type: 'PONG', timestamp: Date.now() });
  }

  if (type === 'CHECK_DUPLICATE') {
    const probe = await preflight.probe(payload.target, payload.options || {});
    return sendNativeMessage({ type: 'DUPLICATE_RESULT', probe });
  }

  if (type === 'CAPTURE_DOWNLOAD') {
    const defaultDir = path.join(os.homedir(), 'Downloads');
    const dest = payload.destinationPath || path.join(defaultDir, payload.filename || 'download.bin');

    const task = new DownloadTask({
      url: payload.url,
      destinationPath: dest,
      ledger,
      preflight,
      maxConnections: payload.connections || 8,
      headers: payload.headers || {}
    });

    task.start(payload.force === true).catch(() => {});
    return sendNativeMessage({ type: 'DOWNLOAD_STARTED', destinationPath: dest });
  }

  if (type === 'CAPTURE_MAGNET') {
    const defaultDir = path.join(os.homedir(), 'Downloads');
    const task = new TorrentTask({
      magnetUri: payload.magnetUri,
      destinationDir: payload.destinationDir || defaultDir,
      ledger
    });

    const result = await task.start(payload.force === true);
    return sendNativeMessage({ type: 'MAGNET_RESULT', result });
  }

  sendNativeMessage({ error: `Unknown message type: ${type}` });
}
