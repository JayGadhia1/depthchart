export interface SseEvent {
  event?: string;
  data: string;
}

/**
 * An incremental parser for server-sent events. Feed it bytes as they arrive;
 * it returns the events completed so far.
 */
export class SseParser {
  // stream mode keeps a multi-byte character that is split across chunks intact
  private readonly decoder = new TextDecoder('utf-8');
  private buffer = '';
  /** The last character seen was '\r'; a '\n' that follows belongs to it. */
  private skipLineFeed = false;
  private event: string | undefined;
  private data: string[] = [];

  push(chunk: Uint8Array): SseEvent[] {
    return this.feed(this.decoder.decode(chunk, { stream: true }));
  }

  /** Call once the stream is over: flushes a final event that has no blank line after it. */
  end(): SseEvent[] {
    const out = this.feed(this.decoder.decode());
    if (this.buffer !== '') {
      this.line(this.buffer, out);
      this.buffer = '';
    }
    this.dispatch(out);
    return out;
  }

  private feed(text: string): SseEvent[] {
    const out: SseEvent[] = [];
    if (text === '') return out;
    if (this.skipLineFeed) {
      this.skipLineFeed = false;
      if (text.startsWith('\n')) text = text.slice(1);
    }
    const buffer = this.buffer + text;

    // The next '\n' and '\r' are each looked up once and reused until the
    // cursor passes them. Providers send '\n' only, and searching the rest of
    // the buffer for a '\r' on every line would make long streams quadratic.
    let lf = buffer.indexOf('\n');
    let cr = buffer.indexOf('\r');
    let start = 0;
    for (;;) {
      if (lf !== -1 && lf < start) lf = buffer.indexOf('\n', start);
      if (cr !== -1 && cr < start) cr = buffer.indexOf('\r', start);
      const end = lf === -1 ? cr : cr === -1 ? lf : Math.min(lf, cr);
      if (end === -1) break;
      this.line(buffer.slice(start, end), out);
      if (buffer[end] === '\r') {
        if (end + 1 === buffer.length) this.skipLineFeed = true;
        else if (buffer[end + 1] === '\n') {
          start = end + 2;
          continue;
        }
      }
      start = end + 1;
    }
    this.buffer = buffer.slice(start);
    return out;
  }

  private line(line: string, out: SseEvent[]): void {
    if (line === '') return this.dispatch(out);
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
  }

  private dispatch(out: SseEvent[]): void {
    if (this.data.length > 0) {
      const data = this.data.join('\n');
      out.push(this.event === undefined ? { data } : { event: this.event, data });
    }
    this.event = undefined;
    this.data = [];
  }
}
