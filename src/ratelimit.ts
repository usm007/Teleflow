/**
 * Token-bucket rate limiter for --speed-limit. Caps aggregate throughput
 * across all workers: every byte written goes through one shared bucket,
 * so the cap applies to the whole download (and, when the bucket is shared,
 * to a whole batch or channel run), not per worker.
 *
 * The bucket starts full (one second of credit) so a download does not
 * stall at the very start. A consume() larger than the bucket's capacity
 * is allowed as a debt: the caller waits for the time the excess bytes
 * would take at the configured rate, then the bucket resets to empty.
 */

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Download cancelled."));
      return;
    }
    if (ms <= 0) {
      resolve();
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("Download cancelled."));
      },
      { once: true },
    );
  });
}

export class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private readonly capacity: number;

  /**
   * @param rateBytesPerSec - allowed bytes per second (must be > 0).
   * @param capacityBytes - max burst; defaults to one second of rate.
   */
  constructor(
    private readonly rateBytesPerSec: number,
    capacityBytes?: number,
  ) {
    if (!Number.isFinite(rateBytesPerSec) || rateBytesPerSec <= 0) {
      throw new Error("--speed-limit must be a positive number.");
    }
    this.capacity = capacityBytes ?? rateBytesPerSec;
    this.tokens = this.capacity;
    this.lastRefill = Date.now();
  }

  get rate(): number {
    return this.rateBytesPerSec;
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.lastRefill = now;
    this.tokens = Math.min(
      this.capacity,
      this.tokens + elapsed * this.rateBytesPerSec,
    );
  }

  /** Non-blocking: take tokens if available, else false. */
  tryConsume(bytes: number): boolean {
    this.refill();
    if (this.tokens >= bytes) {
      this.tokens -= bytes;
      return true;
    }
    return false;
  }

  /**
   * Take `bytes` tokens, waiting as long as the rate requires. If the
   * request exceeds the bucket's capacity the excess is a debt: the caller
   * waits for the debt to be repaid, then the bucket resets to empty.
   */
  async consume(bytes: number, signal?: AbortSignal): Promise<void> {
    if (bytes <= 0) return;
    this.refill();
    this.tokens -= bytes;
    if (this.tokens < 0) {
      const waitMs = (-this.tokens / this.rateBytesPerSec) * 1000;
      await sleep(waitMs, signal);
      // The wait repaid the debt; do not also credit the waited time.
      this.lastRefill = Date.now();
      this.tokens = 0;
    }
  }
}
