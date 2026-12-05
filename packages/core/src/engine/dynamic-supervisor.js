import EventEmitter from 'node:events';

/**
 * IDM-Style Dynamic Segmentation Supervisor.
 * Continuously balances active threads by splitting the largest unfinished segment
 * whenever an idle connection is available.
 */
export class DynamicSupervisor extends EventEmitter {
  /**
   * @param {Object} options
   * @param {number} options.totalSize - Total file size in bytes
   * @param {number} [options.maxConnections=8] - Target concurrent connections (1-32)
   * @param {number} [options.minSplitThreshold=524288] - 512 KB threshold to justify splitting
   */
  constructor({ totalSize, maxConnections = 8, minSplitThreshold = 524288, initialSegments = null }) {
    super();
    this.totalSize = totalSize;
    this.maxConnections = maxConnections;
    this.minSplitThreshold = minSplitThreshold;
    this.segments = [];
    this.nextSegmentId = 0;
    this.isCompleted = false;

    // Real-time instantaneous speed & telemetry tracking
    this.lastBytesLogged = 0;
    this.lastSpeedCheck = Date.now();
    this.currentSpeed = 0;
    this._lastProgressEmit = 0;

    if (Array.isArray(initialSegments) && initialSegments.length > 0) {
      let maxId = -1;
      for (const s of initialSegments) {
        if (s.id > maxId) maxId = s.id;
        this.segments.push({
          id: s.id,
          startOffset: s.startOffset,
          currentOffset: s.currentOffset,
          endOffset: s.endOffset,
          isActive: false,
          speed: 0,
          lastBytes: s.currentOffset,
          lastTimestamp: Date.now()
        });
      }
      this.nextSegmentId = maxId + 1;
      const initialDownloaded = this.segments.reduce((acc, s) => {
        const dl = Math.min(s.currentOffset, s.endOffset + 1) - s.startOffset;
        return acc + Math.max(0, dl);
      }, 0);
      this.lastBytesLogged = initialDownloaded;
    } else {
      // Initialize with first segment covering the entire file
      this.segments.push({
        id: this.nextSegmentId++,
        startOffset: 0,
        currentOffset: 0,
        endOffset: totalSize > 0 ? totalSize - 1 : 0,
        isActive: false,
        speed: 0,
        lastBytes: 0,
        lastTimestamp: Date.now()
      });
    }
  }

  serializeSegments() {
    return this.segments.map(s => ({
      id: s.id,
      startOffset: s.startOffset,
      currentOffset: s.currentOffset,
      endOffset: s.endOffset
    }));
  }

  /**
   * Resets active flags for all unfinished segments upon pause/resume
   */
  resetActiveFlags() {
    for (const seg of this.segments) {
      if (seg.currentOffset <= seg.endOffset) {
        seg.isActive = false;
        seg.speed = 0;
      }
    }
    this.emit('segmentsUpdated', this.getSnapshot());
  }

  /**
   * Called by an idle worker thread requesting a work segment.
   * If available, it assigns an unstarted segment or dynamically splits the largest active one.
   * 
   * @returns {Object|null} Segment to download
   */
  requestWorkOrSplit() {
    if (this.isCompleted) return null;

    // 1. Check if all segments are already done
    const allDone = this.segments.length > 0 && this.segments.every(s => s.currentOffset > s.endOffset);
    if (allDone) {
      this.isCompleted = true;
      this.emit('completed', { totalSize: this.totalSize });
      return null;
    }

    // 2. Check if there is an inactive segment not yet finished
    const pending = this.segments.find(s => !s.isActive && s.currentOffset <= s.endOffset);
    if (pending) {
      pending.isActive = true;
      this.emit('segmentsUpdated', this.getSnapshot());
      return pending;
    }

    // 3. Check if we have room for more connections
    const activeCount = this.segments.filter(s => s.isActive).length;
    if (activeCount >= this.maxConnections) {
      return null;
    }

    // 4. Find the active segment with the largest remaining byte distance
    let largestSegment = null;
    let maxRemaining = 0;

    for (const seg of this.segments) {
      if (!seg.isActive) continue;
      const remaining = (seg.endOffset + 1) - seg.currentOffset;
      if (remaining > this.minSplitThreshold && remaining > maxRemaining) {
        maxRemaining = remaining;
        largestSegment = seg;
      }
    }

    if (!largestSegment) {
      return null; // Not enough remaining bytes to justify split
    }

    // 5. Split largest segment at the midpoint
    const originalEnd = largestSegment.endOffset;
    const midpoint = largestSegment.currentOffset + Math.floor(maxRemaining / 2);

    if (midpoint <= largestSegment.currentOffset || midpoint >= originalEnd) {
      return null;
    }

    // Truncate the parent segment
    largestSegment.endOffset = midpoint;

    // Create the new child segment for the idle worker
    const newSegment = {
      id: this.nextSegmentId++,
      startOffset: midpoint + 1,
      currentOffset: midpoint + 1,
      endOffset: originalEnd,
      isActive: true,
      speed: 0,
      lastBytes: 0,
      lastTimestamp: Date.now()
    };

    this.segments.push(newSegment);
    this.emit('segmentsUpdated', this.getSnapshot());
    this.emit('dynamicSplit', { parentId: largestSegment.id, newSegmentId: newSegment.id, midpoint });

    return newSegment;
  }

  /**
   * Called when a worker receives bytes from the network
   */
  recordProgress(segmentId, bytesReceived) {
    const seg = this.segments.find(s => s.id === segmentId);
    if (!seg) return;

    seg.currentOffset += bytesReceived;
    if (seg.endOffset > 0 && seg.currentOffset > seg.endOffset + 1) {
      seg.currentOffset = seg.endOffset + 1;
    }

    const now = Date.now();
    const elapsed = (now - seg.lastTimestamp) / 1000;
    if (elapsed >= 0.25) {
      seg.speed = Math.round((seg.currentOffset - seg.lastBytes) / elapsed);
      seg.lastBytes = seg.currentOffset;
      seg.lastTimestamp = now;
    }

    if (seg.currentOffset > seg.endOffset) {
      seg.isActive = false;
    }

    // Emit live progress snapshot every 150ms for live tracking
    if (now - this._lastProgressEmit >= 150) {
      this._lastProgressEmit = now;
      this.emit('segmentsUpdated', this.getSnapshot());
    }

    this.checkCompletion();
  }

  /**
   * Marks a segment as finished or idle
   */
  completeSegment(segmentId) {
    const seg = this.segments.find(s => s.id === segmentId);
    if (seg) {
      seg.isActive = false;
      if (seg.currentOffset <= seg.endOffset) {
        // Did not reach end offset, clamp to end if within 2KB
        if ((seg.endOffset + 1) - seg.currentOffset <= 2048) {
          seg.currentOffset = seg.endOffset + 1;
        }
      }
    }
    this.emit('segmentsUpdated', this.getSnapshot());
    this.checkCompletion();
  }

  /**
   * Check if all bytes have been downloaded
   */
  checkCompletion() {
    if (this.isCompleted) return;

    const totalDownloaded = this.segments.reduce((acc, s) => {
      const downloadedInSegment = Math.min(s.currentOffset, s.endOffset + 1) - s.startOffset;
      return acc + Math.max(0, downloadedInSegment);
    }, 0);

    const allSegmentsFinished = this.segments.length > 0 && this.segments.every(s => s.currentOffset > s.endOffset);

    if (this.totalSize > 0 && (totalDownloaded >= this.totalSize || allSegmentsFinished)) {
      this.isCompleted = true;
      this.emit('completed', { totalSize: this.totalSize });
    }
  }

  /**
   * Returns current telemetry snapshot for the UI visualizer
   */
  getSnapshot() {
    const totalDownloaded = this.segments.reduce((acc, s) => {
      const downloadedInSeg = Math.min(s.currentOffset, s.endOffset + 1) - s.startOffset;
      return acc + Math.max(0, downloadedInSeg);
    }, 0);

    const now = Date.now();
    const elapsed = (now - this.lastSpeedCheck) / 1000;
    if (elapsed >= 0.25) {
      const deltaBytes = totalDownloaded - this.lastBytesLogged;
      if (deltaBytes >= 0) {
        this.currentSpeed = Math.round(deltaBytes / elapsed);
        this.lastBytesLogged = totalDownloaded;
        this.lastSpeedCheck = now;
      }
    }

    const activeConnections = this.segments.filter(s => s.isActive).length;
    const totalSpeed = activeConnections === 0
      ? 0
      : (this.currentSpeed > 0
          ? this.currentSpeed
          : this.segments.reduce((acc, s) => acc + (s.isActive ? s.speed : 0), 0));

    const progressPercent = this.totalSize > 0 ? (totalDownloaded / this.totalSize) * 100 : 0;
    const remainingBytes = this.totalSize > totalDownloaded ? this.totalSize - totalDownloaded : 0;
    const etaSeconds = totalSpeed > 0 ? Math.ceil(remainingBytes / totalSpeed) : (this.isCompleted ? 0 : null);

    return {
      totalSize: this.totalSize,
      totalDownloaded,
      progressPercent: Math.min(100, Math.max(0, progressPercent)),
      totalSpeed,
      etaSeconds,
      activeConnections,
      isCompleted: this.isCompleted,
      segments: this.segments.map(s => ({
        id: s.id,
        startOffset: s.startOffset,
        currentOffset: s.currentOffset,
        endOffset: s.endOffset,
        isActive: s.isActive,
        speed: s.speed,
        percent: s.endOffset > s.startOffset 
          ? Math.min(100, Math.max(0, ((s.currentOffset - s.startOffset) / (s.endOffset - s.startOffset + 1)) * 100))
          : (s.currentOffset > s.endOffset ? 100 : 0)
      }))
    };
  }
}
