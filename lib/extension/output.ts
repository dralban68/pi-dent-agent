/**
 * The output of a job worker's standard stream as lines (specs/extension-task-api.md#worker): one
 * text per stream, whatever the writes that carried it, split at LF, CRLF, and CR. A CR that ends
 * the text received so far waits for the next text to tell whether an LF follows it.
 */
export class StreamLines {
  /** The text after the last complete line break, a trailing CR included. */
  private rest = "";

  /** The lines whose line break `text` completes. */
  push(text: string): string[] {
    const all = this.rest + text;
    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i < all.length; i++) {
      const char = all[i];
      if (char === "\n") {
        lines.push(all.slice(start, i));
        start = i + 1;
      } else if (char === "\r") {
        if (i + 1 === all.length) break;
        lines.push(all.slice(start, i));
        if (all[i + 1] === "\n") i++;
        start = i + 1;
      }
    }
    this.rest = all.slice(start);
    return lines;
  }

  /**
   * The unfinished line, once, when it is not empty; a CR left at its end ends it, since no LF can
   * follow any more.
   */
  finish(): string | undefined {
    const rest = this.rest;
    this.rest = "";
    if (rest === "") return;
    return rest.endsWith("\r") ? rest.slice(0, -1) : rest;
  }
}
