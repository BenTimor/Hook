import type { BoardPrefs, BoardPrefsResponse } from "./types";

export type PreferenceSaveStatus = "saved" | "saving" | "error";

/** Serialize revisions, coalesce pending edits and never acknowledge over a newer draft. */
export class BoardPreferenceWriter {
  rev = 0;
  private version = 0;
  private pending: { state: BoardPrefs; version: number } | null = null;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failed = false;
  get isSaved() { return !this.pending && !this.running && !this.failed; }
  private save: (state: BoardPrefs, rev: number) => Promise<BoardPrefsResponse>;
  private notify: (status: PreferenceSaveStatus, state?: BoardPrefs, error?: unknown) => void;

  constructor(
    save: (state: BoardPrefs, rev: number) => Promise<BoardPrefsResponse>,
    notify: (status: PreferenceSaveStatus, state?: BoardPrefs, error?: unknown) => void,
  ) { this.save = save; this.notify = notify; }

  schedule(state: BoardPrefs, immediate = false) {
    this.pending = { state, version: ++this.version };
    this.failed = false;
    this.notify("saving");
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (immediate) void this.flush();
    else this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 450);
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.running) {
      await this.running;
      if (this.pending && !this.failed) await this.flush();
      return;
    }
    if (!this.pending || this.failed) return;
    this.running = this.drain();
    await this.running;
    this.running = null;
  }

  private async drain() {
    while (this.pending && !this.failed) {
      const entry = this.pending;
      this.pending = null;
      try {
        const result = await this.save(entry.state, this.rev);
        this.rev = result.rev;
        if (entry.version === this.version) this.notify("saved", result.state ?? entry.state);
      } catch (error) {
        this.pending ??= entry;
        this.failed = true;
        this.notify("error", undefined, error);
      }
    }
  }

  retry() {
    this.failed = false;
    this.notify("saving");
    return this.flush();
  }
}
