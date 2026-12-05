import { formatBytes, formatDuration } from "./config";

/**
 * A single-line progress bar written to stdout: percent, downloaded/total,
 * current speed and ETA. Redrawn in place; finished with a newline.
 */
export class ProgressBar {
  private startedAt = Date.now();
  private lastShownAt = 0;
  private lastDownloaded = 0;
  private lastSpeedAt = Date.now();
  private lastSpeedBytes = 0;
  private speed = 0;

  update(downloaded: number, total: number): void {
    const now = Date.now();
    // Smooth the speed over ~1s windows.
    if (now - this.lastSpeedAt >= 1000) {
      const dt = (now - this.lastSpeedAt) / 1000;
      this.speed = (downloaded - this.lastSpeedBytes) / Math.max(dt, 0.001);
      this.lastSpeedAt = now;
      this.lastSpeedBytes = downloaded;
    }
    // Throttle redraws to ~10 per second.
    if (now - this.lastShownAt < 100 && downloaded < total) return;
    this.lastShownAt = now;
    this.lastDownloaded = downloaded;

    const pct = total > 0 ? (downloaded / total) * 100 : 0;
    const width = 30;
    const filled = Math.min(width, Math.round((pct / 100) * width));
    const bar = "=".repeat(filled) + " ".repeat(width - filled);
    const eta =
      this.speed > 0 && total > downloaded
        ? formatDuration(((total - downloaded) / this.speed) * 1000)
        : "--";
    process.stdout.write(
      `\r[${bar}] ${pct.toFixed(1)}% ${formatBytes(downloaded)}/${formatBytes(total)} ` +
        `${formatBytes(this.speed)}/s ETA ${eta}`,
    );
    if (downloaded >= total) process.stdout.write("\n");
  }

  finish(): void {
    process.stdout.write("\n");
  }
}
