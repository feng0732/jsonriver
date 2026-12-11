/**
 * @license
 * Copyright Google LLC
 * SPDX-License-Identifier: BSD-3-Clause
 */

export interface TokenHandler {
  handleNull(): void;
  handleBoolean(value: boolean): void;
  handleNumber(value: number): void;
  handleStringStart(): void;
  handleStringMiddle(value: string): void;
  handleStringEnd(): void;
  handleArrayStart(): void;
  handleArrayEnd(): void;
  handleObjectStart(): void;
  handleObjectEnd(): void;
}

/**
 * Read tokens from an async iterable of strings and forward them to the given
 * {@link TokenHandler}. The handler is invoked synchronously as tokens are
 * recognized. Throws if the input is not valid JSON, including if it has
 * trailing content.
 */
export function tokenize(stream: AsyncIterable<string>, handler: TokenHandler) {
  return new Tokenizer(stream, handler);
}

const enum State {
  ExpectingValue,
  InString,
  StartArray,
  AfterArrayValue,
  StartObject,
  AfterObjectKey,
  AfterObjectValue,
  BeforeObjectKey,
}

const jsonNumberPattern = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

function parseJsonNumber(str: string): number {
  if (!jsonNumberPattern.test(str)) {
    throw new Error('Invalid number');
  }
  return Number(str);
}

const enum NumberStatus {
  /** A complete, valid JSON number. */
  Valid,
  /** Not valid on its own, but could still be extended into a valid number. */
  Incomplete,
  /** Cannot be extended into a valid JSON number. */
  Invalid,
}

function isDigitCode(c: number): boolean {
  return c >= 48 && c <= 57;
}

/**
 * Classifies the first `len` characters of `input` as a possible JSON number.
 *
 * This is used to detect numbers that are already known to be invalid before
 * we've seen the character that terminates them (or the end of input), so that
 * we can fail as soon as the offending chunk arrives.
 */
function classifyNumber(input: Input, len: number): NumberStatus {
  let i = 0;
  if (i < len && input.peekCharCode(i) === 45) {
    // '-'
    i++;
  }
  if (i >= len) {
    // Just a minus sign, more digits may follow.
    return NumberStatus.Incomplete;
  }
  const firstDigit = input.peekCharCode(i);
  if (firstDigit === 48) {
    // '0': no more integer digits may follow.
    i++;
  } else if (firstDigit >= 49 && firstDigit <= 57) {
    i++;
    while (i < len && isDigitCode(input.peekCharCode(i))) {
      i++;
    }
  } else {
    return NumberStatus.Invalid;
  }
  if (i < len && input.peekCharCode(i) === 46) {
    // '.'
    i++;
    if (i >= len) {
      return NumberStatus.Incomplete;
    }
    if (!isDigitCode(input.peekCharCode(i))) {
      return NumberStatus.Invalid;
    }
    i++;
    while (i < len && isDigitCode(input.peekCharCode(i))) {
      i++;
    }
  }
  if (
    i < len &&
    (input.peekCharCode(i) === 101 || input.peekCharCode(i) === 69) // 'e' or 'E'
  ) {
    i++;
    if (
      i < len &&
      (input.peekCharCode(i) === 43 || input.peekCharCode(i) === 45) // '+' or '-'
    ) {
      i++;
    }
    if (i >= len) {
      return NumberStatus.Incomplete;
    }
    if (!isDigitCode(input.peekCharCode(i))) {
      return NumberStatus.Invalid;
    }
    i++;
    while (i < len && isDigitCode(input.peekCharCode(i))) {
      i++;
    }
  }
  if (i < len) {
    return NumberStatus.Invalid;
  }
  return NumberStatus.Valid;
}

function hexDigitValue(c: number): number {
  if (c >= 48 && c <= 57) {
    return c - 48;
  }
  if (c >= 65 && c <= 70) {
    return c - 55;
  }
  if (c >= 97 && c <= 102) {
    return c - 87;
  }
  return -1;
}

/**
 * Checks whether the start of the input is a prefix of one of the JSON literal
 * values ('null', 'true' or 'false').
 *
 * Returns true if the input so far could still be extended into a literal, in
 * which case we need more input. Throws if it already differs from the literal
 * it starts with.
 */
function checkLiteralPrefix(input: Input): boolean {
  let literal: string;
  switch (input.peekCharCode(0)) {
    case 0x6e: // 'n'
      literal = 'null';
      break;
    case 0x74: // 't'
      literal = 'true';
      break;
    case 0x66: // 'f'
      literal = 'false';
      break;
    default:
      return false;
  }
  // The complete literal wasn't present, otherwise tryToTakePrefix would have
  // consumed it. So either we have a proper prefix (and need more input) or
  // the input already diverges from the literal.
  const len = Math.min(input.length, literal.length);
  for (let i = 1; i < len; i++) {
    if (input.peekCharCode(i) !== literal.charCodeAt(i)) {
      throw new Error(
        `Unexpected token, expected ${JSON.stringify(literal)} but found ` +
          JSON.stringify(input.remaining()),
      );
    }
  }
  return true;
}

export class Tokenizer {
  readonly input: Input;
  private readonly handler: TokenHandler;
  private stack = [State.ExpectingValue];
  private emittedTokens = 0;

  constructor(stream: AsyncIterable<string>, handler: TokenHandler) {
    this.input = new Input(stream);
    this.handler = handler;
  }

  isDone(): boolean {
    return this.stack.length === 0 && this.input.length === 0;
  }

  /**
   * Signals that we're done with the input early, (e.g. because an error means
   * we can't continue, or because the consumer stopped iterating) and releases
   * the underlying stream.
   */
  async release(): Promise<void> {
    await this.input.release();
  }

  async pump(): Promise<void> {
    try {
      await this.pumpImpl();
    } catch (e) {
      // Once we've seen input that can't be part of a valid JSON document
      // we're never going to read the stream again, so release it now rather
      // than leaving it to the consumer.
      await this.input.release();
      throw e;
    }
  }

  private async pumpImpl(): Promise<void> {
    const start = this.emittedTokens;
    while (true) {
      const before = this.emittedTokens;
      this.tokenizeMore();
      if (this.emittedTokens > before) {
        // Keep processing buffered tokens until we've exhausted them so that
        // tokenization and parsing happen in larger batches.
        continue;
      }
      if (this.emittedTokens > start) {
        // We emitted at least one token and can't make more progress without
        // additional input.
        this.input.commit();
        return;
      }
      if (this.stack.length === 0) {
        await this.input.expectEndOfContent();
        this.input.commit();
        return;
      }
      const expanded = await this.input.tryToExpandBuffer();
      if (!expanded) {
        // No more input. Loop again so that any buffered tokens are processed
        // before we enforce the end-of-content check.
        continue;
      }
    }
  }

  private tokenizeMore() {
    const state = this.stack[this.stack.length - 1];
    switch (state) {
      case State.ExpectingValue:
        this.tokenizeValue();
        break;
      case State.InString:
        this.tokenizeString();
        break;
      case State.StartArray:
        this.tokenizeArrayStart();
        break;
      case State.AfterArrayValue:
        this.tokenizeAfterArrayValue();
        break;
      case State.StartObject:
        this.tokenizeObjectStart();
        break;
      case State.AfterObjectKey:
        this.tokenizeAfterObjectKey();
        break;
      case State.AfterObjectValue:
        this.tokenizeAfterObjectValue();
        break;
      case State.BeforeObjectKey:
        this.tokenizeBeforeObjectKey();
        break;
      case undefined:
        return;
      default: {
        const never: never = state;
        throw new Error(`Unreachable: ${JSON.stringify(never)}`);
      }
    }
  }

  private tokenizeValue() {
    this.input.skipPastWhitespace();
    if (this.input.tryToTakePrefix('null')) {
      this.handler.handleNull();
      this.emittedTokens++;
      this.stack.pop();
      return;
    }
    if (this.input.tryToTakePrefix('true')) {
      this.handler.handleBoolean(true);
      this.emittedTokens++;
      this.stack.pop();
      return;
    }
    if (this.input.tryToTakePrefix('false')) {
      this.handler.handleBoolean(false);
      this.emittedTokens++;
      this.stack.pop();
      return;
    }
    if (this.input.length > 0) {
      const ch = this.input.peekCharCode(0);
      if ((ch >= 48 && ch <= 57) || ch === 45) {
        // Slightly tricky spot, because numbers don't have a terminator,
        // they might end on the end of input, or they might end because we hit
        // a non-number character.
        // Scan for the end of the number without allocating the entire
        // remaining buffer.
        let i = 0;
        while (i < this.input.length) {
          const c = this.input.peekCharCode(i);
          if (
            (c >= 48 && c <= 57) ||
            c === 45 ||
            c === 43 ||
            c === 46 ||
            c === 101 ||
            c === 69
          ) {
            i++;
          } else {
            break;
          }
        }
        const numberChars = this.input.slice(0, i);
        if (i < this.input.length || this.input.bufferComplete) {
          // We've seen the whole number (or the end of the input), so it must
          // be valid.
          this.input.advance(i);
          const number = parseJsonNumber(numberChars);
          this.handler.handleNumber(number);
          this.emittedTokens++;
          this.stack.pop();
          this.input.moreContentExpected = true;
          return;
        }
        // The number might continue in the next chunk, but everything we've
        // seen so far still has to be the start of a valid number.
        if (classifyNumber(this.input, i) === NumberStatus.Invalid) {
          throw new Error('Invalid number ' + JSON.stringify(numberChars));
        }
        // Return to expand the buffer, but since there's no terminator for a
        // number, we need to mark that finding the end of the input isn't a
        // sign of failure.
        this.input.moreContentExpected = false;
        return;
      }
      if (checkLiteralPrefix(this.input)) {
        // We have a proper prefix of a literal, so we need more input to know
        // whether it's valid.
        return;
      }
    }
    if (this.input.tryToTakePrefix('"')) {
      this.stack.pop();
      this.stack.push(State.InString);
      this.handler.handleStringStart();
      this.emittedTokens++;
      this.tokenizeString();
      return;
    }
    if (this.input.tryToTakePrefix('[')) {
      this.stack.pop();
      this.stack.push(State.StartArray);
      this.handler.handleArrayStart();
      this.emittedTokens++;
      return this.tokenizeArrayStart();
    }
    if (this.input.tryToTakePrefix('{')) {
      this.stack.pop();
      this.stack.push(State.StartObject);
      this.handler.handleObjectStart();
      this.emittedTokens++;
      return this.tokenizeObjectStart();
    }
    if (this.input.length > 0) {
      // It's not the start of any valid JSON value, and no amount of
      // additional input can change that, so we can fail right away.
      throw new Error(
        'Unexpected character ' +
          JSON.stringify(String.fromCharCode(this.input.peekCharCode(0))),
      );
    }
  }

  private tokenizeString() {
    while (true) {
      const [chunk, interrupted] = this.input.takeUntilQuoteOrBackslash();
      if (chunk.length > 0) {
        this.handler.handleStringMiddle(chunk);
        this.emittedTokens++;
      } else if (!interrupted) {
        // We've parsed everything we can in the buffer.
        return;
      }
      if (interrupted) {
        if (this.input.length === 0) {
          // Can't continue without more input.
          return;
        }
        const nextChar = this.input.peek(0);
        if (nextChar === '"') {
          this.input.advance(1);
          this.handler.handleStringEnd();
          this.emittedTokens++;
          this.stack.pop();
          return;
        }
        // string escapes
        const nextChar2 = this.input.peek(1);
        if (nextChar2 === undefined) {
          // Can't continue without more input.
          return;
        }
        let value;
        switch (nextChar2) {
          case 'u': {
            // need 4 more characters, though we can already reject the escape
            // if any of the characters we do have can't be a hex digit.
            const limit = Math.min(6, this.input.length);
            for (let j = 2; j < limit; j++) {
              if (hexDigitValue(this.input.peekCharCode(j)) === -1) {
                throw new Error('Bad Unicode escape in JSON');
              }
            }
            if (this.input.length < 6) {
              return;
            }
            let code = 0;
            for (let j = 2; j < 6; j++) {
              code = (code << 4) | hexDigitValue(this.input.peekCharCode(j));
            }
            this.input.advance(6);
            this.handler.handleStringMiddle(String.fromCharCode(code));
            this.emittedTokens++;
            continue;
          }
          case 'n':
            value = '\n';
            break;
          case 'r':
            value = '\r';
            break;
          case 't':
            value = '\t';
            break;
          case 'b':
            value = '\b';
            break;
          case 'f':
            value = '\f';
            break;
          case `\\`:
            value = `\\`;
            break;
          case '/':
            value = '/';
            break;
          case '"':
            value = '"';
            break;
          default:
            throw new Error('Bad escape in string');
        }
        this.input.advance(2);
        this.handler.handleStringMiddle(value);
        this.emittedTokens++;
      }
    }
  }

  private tokenizeArrayStart() {
    this.input.skipPastWhitespace();
    if (this.input.length === 0) {
      return;
    }
    if (this.input.tryToTakePrefix(']')) {
      this.handler.handleArrayEnd();
      this.emittedTokens++;
      this.stack.pop();
      return;
    } else {
      this.stack.pop();
      this.stack.push(State.AfterArrayValue);
      this.stack.push(State.ExpectingValue);
      this.tokenizeValue();
    }
  }

  private tokenizeAfterArrayValue() {
    this.input.skipPastWhitespace();
    const nextChar = this.input.tryToTakeCharCode();
    switch (nextChar) {
      case undefined: {
        return;
      }
      case 0x5d: {
        // ']'
        this.handler.handleArrayEnd();
        this.emittedTokens++;
        this.stack.pop();
        return;
      }
      case 0x2c: {
        // ','
        this.stack.push(State.ExpectingValue);
        return this.tokenizeValue();
      }
      default: {
        throw new Error(
          'Expected , or ], got ' +
            JSON.stringify(String.fromCharCode(nextChar)),
        );
      }
    }
  }

  private tokenizeObjectStart() {
    this.input.skipPastWhitespace();
    const nextChar = this.input.tryToTakeCharCode();
    switch (nextChar) {
      case undefined: {
        return;
      }
      case 0x7d: {
        // '}'
        this.handler.handleObjectEnd();
        this.emittedTokens++;
        this.stack.pop();
        return;
      }
      case 0x22: {
        // '"'
        this.stack.pop();
        this.stack.push(State.AfterObjectKey);
        this.stack.push(State.InString);
        this.handler.handleStringStart();
        this.emittedTokens++;
        return this.tokenizeString();
      }
      default: {
        throw new Error(
          'Expected start of object key, got ' +
            JSON.stringify(String.fromCharCode(nextChar)),
        );
      }
    }
  }

  private tokenizeAfterObjectKey() {
    this.input.skipPastWhitespace();
    const nextChar = this.input.tryToTakeCharCode();
    switch (nextChar) {
      case undefined: {
        return;
      }
      case 0x3a: {
        // ':'
        this.stack.pop();
        this.stack.push(State.AfterObjectValue);
        this.stack.push(State.ExpectingValue);
        return this.tokenizeValue();
      }
      default: {
        throw new Error(
          'Expected colon after object key, got ' +
            JSON.stringify(String.fromCharCode(nextChar)),
        );
      }
    }
  }

  private tokenizeAfterObjectValue() {
    this.input.skipPastWhitespace();
    const nextChar = this.input.tryToTakeCharCode();
    switch (nextChar) {
      case undefined: {
        return;
      }
      case 0x7d: {
        // '}'
        this.handler.handleObjectEnd();
        this.emittedTokens++;
        this.stack.pop();
        return;
      }
      case 0x2c: {
        // ','
        this.stack.pop();
        this.stack.push(State.BeforeObjectKey);
        return this.tokenizeBeforeObjectKey();
      }
      default: {
        throw new Error(
          'Expected , or } after object value, got ' +
            JSON.stringify(String.fromCharCode(nextChar)),
        );
      }
    }
  }

  private tokenizeBeforeObjectKey() {
    this.input.skipPastWhitespace();
    const nextChar = this.input.tryToTakeCharCode();
    switch (nextChar) {
      case undefined: {
        return;
      }
      case 0x22: {
        // '"'
        this.stack.pop();
        this.stack.push(State.AfterObjectKey);
        this.stack.push(State.InString);
        this.handler.handleStringStart();
        this.emittedTokens++;
        return this.tokenizeString();
      }
      default: {
        throw new Error(
          'Expected start of object key, got ' +
            JSON.stringify(String.fromCharCode(nextChar)),
        );
      }
    }
  }
}

/**
 * A part of the input that has been unambiguously decoded.
 *
 * Note that, due to StringMiddleToken the same input may be tokenized in
 * multiple equivalent ways depending on how it's chunked up in the input
 * stream.
 *
 * Implementation note: every token has a `value`, though most are undefined.
 * This is to give all tokens the same shape, to aid VM optimizations.
 */
export const enum JsonTokenType {
  Null,
  Boolean,
  Number,
  StringStart,
  StringMiddle,
  StringEnd,
  ArrayStart,
  ArrayEnd,
  ObjectStart,
  ObjectEnd,
}

export function jsonTokenTypeToString(type: JsonTokenType): string {
  switch (type) {
    case JsonTokenType.Null:
      return 'null';
    case JsonTokenType.Boolean:
      return 'boolean';
    case JsonTokenType.Number:
      return 'number';
    case JsonTokenType.StringStart:
      return 'string start';
    case JsonTokenType.StringMiddle:
      return 'string middle';
    case JsonTokenType.StringEnd:
      return 'string end';
    case JsonTokenType.ArrayStart:
      return 'array start';
    case JsonTokenType.ArrayEnd:
      return 'array end';
    case JsonTokenType.ObjectStart:
      return 'object start';
    case JsonTokenType.ObjectEnd:
      return 'object end';
  }
}

/** A complete boolean literal. */
export interface BooleanToken {
  readonly type: JsonTokenType.Boolean;
  readonly value: boolean;
}

/** A complete number literal. */
export interface NumberToken {
  readonly type: JsonTokenType.Number;
  readonly value: number;
}

/**
 * Our input buffer.
 *
 * This was more feature rich when we interleaved awaits while tokenizing.
 * Now that we're doing all the work synchronously, it's a bit overkill.
 */
class Input {
  private buffer = '';
  private startIndex = 0;
  // True if no more content will be added to the buffer.
  bufferComplete = false;
  moreContentExpected = true;
  private stream: AsyncIterator<string>;
  private released = false;
  private exhausted = false;
  constructor(stream: AsyncIterable<string>) {
    this.stream = stream[Symbol.asyncIterator]();
  }

  get length(): number {
    return this.buffer.length - this.startIndex;
  }

  advance(len: number) {
    this.startIndex += len;
  }

  peek(offset: number): string | undefined {
    return this.buffer[this.startIndex + offset];
  }

  peekCharCode(offset: number): number {
    return this.buffer.charCodeAt(this.startIndex + offset);
  }

  slice(start: number, end: number): string {
    return this.buffer.slice(this.startIndex + start, this.startIndex + end);
  }

  commit() {
    if (this.startIndex > 0) {
      this.buffer = this.buffer.slice(this.startIndex);
      this.startIndex = 0;
    }
  }

  remaining(): string {
    return this.buffer.slice(this.startIndex);
  }

  /**
   * Releases the underlying stream, if it hasn't been released already.
   *
   * This tells the source that we won't be reading from it anymore, so that
   * it can clean up any resources it's holding (e.g. a network response).
   *
   * Safe to call multiple times, and after the stream is exhausted.
   */
  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    // From now on there's no more input to be had, and the buffer no longer
    // describes a complete document, so any further attempt to read will fail
    // rather than silently spinning.
    this.bufferComplete = true;
    this.moreContentExpected = true;
    if (!this.exhausted && typeof this.stream.return === 'function') {
      await this.stream.return(undefined);
    }
  }

  /**
   * Throws if there's any non-whitespace content left in the buffer or the
   * input stream.
   */
  async expectEndOfContent() {
    this.moreContentExpected = false;
    const check = () => {
      this.commit();
      this.skipPastWhitespace();
      if (this.length !== 0) {
        throw new Error(
          `Unexpected trailing content ${JSON.stringify(this.remaining())}`,
        );
      }
    };
    check();
    while (await this.tryToExpandBuffer()) {
      check();
    }
    check();
  }

  /**
   * Tries to read more content into the buffer.
   *
   * Returns false if the stream is exhausted.
   */
  async tryToExpandBuffer() {
    if (this.bufferComplete) {
      if (this.moreContentExpected) {
        throw new Error('Unexpected end of content');
      }
      return false;
    }
    const result = await this.stream.next();
    if (result.done) {
      this.bufferComplete = true;
      this.exhausted = true;
      if (this.moreContentExpected) {
        throw new Error('Unexpected end of content');
      }
      return false;
    }
    this.buffer += result.value;
    return true;
  }

  skipPastWhitespace() {
    let i = this.startIndex;
    while (i < this.buffer.length) {
      const c = this.buffer.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) {
        i++;
      } else {
        break;
      }
    }
    this.startIndex = i;
  }

  /**
   * If the buffer starts with `prefix`, consumes it and returns true.
   */
  tryToTakePrefix(prefix: string): boolean {
    if (this.buffer.startsWith(prefix, this.startIndex)) {
      this.startIndex += prefix.length;
      return true;
    }
    return false;
  }

  /**
   * Tries to take `len` characters from the buffer.
   *
   * If there are fewer than `len` characters in the buffer, returns undefined.
   */
  tryToTake(len: number): string | undefined {
    if (this.length < len) {
      return undefined;
    }
    const result = this.buffer.slice(this.startIndex, this.startIndex + len);
    this.startIndex += len;
    return result;
  }

  /**
   * Tries to take a single character from the buffer and returns its code.
   *
   * If there are no characters in the buffer, returns undefined.
   */
  tryToTakeCharCode(): number | undefined {
    if (this.length === 0) {
      return undefined;
    }
    const code = this.buffer.charCodeAt(this.startIndex);
    this.startIndex++;
    return code;
  }

  /**
   * Consumes and returns the input up to the first quote or backslash.
   *
   * If neither not found, consumes the entire buffer and returns it.
   *
   * Returns a tuple of the consumed content and a boolean indicating whether
   * the pattern was found.
   */
  takeUntilQuoteOrBackslash(): [string, boolean] {
    const buf = this.buffer;
    let i = this.startIndex;
    while (i < buf.length) {
      const c = buf.charCodeAt(i);
      if (c <= 0x1f) {
        throw new Error('Unescaped control character in string');
      }
      if (c === 34 || c === 92) {
        const result = buf.slice(this.startIndex, i);
        this.startIndex = i;
        return [result, true];
      }
      i++;
    }
    const result = buf.slice(this.startIndex);
    this.startIndex = buf.length;
    return [result, false];
  }
}
