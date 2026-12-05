import crypto from 'node:crypto';

/**
 * Magnet URI Parser & Bencode Helper for MDM BitTorrent Engine
 */
export class MagnetParser {
  /**
   * Parse a Magnet URI into structured BitTorrent metadata
   * @param {string} uri
   */
  static parse(uri) {
    if (!uri.startsWith('magnet:?')) {
      throw new Error('Invalid magnet link schema');
    }

    const searchParams = new URL(uri).searchParams;
    const xtList = searchParams.getAll('xt');
    let infoHash = null;

    for (const xt of xtList) {
      const match = xt.match(/urn:btih:([a-zA-Z0-9]+)/i);
      if (match) {
        const raw = match[1];
        // Handle Base32 (32 chars) vs Hex (40 chars)
        if (raw.length === 32) {
          infoHash = this.base32ToHex(raw);
        } else if (raw.length === 40) {
          infoHash = raw.toLowerCase();
        }
        break;
      }
    }

    if (!infoHash) {
      throw new Error('No valid BitTorrent InfoHash (BTIH) found in magnet link');
    }

    const displayName = searchParams.get('dn') || 'Torrent Download';
    const trackers = searchParams.getAll('tr');
    const exactLength = searchParams.get('xl') ? parseInt(searchParams.get('xl'), 10) : null;

    return {
      infoHash,
      displayName,
      trackers,
      exactLength,
      rawUri: uri
    };
  }

  /**
   * Converts Base32 encoded string to standard 40-char Hex string
   */
  static base32ToHex(base32) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const char of base32.toUpperCase()) {
      const val = alphabet.indexOf(char);
      if (val === -1) continue;
      bits += val.toString(2).padStart(5, '0');
    }

    let hex = '';
    for (let i = 0; i + 4 <= bits.length; i += 4) {
      const chunk = bits.substring(i, i + 4);
      hex += parseInt(chunk, 2).toString(16);
    }
    return hex.toLowerCase().padStart(40, '0').slice(0, 40);
  }

  /**
   * Calculates InfoHash from raw bencoded .torrent info buffer
   * @param {Buffer|Uint8Array} infoBuffer
   */
  static calculateInfoHash(infoBuffer) {
    return crypto.createHash('sha1').update(infoBuffer).digest('hex').toLowerCase();
  }
}
