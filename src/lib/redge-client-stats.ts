/**
 * What the web player counts during one Redge playback, reported to the API
 * every few minutes and when the player closes (POST playback/redge/client-stats).
 *
 * Counts only: no ticket, position, video or user. The API adds them to daily
 * totals so licences, reloads and failures can be divided by watched hours.
 * Values are clamped to the API's bounds so a delayed report (a background tab)
 * is still accepted rather than refused.
 */
export type RedgeClientStatsReport = {
  playingSeconds: number;
  loads: number;
  expiryReloads: number;
  licenceRequests: number;
  certificateRequests: number;
  segmentRecoveries: number;
  fatal?: string;
};

type Counter = Exclude<keyof RedgeClientStatsReport, 'playingSeconds' | 'fatal'>;

const LIMITS: Record<keyof Omit<RedgeClientStatsReport, 'fatal'>, number> = {
  playingSeconds: 900,
  loads: 20,
  expiryReloads: 50,
  licenceRequests: 100,
  certificateRequests: 100,
  segmentRecoveries: 100,
};

export class RedgeClientStats {
  private counts: Omit<RedgeClientStatsReport, 'fatal'> = RedgeClientStats.empty();
  private playing = 0;
  private fatal: string | undefined;

  private static empty() {
    return { playingSeconds: 0, loads: 0, expiryReloads: 0, licenceRequests: 0, certificateRequests: 0, segmentRecoveries: 0 };
  }

  count(counter: Counter): void {
    this.counts[counter] += 1;
  }

  /** Adds playing time; a gap longer than 2 s (seek, stall, sleep) is not watching. */
  played(seconds: number): void {
    if (Number.isFinite(seconds) && seconds > 0 && seconds <= 2) this.playing += seconds;
  }

  /** The Shaka error name that ended playback. */
  failed(name: string): void {
    if (/^[A-Z0-9_]{1,48}$/.test(name)) this.fatal = name;
  }

  /** The report since the last one, or null when there is nothing to say. Resets. */
  take(): RedgeClientStatsReport | null {
    const whole = Math.floor(this.playing);
    const report: RedgeClientStatsReport = { ...this.counts, playingSeconds: whole };
    for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) report[key] = Math.min(report[key], LIMITS[key]);
    if (this.fatal) report.fatal = this.fatal;
    const empty = !this.fatal && Object.values(this.counts).every((value) => value === 0) && whole === 0;
    this.counts = RedgeClientStats.empty();
    this.playing -= whole;
    this.fatal = undefined;
    return empty ? null : report;
  }
}
