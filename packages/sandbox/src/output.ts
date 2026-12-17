/**
 * Output capture with a byte and line budget — the same algorithm as
 * `crates/hook-code/src/output.rs`.
 *
 * The budget is enforced while the script runs, not after it, so a loop that
 * logs a million rows cannot exhaust memory before the cap is applied. The two
 * implementations are deliberately line-for-line: which lines survive a cap is
 * something a model reads back and reasons about, so it must not depend on which
 * machine ran the script.
 */

const encoder = new TextEncoder();

/** UTF-8 length, which is what the caps count. */
export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

export class Output {
  private text = "";
  private bytes = 0;
  private lines = 0;
  private truncated = false;
  private readonly maxBytes: number;
  private readonly maxLines: number;

  constructor(maxBytes: number, maxLines: number) {
    this.maxBytes = maxBytes;
    this.maxLines = maxLines;
  }

  /** One `console.log`, which may itself contain newlines. */
  line(line: string): void {
    for (const part of line.split("\n")) {
      this.pushLine(part);
      if (this.truncated) return;
    }
  }

  private pushLine(line: string): void {
    if (this.truncated) return;
    if (this.lines >= this.maxLines) {
      this.truncated = true;
      return;
    }

    const available = this.maxBytes - this.bytes;
    if (available <= 0) {
      this.truncated = true;
      return;
    }

    // A trailing newline is part of the budget. When only one byte is left,
    // spend it on the newline rather than on half a character.
    const room = available - 1;
    const length = utf8Length(line);
    if (length <= room) {
      this.text += `${line}\n`;
      this.bytes += length + 1;
      this.lines += 1;
      return;
    }

    // The line does not fit. Keep what does, on a character boundary.
    let taken = "";
    let used = 0;
    for (const character of line) {
      const size = utf8Length(character);
      if (used + size > room) break;
      taken += character;
      used += size;
    }
    if (taken.length > 0) {
      this.text += `${taken}\n`;
      this.bytes += used + 1;
      this.lines += 1;
    }
    this.truncated = true;
  }

  snapshot(): { text: string; truncated: boolean } {
    return { text: this.text, truncated: this.truncated };
  }
}
