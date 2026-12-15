// specs/extension-task-api.md#worker
export class StreamLines {
  private rest = "";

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

  // specs/extension-task-api.md#worker
  finish(): string | undefined {
    const rest = this.rest;
    this.rest = "";
    if (rest === "") return;
    return rest.endsWith("\r") ? rest.slice(0, -1) : rest;
  }
}
