/**
 * When a tab syncs, and what it says about it.
 *
 * The engine decides *what* syncs (`crates/hook-web/src/sync.rs`); this decides
 * how often this page asks and what the line under the sidebar says. Three rules:
 *
 * 1. **One cycle at a time.** Two cycles racing would push the same conversation
 *    twice and apply the account's answer out of order.
 * 2. **After the things that change something**: boot, the end of a turn, a
 *    rename, a delete, a pin. Not on a timer: a chat app is idle most of the
 *    time, and a poll every five seconds is a request nobody needed.
 * 3. **Again when the window comes back.** A tab left open overnight on another
 *    device's replies has to catch up the moment it is looked at.
 */

export type SyncPhase = "off" | "idle" | "syncing" | "synced" | "failed";

export interface SyncStatus {
  phase: SyncPhase;
  /** When the last successful cycle finished, for "synced 2 min ago". */
  at: number;
}

/** The line under the sidebar's account row, and in Settings › Data. */
export function syncNote(status: SyncStatus, signedIn: boolean, now = Date.now()): string {
  if (!signedIn) return "Not syncing — this tab is signed out, and nothing has left this browser.";
  if (status.phase === "syncing") return "Syncing…";
  if (status.phase === "failed") return "Could not reach hookcode.io. Will retry on the next change.";
  if (status.phase === "idle" || !status.at) return "Not synced yet.";
  const seconds = Math.max(0, Math.round((now - status.at) / 1000));
  if (seconds < 45) return "Synced just now.";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `Synced ${minutes} min ago.`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Synced ${hours} h ago.`;
  return "Synced more than a day ago.";
}

/**
 * Runs cycles back to back without overlapping.
 *
 * A call made while a cycle is running queues exactly one more, so a turn that
 * ends mid-sync still gets its conversation out, and ten keystrokes never become
 * ten cycles.
 */
export class SyncLoop {
  private running = false;
  private queued = false;
  private stopped = false;

  constructor(
    private readonly cycle: () => Promise<void>,
    private readonly report: (message: string | null) => void,
  ) {}

  /** Ask for a cycle, now or as soon as the current one finishes. */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.queued = true;
      return;
    }
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    this.queued = false;
  }

  private async run(): Promise<void> {
    this.running = true;
    do {
      this.queued = false;
      try {
        await this.cycle();
        this.report(null);
      } catch (error) {
        // A tab that cannot reach the account keeps working: the conversation is
        // already on disk, and the next cycle sends it. Nothing is retried in a
        // tight loop — a page that hammers a service it cannot reach is worse
        // than one that waits for the next change.
        this.report(error instanceof Error ? error.message : String(error));
      }
    } while (this.queued && !this.stopped);
    this.running = false;
  }
}
