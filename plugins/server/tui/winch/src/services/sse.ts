export interface SseFrame {
  type: "event" | "comment";
  event: string | null;
  data: string | null;
  id: string | null;
  comment: string | null;
}

export class SseParser {
  private buffer = "";
  private eventName: string | null = null;
  private dataLines: string[] = [];
  private idValue: string | null = null;
  private idPresent = false;
  private comments: string[] = [];

  push(chunk: string): SseFrame[] {
    const frames: SseFrame[] = [];
    if (!chunk) return frames;
    this.buffer += chunk;
    while (true) {
      let idx = -1;
      let terminatorLength = 1;
      for (let i = 0; i < this.buffer.length; i++) {
        const ch = this.buffer[i];
        if (ch === "\n") {
          idx = i;
          terminatorLength = 1;
          break;
        }
        if (ch === "\r") {
          if (i === this.buffer.length - 1) {
            // Wait for a possible following \n before deciding the line ended.
            return frames;
          }
          idx = i;
          terminatorLength = this.buffer[i + 1] === "\n" ? 2 : 1;
          break;
        }
      }
      if (idx < 0) break;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + terminatorLength);
      const frame = this.consumeLine(line);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  end(): SseFrame[] {
    const frames: SseFrame[] = [];
    if (this.buffer.length > 0) {
      const line = this.buffer.replace(/\r$/, "");
      this.buffer = "";
      const frame = this.consumeLine(line);
      if (frame) frames.push(frame);
    }
    const frame = this.consumeLine("");
    if (frame) frames.push(frame);
    return frames;
  }

  private consumeLine(line: string): SseFrame | null {
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) {
      const note = line.slice(1);
      this.comments.push(note.startsWith(" ") ? note.slice(1) : note);
      return null;
    }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.eventName = value;
    else if (field === "data") this.dataLines.push(value);
    else if (field === "id") {
      this.idValue = value;
      this.idPresent = true;
    }
    return null;
  }

  private dispatch(): SseFrame | null {
    const hasEvent = this.eventName !== null || this.dataLines.length > 0 || this.idPresent;
    const hasComment = this.comments.length > 0;
    if (!hasEvent && !hasComment) return null;
    const comment = hasComment ? this.comments.join(" ") : null;
    const eventName = this.eventName;
    const data = this.dataLines.length > 0 ? this.dataLines.join("\n") : null;
    const id = this.idPresent ? this.idValue ?? "" : null;
    this.eventName = null;
    this.dataLines = [];
    this.idValue = null;
    this.idPresent = false;
    this.comments = [];
    if (!hasEvent) return { type: "comment", event: null, data: null, id: null, comment };
    return {
      type: "event",
      event: eventName || "message",
      data,
      id,
      comment,
    };
  }
}

export function parseSseStreamChunk(chunk: string): SseFrame[] {
  return new SseParser().push(chunk);
}
