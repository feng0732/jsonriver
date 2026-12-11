/**
 * @license
 * Copyright Google LLC
 * SPDX-License-Identifier: BSD-3-Clause
 */

import * as assert from 'node:assert/strict';
import {test, suite} from 'node:test';
import {
  JsonTokenType,
  TokenHandler,
  tokenize as rawTokenize,
} from '../tokenize.js';
import {makeStream, makeStreamOfChunks, toArray} from './utils.js';

async function toFlatArray<T>(iter: AsyncIterable<T[]>): Promise<T[]> {
  return (await toArray(iter)).flat();
}

async function* tokenize(stream: AsyncIterable<string>): AsyncIterable<
  Array<{
    type: JsonTokenType;
    value: string | number | boolean | undefined;
  }>
> {
  class Handler implements TokenHandler {
    tokens: Array<{
      type: JsonTokenType;
      value: string | number | boolean | undefined;
    }> = [];

    handleNull(): void {
      this.tokens.push({type: JsonTokenType.Null, value: undefined});
    }
    handleBoolean(value: boolean): void {
      this.tokens.push({type: JsonTokenType.Boolean, value});
    }
    handleNumber(value: number): void {
      this.tokens.push({type: JsonTokenType.Number, value});
    }
    handleStringStart(): void {
      this.tokens.push({type: JsonTokenType.StringStart, value: undefined});
    }
    handleStringMiddle(value: string): void {
      this.tokens.push({type: JsonTokenType.StringMiddle, value});
    }
    handleStringEnd(): void {
      this.tokens.push({type: JsonTokenType.StringEnd, value: undefined});
    }
    handleArrayStart(): void {
      this.tokens.push({type: JsonTokenType.ArrayStart, value: undefined});
    }
    handleArrayEnd(): void {
      this.tokens.push({type: JsonTokenType.ArrayEnd, value: undefined});
    }
    handleObjectStart(): void {
      this.tokens.push({type: JsonTokenType.ObjectStart, value: undefined});
    }
    handleObjectEnd(): void {
      this.tokens.push({type: JsonTokenType.ObjectEnd, value: undefined});
    }
  }
  const handler = new Handler();
  const tokenizer = rawTokenize(stream, handler);
  while (!tokenizer.isDone()) {
    await tokenizer.pump();
  }
  yield handler.tokens;
}

suite('tokenizeJsonStream', () => {
  test('can tokenize null', async () => {
    const tokens = tokenize(makeStream('null'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.Null, value: undefined},
    ]);
  });
  test('can tokenize empty array', async () => {
    const tokens = tokenize(makeStream('[]'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.ArrayStart, value: undefined},
      {type: JsonTokenType.ArrayEnd, value: undefined},
    ]);
  });
  test('can tokenize array with one element', async () => {
    const tokens = tokenize(makeStream('[null]'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.ArrayStart, value: undefined},
      {type: JsonTokenType.Null, value: undefined},
      {type: JsonTokenType.ArrayEnd, value: undefined},
    ]);
  });
  test('can tokenize array with two elements', async () => {
    const tokens = tokenize(makeStream('[null, true]'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.ArrayStart, value: undefined},
      {type: JsonTokenType.Null, value: undefined},
      {type: JsonTokenType.Boolean, value: true},
      {type: JsonTokenType.ArrayEnd, value: undefined},
    ]);
  });
  test('can tokenize an empty string', async () => {
    const tokens = tokenize(makeStream('""'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.StringStart, value: undefined},
      {type: JsonTokenType.StringEnd, value: undefined},
    ]);
  });
  test('can tokenize a string with one character', async () => {
    const tokens = tokenize(makeStream('"a"'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.StringStart, value: undefined},
      {type: JsonTokenType.StringMiddle, value: 'a'},
      {type: JsonTokenType.StringEnd, value: undefined},
    ]);
  });
  test('can tokenize a chunked string', async () => {
    const tokens = tokenize(makeStream('"', 'a', '"'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.StringStart, value: undefined},
      {type: JsonTokenType.StringMiddle, value: 'a'},
      {type: JsonTokenType.StringEnd, value: undefined},
    ]);
  });
  test('can tokenize a string with two characters', async () => {
    const tokens = tokenize(makeStream('"', 'a', 'b', '"'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.StringStart, value: undefined},
      {type: JsonTokenType.StringMiddle, value: 'a'},
      {type: JsonTokenType.StringMiddle, value: 'b'},
      {type: JsonTokenType.StringEnd, value: undefined},
    ]);
  });
  test('can tokenize a string with escapes', async () => {
    const tokens = tokenize(makeStream(JSON.stringify('"\\\n\u2028\t')));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.StringStart, value: undefined},
      {type: JsonTokenType.StringMiddle, value: '"'},
      {type: JsonTokenType.StringMiddle, value: '\\'},
      {type: JsonTokenType.StringMiddle, value: '\n'},
      {type: JsonTokenType.StringMiddle, value: '\u2028'},
      {type: JsonTokenType.StringMiddle, value: '\t'},
      {type: JsonTokenType.StringEnd, value: undefined},
    ]);
  });
  test('can tokenize an empty object', async () => {
    const tokens = tokenize(makeStream('{}'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.ObjectStart, value: undefined},
      {type: JsonTokenType.ObjectEnd, value: undefined},
    ]);
  });
  test('can tokenize an object with one key-value pair', async () => {
    const tokens = tokenize(makeStream('{"a": null}'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.ObjectStart, value: undefined},
      {type: JsonTokenType.StringStart, value: undefined},
      {type: JsonTokenType.StringMiddle, value: 'a'},
      {type: JsonTokenType.StringEnd, value: undefined},
      {type: JsonTokenType.Null, value: undefined},
      {type: JsonTokenType.ObjectEnd, value: undefined},
    ]);
  });
  test('can tokenize an object with two key-value pairs', async () => {
    const tokens = tokenize(makeStream('{"a": null, "b": true}'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.ObjectStart, value: undefined},
      {type: JsonTokenType.StringStart, value: undefined},
      {type: JsonTokenType.StringMiddle, value: 'a'},
      {type: JsonTokenType.StringEnd, value: undefined},
      {type: JsonTokenType.Null, value: undefined},
      {type: JsonTokenType.StringStart, value: undefined},
      {type: JsonTokenType.StringMiddle, value: 'b'},
      {type: JsonTokenType.StringEnd, value: undefined},
      {type: JsonTokenType.Boolean, value: true},
      {type: JsonTokenType.ObjectEnd, value: undefined},
    ]);
  });
  test('can tokenize a number', async () => {
    const tokens = tokenize(makeStream('123'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.Number, value: 123},
    ]);
  });
  test('can tokenize a number split across chunks', async () => {
    const tokens = tokenize(makeStream('1', '23'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.Number, value: 123},
    ]);
  });
  test('can tokenize a decimal number split across chunks', async () => {
    const tokens = tokenize(makeStream('3.', '14'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.Number, value: 3.14},
    ]);
  });
  test('can tokenize a negative number', async () => {
    const tokens = tokenize(makeStream('-42'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.Number, value: -42},
    ]);
  });
  test('can tokenize a number with exponent', async () => {
    const tokens = tokenize(makeStream('6.02e23'));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.Number, value: 6.02e23},
    ]);
  });
  test('can tokenize a long number split across many chunks', async () => {
    const digits = '1'.repeat(100_000);
    const tokens = tokenize(makeStreamOfChunks(digits, 16));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.Number, value: Number(digits)},
    ]);
  });
  test('can tokenize a long number ending on a chunk boundary', async () => {
    // The terminator arrives in a separate chunk from the last digit.
    const digits = '9'.repeat(1_000);
    const tokens = tokenize(makeStreamOfChunks(`[${digits},0]`, 16));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.ArrayStart, value: undefined},
      {type: JsonTokenType.Number, value: Number(digits)},
      {type: JsonTokenType.Number, value: 0},
      {type: JsonTokenType.ArrayEnd, value: undefined},
    ]);
  });
  test('can tokenize a long number followed by whitespace in chunks', async () => {
    const digits = '3'.repeat(10_000);
    const tokens = tokenize(makeStreamOfChunks(`[${digits}\t\n  ]`, 16));
    assert.deepEqual(await toFlatArray(tokens), [
      {type: JsonTokenType.ArrayStart, value: undefined},
      {type: JsonTokenType.Number, value: Number(digits)},
      {type: JsonTokenType.ArrayEnd, value: undefined},
    ]);
  });

  test('buffer does not grow with whitespace between values', async () => {
    // Regression test: while waiting for more input, consumed content
    // (whitespace in particular) must be dropped from the buffer rather than
    // accumulating for the lifetime of the parse.
    const whitespaceChunks = 4_096; // 4 MiB of whitespace at 1 KiB each
    const chunkSize = 1_024;
    const whitespace = ' '.repeat(chunkSize);
    let maxBufferedLength = 0;
    let nextChunk = 0;
    // A hand-written iterator (rather than an async generator) so that we can
    // inspect the tokenizer's buffer right before each new chunk is supplied.
    const stream: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          maxBufferedLength = Math.max(
            maxBufferedLength,
            tokenizer.input.length,
          );
          if (nextChunk === 0) {
            nextChunk++;
            return Promise.resolve({done: false, value: '[1,'});
          }
          if (nextChunk <= whitespaceChunks) {
            nextChunk++;
            return Promise.resolve({done: false, value: whitespace});
          }
          if (nextChunk === whitespaceChunks + 1) {
            nextChunk++;
            return Promise.resolve({done: false, value: '2]'});
          }
          return Promise.resolve({done: true, value: undefined});
        },
      }),
    };
    const tokenizer = rawTokenize(stream, {
      handleNull() {},
      handleBoolean() {},
      handleNumber() {},
      handleStringStart() {},
      handleStringMiddle() {},
      handleStringEnd() {},
      handleArrayStart() {},
      handleArrayEnd() {},
      handleObjectStart() {},
      handleObjectEnd() {},
    });
    while (!tokenizer.isDone()) {
      await tokenizer.pump();
    }
    assert.ok(
      maxBufferedLength <= chunkSize * 2,
      `Retained ${maxBufferedLength} chars, expected at most ${chunkSize * 2}`,
    );
  });
});
