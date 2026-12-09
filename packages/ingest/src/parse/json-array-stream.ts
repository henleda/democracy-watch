/**
 * A streaming splitter for a top-level JSON array: text goes in piece by piece, and each element's text comes out
 * as soon as it is complete, for `JSON.parse` one element at a time. It tracks container depth and string/escape
 * state, so `]`, `{` or escaped quotes inside strings never end an element. The 13.5 MB legislators-historical.json
 * is never parsed whole: a 128 MB isolate holds its bytes, never all of it as objects.
 */

/** The input isn't one complete top-level JSON array. */
export class JsonArrayStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonArrayStreamError';
  }
}

type State =
  | 'start' // before '['
  | 'first' // after '[': an element or ']'
  | 'element' // after ',': an element
  | 'inside' // inside an element
  | 'after' // after an element: ',' or ']'
  | 'done'; // after ']': whitespace only

const isSpace = (ch: number) => ch === 0x20 || ch === 0x0a || ch === 0x0d || ch === 0x09;
const OPEN = new Set([0x5b, 0x7b]); // [ {
const CLOSE = new Set([0x5d, 0x7d]); // ] }
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;

export class JsonArraySplitter {
  private state: State = 'start';
  /** Container depth inside the current element (0 for a scalar). */
  private depth = 0;
  private inString = false;
  private escaped = false;
  /** The current element is a scalar (number, literal or string) rather than an object or array. */
  private scalar = false;
  /** The current element's text from earlier pieces. */
  private parts: string[] = [];
  private offset = 0;

  /** Feed the next piece of text; returns the elements it completed, in order. */
  push(text: string): string[] {
    const out: string[] = [];
    let start = this.state === 'inside' ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      switch (this.state) {
        case 'start':
          if (isSpace(ch)) continue;
          if (ch !== OPEN_BRACKET) throw this.error(i, "expected '[' to open the array");
          this.state = 'first';
          continue;
        case 'first':
        case 'element':
          if (isSpace(ch)) continue;
          if (ch === CLOSE_BRACKET && this.state === 'first') {
            this.state = 'done';
            continue;
          }
          if (ch === COMMA || ch === CLOSE_BRACKET) throw this.error(i, 'expected an element');
          this.state = 'inside';
          start = i;
          this.scalar = !OPEN.has(ch);
          this.depth = this.scalar ? 0 : 1;
          this.inString = ch === QUOTE;
          this.escaped = false;
          continue;
        case 'inside': {
          if (this.inString) {
            if (this.escaped) this.escaped = false;
            else if (ch === BACKSLASH) this.escaped = true;
            else if (ch === QUOTE) {
              this.inString = false;
              // A top-level string ends with its closing quote.
              if (this.scalar) {
                out.push(this.take(text, start, i + 1));
                this.state = 'after';
              }
            }
            continue;
          }
          if (this.scalar) {
            // A number or literal ends at whitespace, ',' or ']', which then belongs to the array.
            if (isSpace(ch) || ch === COMMA || ch === CLOSE_BRACKET) {
              out.push(this.take(text, start, i));
              this.state = 'after';
              i--; // re-read the delimiter in 'after'
            }
            continue;
          }
          if (ch === QUOTE) this.inString = true;
          else if (OPEN.has(ch)) this.depth++;
          else if (CLOSE.has(ch) && --this.depth === 0) {
            out.push(this.take(text, start, i + 1));
            this.state = 'after';
          }
          continue;
        }
        case 'after':
          if (isSpace(ch)) continue;
          if (ch === COMMA) this.state = 'element';
          else if (ch === CLOSE_BRACKET) this.state = 'done';
          else throw this.error(i, "expected ',' or ']' after an element");
          continue;
        case 'done':
          if (!isSpace(ch)) throw this.error(i, 'unexpected text after the array');
          continue;
      }
    }
    if (this.state === 'inside') this.parts.push(text.slice(start));
    this.offset += text.length;
    return out;
  }

  /** The input has ended: throws unless the array was closed. */
  end(): void {
    if (this.state !== 'done') throw new JsonArrayStreamError(`input ended before the array was closed (state ${this.state})`);
  }

  private take(text: string, start: number, end: number): string {
    const piece = text.slice(start, end);
    if (this.parts.length === 0) return piece;
    const whole = this.parts.join('') + piece;
    this.parts = [];
    return whole;
  }

  private error(i: number, what: string): JsonArrayStreamError {
    return new JsonArrayStreamError(`${what} at character ${this.offset + i}`);
  }
}

/** Default piece size when splitting a buffered body. */
export const JSON_STREAM_CHUNK_BYTES = 64 * 1024;

/**
 * The element texts of a JSON array held as bytes, decoded and split `chunkBytes` at a time (a multi-byte character
 * split between chunks is kept whole), so only one element is ever parsed at once.
 */
export function* jsonArrayElements(bytes: Uint8Array, chunkBytes: number = JSON_STREAM_CHUNK_BYTES): Generator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  const splitter = new JsonArraySplitter();
  for (let i = 0; i < bytes.byteLength; i += chunkBytes) {
    yield* splitter.push(decoder.decode(bytes.subarray(i, i + chunkBytes), { stream: true }));
  }
  yield* splitter.push(decoder.decode());
  splitter.end();
}
