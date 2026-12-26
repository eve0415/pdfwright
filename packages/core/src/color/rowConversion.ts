import { allocate } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { optionalCurrentMeter } from '../operation/operation.ts';

// CWE-770: an evaluation took 370 to 520 ns on Node 26, as inflating 75 to 100 bytes does. The charge is less than half of that, because a grainy photograph evaluates a colour for every other pixel, which 64 bytes for each byte of its file, the default allowance of an operation, have to take in.
const EVALUATION_BYTES = 32;
// The evaluations charged together, some 2 ms of them, so that a row of any width asks the budget as it goes on.
const CHARGED_TOGETHER = 4096;

/** Charges the running operation, if any, for `count` colours that a profile was evaluated for. */
export const chargeEvaluations = (count: number): void => {
  optionalCurrentMeter()?.charge(count * EVALUATION_BYTES);
};

/** Charges the colours that converting one row of pixels evaluates to the running operation, if any, a few thousand at a time. */
export class EvaluationCharge {
  private pending = 0;

  /** Counts one evaluated colour. */
  add(): void {
    this.pending++;
    if (this.pending === CHARGED_TOGETHER) {
      this.end();
    }
  }

  /** Charges those not charged yet. */
  end(): void {
    chargeEvaluations(this.pending);
    this.pending = 0;
  }
}

/** Converts `pixels` pixels of 8-bit or 16-bit interleaved components from one row buffer into another, each of which must hold them. */
export interface RowConverters {
  readonly convertRow8: (input: Uint8Array, output: Uint8Array, pixels: number) => void;
  readonly convertRow16: (input: Uint16Array, output: Uint16Array, pixels: number) => void;
}

const cacheKey = (red: number, green: number, blue: number): number => red * 65_536 + green * 256 + blue;
// Fibonacci hashing: the top 16 bits of the key times 2^32 divided by the golden ratio spread neighbouring colours across the cache's 65,536 slots.
const cacheSlot = (red: number, green: number, blue: number): number => Math.imul(cacheKey(red, green, blue), 0x9e_37_79_b1) >>> 16;

// A direct-mapped RGB8→CMYK8 cache uses 65,536 keys and 65,536 packed outputs, 512 KiB total.
interface RowCache {
  readonly keys: Uint32Array;
  readonly packed: Uint32Array;
}

const createRowCache = (): RowCache => {
  const keys = allocate(Uint32Array, 65_536, "a row converter's colour keys");
  // No RGB8 colour has this key, so every slot starts empty.
  keys.fill(0xff_ff_ff_ff);
  return { keys, packed: allocate(Uint32Array, 65_536, "a row converter's cached colours") };
};

export const createRowConverters = (
  convert: (input: Float64Array, output: Float64Array) => void,
  inputChannels: number,
  outputChannels: number,
): RowConverters => {
  const inputPixel = new Float64Array(inputChannels);
  const outputPixel = new Float64Array(outputChannels);
  // Made on the first 8-bit row, so a converter that converts none holds none of it.
  let rowCache: RowCache | undefined;

  const validate = (inputLength: number, outputLength: number, pixels: number): void => {
    if (!Number.isSafeInteger(pixels) || pixels < 0 || pixels * inputChannels > inputLength || pixels * outputChannels > outputLength) {
      throw new InvalidArgumentError('colour row buffers do not hold the requested pixels');
    }
  };

  return {
    convertRow8(input, output, pixels) {
      validate(input.length, output.length, pixels);
      const cache = inputChannels === 3 && outputChannels === 4 ? (rowCache ??= createRowCache()) : undefined;
      const charge = new EvaluationCharge();
      for (let pixel = 0; pixel < pixels; pixel++) {
        const source = pixel * inputChannels;
        const destination = pixel * outputChannels;
        const red = input[source] ?? 0;
        const green = input[source + 1] ?? 0;
        const blue = input[source + 2] ?? 0;
        const key = cacheKey(red, green, blue);
        const slot = cacheSlot(red, green, blue);
        const cached = cache?.keys[slot] === key ? cache.packed[slot] : undefined;
        if (cached !== undefined) {
          output[destination] = Math.floor(cached / 16_777_216) % 256;
          output[destination + 1] = Math.floor(cached / 65_536) % 256;
          output[destination + 2] = Math.floor(cached / 256) % 256;
          output[destination + 3] = cached % 256;
          continue;
        }
        for (let channel = 0; channel < inputChannels; channel++) {
          inputPixel[channel] = (input[source + channel] ?? 0) / 255;
        }
        convert(inputPixel, outputPixel);
        charge.add();
        for (let channel = 0; channel < outputChannels; channel++) {
          output[destination + channel] = Math.round((outputPixel[channel] ?? 0) * 255);
        }
        if (cache !== undefined) {
          cache.keys[slot] = key;
          cache.packed[slot] =
            (output[destination] ?? 0) * 16_777_216 +
            (output[destination + 1] ?? 0) * 65_536 +
            (output[destination + 2] ?? 0) * 256 +
            (output[destination + 3] ?? 0);
        }
      }
      charge.end();
    },
    convertRow16(input, output, pixels) {
      validate(input.length, output.length, pixels);
      const charge = new EvaluationCharge();
      for (let pixel = 0; pixel < pixels; pixel++) {
        const source = pixel * inputChannels;
        const destination = pixel * outputChannels;
        // A pixel of the colour before it takes what that one gave, so that a flat area costs one evaluation.
        let evaluate = pixel === 0;
        for (let channel = 0; channel < inputChannels; channel++) {
          const value = input[source + channel] ?? 0;
          evaluate ||= value !== input[source + channel - inputChannels];
          inputPixel[channel] = value / 65_535;
        }
        if (evaluate) {
          convert(inputPixel, outputPixel);
          charge.add();
        }
        for (let channel = 0; channel < outputChannels; channel++) {
          output[destination + channel] = Math.round((outputPixel[channel] ?? 0) * 65_535);
        }
      }
      charge.end();
    },
  };
};
