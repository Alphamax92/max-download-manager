/**
 * Shared token-bucket bandwidth limiter for DownloadTask workers.
 * Supports live reconfiguration via setLimitKbps() without restarting downloads.
 */
export class BandwidthLimiter {
  constructor(limitKbps = 0) {
    this.bytesPerSec = 0;
    this.capacity = 0;
    this.tokens = 0;
    this.lastRefill = Date.now();
    this.setLimitKbps(limitKbps);
  }

  setLimitKbps(kbps) {
    const val = Number(kbps) || 0;
    if (val <= 0) {
      this.bytesPerSec = 0;
      this.capacity = 0;
      this.tokens = 0;
    } else {
      this.bytesPerSec = val * 1024;
      this.capacity = Math.max(32768, Math.round(this.bytesPerSec * 0.25));
      this.tokens = Math.min(this.tokens || this.capacity, this.capacity);
      this.lastRefill = Date.now();
    }
  }

  async acquire(byteCount, signal = null) {
    if (this.bytesPerSec <= 0 || byteCount <= 0) return;

    let remaining = byteCount;
    while (remaining > 0 && this.bytesPerSec > 0) {
      if (signal && signal.aborted) return;

      const now = Date.now();
      const elapsedSec = (now - this.lastRefill) / 1000;
      if (elapsedSec > 0) {
        this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.bytesPerSec);
        this.lastRefill = now;
      }

      if (this.tokens >= 1) {
        const take = Math.min(remaining, this.tokens);
        this.tokens -= take;
        remaining -= take;
        if (remaining <= 0) return;
      }

      const needed = Math.min(remaining, this.capacity);
      const waitMs = Math.min(500, Math.max(10, Math.ceil((needed / this.bytesPerSec) * 1000)));
      await new Promise((resolve) => {
        let onAbort = null;
        const timer = setTimeout(() => {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          resolve();
        }, waitMs);
        if (signal) {
          onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
  }
}
