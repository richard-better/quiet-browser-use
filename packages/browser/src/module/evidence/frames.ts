const MiB = 1024 * 1024;

/** Evidence keeps the last minute of a tab. */
export const frameWindowMs = 60_000;
/** At most four frames a second, which is plenty for reading a failed step. */
export const frameIntervalMs = 250;
export const tabFrameBytes = 12 * MiB;
export const totalFrameBytes = 96 * MiB;

export type EvidenceFrame = { data: Buffer; at: number; width: number; height: number };

/**
 * Rolling frames for one tab. The epoch changes whenever recording must restart (owner control,
 * credential entry), so a frame captured under an older epoch can never land in a later window.
 */
export class FrameBuffer {
  private frames: EvidenceFrame[] = [];
  private lastKeptAt?: number;
  private epochNumber = 0;
  private byteCount = 0;
  private readonly budget: FrameBudget;

  constructor(budget: FrameBudget) {
    this.budget = budget;
    budget.add(this);
  }

  get bytes() {
    return this.byteCount;
  }

  get epoch() {
    return this.epochNumber;
  }

  /** Keeps the frame unless it is from another epoch or too close to the last kept frame. */
  push(frame: EvidenceFrame, epoch: number): boolean {
    if (epoch !== this.epochNumber) return false;
    if (this.lastKeptAt !== undefined && frame.at - this.lastKeptAt < frameIntervalMs) return false;
    this.frames.push(frame);
    this.byteCount += frame.data.length;
    this.lastKeptAt = frame.at;
    this.trimBefore(frame.at - frameWindowMs);
    while (this.byteCount > tabFrameBytes && this.frames.length > 0) this.dropOldest();
    this.budget.enforce();
    return true;
  }

  /** Frames from the last minute before `now`. The buffer keeps recording after a take. */
  take(now: number): EvidenceFrame[] {
    this.trimBefore(now - frameWindowMs);
    return this.frames.slice();
  }

  clear() {
    this.frames = [];
    this.byteCount = 0;
    this.lastKeptAt = undefined;
  }

  /** Starts a new epoch and drops everything recorded under the old one. */
  bump() {
    this.epochNumber++;
    this.clear();
  }

  /** Removes the oldest frame and returns its size. Used by the budget under global pressure. */
  dropOldest(): number {
    const frame = this.frames.shift();
    if (!frame) return 0;
    this.byteCount -= frame.data.length;
    return frame.data.length;
  }

  /** Stops tracking this buffer in the budget once its tab is gone. */
  dispose() {
    this.clear();
    this.budget.remove(this);
  }

  private trimBefore(cutoff: number) {
    while (this.frames.length > 0 && this.frames[0]!.at < cutoff) this.dropOldest();
  }
}

/** Caps the frames of all tabs together. When over, the largest buffer loses its oldest frames. */
export class FrameBudget {
  private readonly buffers = new Set<FrameBuffer>();
  private readonly limit: number;

  constructor(limit = totalFrameBytes) {
    this.limit = limit;
  }

  get bytes() {
    let total = 0;
    for (const buffer of this.buffers) total += buffer.bytes;
    return total;
  }

  /** Creates a buffer that counts against this budget. */
  buffer(): FrameBuffer {
    return new FrameBuffer(this);
  }

  add(buffer: FrameBuffer) {
    this.buffers.add(buffer);
  }

  remove(buffer: FrameBuffer) {
    this.buffers.delete(buffer);
  }

  enforce() {
    let total = this.bytes;
    while (total > this.limit) {
      let largest: FrameBuffer | undefined;
      for (const buffer of this.buffers) {
        if (buffer.bytes > (largest?.bytes ?? 0)) largest = buffer;
      }
      if (!largest) return;
      total -= largest.dropOldest();
    }
  }
}
