import type { Arbitrary } from 'fast-check';

import * as fc from 'fast-check';

export const spanCuts: Arbitrary<Array<number>> = fc.array(fc.nat(), { minLength: 1, maxLength: 4 });

export const spanKinds = ['length', 'subarray', 'species'] as const;
type SpanKind = (typeof spanKinds)[number] | 'detached';

export const hostileSpan = (bytes: Uint8Array, kind: SpanKind): Uint8Array<ArrayBuffer> => {
  class WrongLength extends Uint8Array<ArrayBuffer> {
    private reads = 0;

    private readSpan(): void {
      if (++this.reads > 24) {
        throw new RangeError('span read repeatedly');
      }
    }

    override get length(): number {
      this.readSpan();
      return super.length + 1;
    }

    override subarray(start?: number, end?: number): Uint8Array<ArrayBuffer> {
      this.readSpan();
      return super.subarray(start, end);
    }
  }

  class Empty extends Uint8Array<ArrayBuffer> {
    private reads = 0;

    override subarray(): Uint8Array<ArrayBuffer> {
      if (++this.reads > 20) {
        throw new RangeError('span subarray read repeatedly');
      }
      return new Uint8Array();
    }
  }

  const WrongBytes: typeof Uint8Array = new Proxy(Uint8Array, {
    construct: (_, args: ReadonlyArray<unknown>) => new Uint8Array(typeof args[2] === 'number' ? args[2] : 0),
  });

  class Other extends Uint8Array<ArrayBuffer> {
    static get [Symbol.species](): typeof Uint8Array {
      return WrongBytes;
    }
  }

  class Transferable extends Uint8Array<ArrayBuffer> {
    override get length(): number {
      if (this.buffer.detached) {
        throw new TypeError('span buffer detached');
      }
      return super.length;
    }
  }

  const Constructor = { length: WrongLength, subarray: Empty, species: Other, detached: Transferable }[kind];
  const span = new Constructor(new ArrayBuffer(bytes.length + 4), 2, bytes.length);
  span.set(bytes);
  return span;
};
