import { ProtocolError } from './errors.ts';

/**
 * Nesting limit of the parser itself, matching serde_json's recursion limit (128). Documents are
 * depth-checked before parsing with much lower limits; this only keeps direct callers of
 * {@link parseStrictJson} from exhausting the stack.
 */
const MAX_NESTING = 128;

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const HEX4 = /^[0-9A-Fa-f]{4}$/;

/**
 * Parses `text` as one strict I-JSON value (RFC 8259 grammar, RFC 7493 profile).
 *
 * Accepts exactly what `JSON.parse` accepts and builds the same value, except that it also
 * rejects, at any depth:
 *
 * - duplicate member names, compared after unescaping (`"a"` and `"\u0061"` are the same name)
 *   and exactly (case-sensitive, no Unicode normalization);
 * - strings and names containing a lone surrogate (escaped, since `text` itself is well-formed);
 * - numbers outside the double range (`1e400`), which `JSON.parse` turns into `Infinity`.
 *
 * Numbers are converted with `Number()`, which is the same correctly rounded conversion that
 * `JSON.parse` uses. Members are created as own data properties (like `JSON.parse`), so a
 * `__proto__` member is an ordinary member and never changes the prototype. A leading U+FEFF is
 * not whitespace and is rejected.
 *
 * This is the TypeScript half of the protocol's `parse` stage; `parse_strict` in crates/protocol
 * is the Rust half and `protocol/fixtures/raw/parse.json` pins both.
 *
 * @throws {ProtocolError} stage `parse`
 */
export function parseStrictJson(text: string): unknown {
  const parser = new Parser(text);
  parser.skipWhitespace();
  const value = parser.value(0);
  parser.skipWhitespace();
  if (parser.pos !== text.length) parser.fail('trailing characters');
  return value;
}

class Parser {
  readonly text: string;
  pos = 0;

  constructor(text: string) {
    this.text = text;
  }

  fail(message: string): never {
    throw new ProtocolError('parse', `${message} at offset ${this.pos}`);
  }

  skipWhitespace(): void {
    const { text } = this;
    while (this.pos < text.length) {
      const c = text.charCodeAt(this.pos);
      // RFC 8259 whitespace only: space, tab, line feed, carriage return.
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return;
      this.pos += 1;
    }
  }

  value(depth: number): unknown {
    const c = this.text[this.pos];
    switch (c) {
      case '{':
        return this.object(depth + 1);
      case '[':
        return this.array(depth + 1);
      case '"':
        return this.string();
      case 't':
        return this.literal('true', true);
      case 'f':
        return this.literal('false', false);
      case 'n':
        return this.literal('null', null);
      default:
        if (c === '-' || (c !== undefined && c >= '0' && c <= '9')) return this.number();
        return this.fail(c === undefined ? 'unexpected end of input' : 'expected a value');
    }
  }

  private enter(depth: number): void {
    if (depth >= MAX_NESTING) this.fail('nesting too deep');
    this.pos += 1;
    this.skipWhitespace();
  }

  private object(depth: number): Record<string, unknown> {
    this.enter(depth);
    const result: Record<string, unknown> = {};
    if (this.text[this.pos] === '}') {
      this.pos += 1;
      return result;
    }
    for (;;) {
      if (this.text[this.pos] !== '"') this.fail('expected a member name');
      const start = this.pos;
      const name = this.string();
      if (Object.hasOwn(result, name)) {
        this.pos = start;
        this.fail(`duplicate member name ${JSON.stringify(name)}`);
      }
      this.skipWhitespace();
      if (this.text[this.pos] !== ':') this.fail("expected ':'");
      this.pos += 1;
      this.skipWhitespace();
      // defineProperty, not assignment: `__proto__` must stay an own data property.
      Object.defineProperty(result, name, {
        value: this.value(depth),
        writable: true,
        enumerable: true,
        configurable: true,
      });
      this.skipWhitespace();
      const next = this.text[this.pos];
      this.pos += 1;
      if (next === '}') return result;
      if (next !== ',') this.fail("expected ',' or '}'");
      this.skipWhitespace();
    }
  }

  private array(depth: number): unknown[] {
    this.enter(depth);
    const result: unknown[] = [];
    if (this.text[this.pos] === ']') {
      this.pos += 1;
      return result;
    }
    for (;;) {
      result.push(this.value(depth));
      this.skipWhitespace();
      const next = this.text[this.pos];
      this.pos += 1;
      if (next === ']') return result;
      if (next !== ',') this.fail("expected ',' or ']'");
      this.skipWhitespace();
    }
  }

  private string(): string {
    const { text } = this;
    this.pos += 1; // opening quote
    let result = '';
    let chunkStart = this.pos;
    for (;;) {
      if (this.pos >= text.length) this.fail('unterminated string');
      const c = text.charCodeAt(this.pos);
      if (c === 0x22) break;
      if (c < 0x20) this.fail('unescaped control character in string');
      if (c !== 0x5c) {
        this.pos += 1;
        continue;
      }
      result += text.slice(chunkStart, this.pos);
      const escape = text[this.pos + 1] ?? '';
      if (escape === 'u') {
        const hex = text.slice(this.pos + 2, this.pos + 6);
        if (!HEX4.test(hex)) this.fail('invalid \\u escape');
        result += String.fromCharCode(Number.parseInt(hex, 16));
        this.pos += 6;
      } else {
        const decoded = SIMPLE_ESCAPES[escape];
        if (decoded === undefined) this.fail('invalid escape');
        result += decoded;
        this.pos += 2;
      }
      chunkStart = this.pos;
    }
    result += text.slice(chunkStart, this.pos);
    this.pos += 1; // closing quote
    if (!result.isWellFormed()) this.fail('lone surrogate in string');
    return result;
  }

  private number(): number {
    NUMBER.lastIndex = this.pos;
    const match = NUMBER.exec(this.text);
    if (!match) return this.fail('invalid number');
    const value = Number(match[0]);
    if (!Number.isFinite(value)) this.fail('number out of range');
    this.pos += match[0].length;
    return value;
  }

  private literal<T>(word: string, value: T): T {
    if (!this.text.startsWith(word, this.pos)) this.fail('expected a value');
    this.pos += word.length;
    return value;
  }
}
