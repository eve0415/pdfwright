import type { DocumentInternals } from '../document/documentInternals.ts';
import type { HeldCount } from '../error/heldCount.ts';
import type { Bounded, BoundedFunction } from '../function/boundedFunction.ts';
import type { CalculatorWord } from '../function/calculatorFunction.ts';
import type { FunctionResolver, PdfFunction } from '../function/pdfFunction.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { ObjectReader } from './defaultColorSpace.ts';

import { HeldMirror, TakenCount } from '../error/heldCount.ts';
import { ParseError } from '../error/parseError.ts';
import { unreadable } from '../error/unreadable.ts';
import { decodedData } from '../filter/readStream.ts';
import { boundedReal, createBoundedFunctionReader } from '../function/boundedFunction.ts';
import { readCalculatorProgram } from '../function/calculatorFunction.ts';
import { pdfFunctionReader, PRECHARGED_INPUTS, SAMPLE_BYTES } from '../function/pdfFunction.ts';
import { numberOf } from '../object/objectValues.ts';
import { forEachEntry } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

import { colorSpaceFamily, componentCount, componentRanges } from './defaultColorSpace.ts';

/** The colour a tint transform gives: the alternate space, as read, and its components. */
export interface AlternateColour {
  readonly space: PdfObject | undefined;
  readonly components: ReadonlyArray<number>;
}

/** What a tint transform gives for one set of tints: its outputs and the same on bounds, or undefined for a transform that cannot be evaluated at them. */
interface Evaluation {
  readonly outputs: ReadonlyArray<number>;
  readonly bounded: ReadonlyArray<Bounded> | undefined;
}

/** A built tint transform, the same on bounds, the bytes each evaluation charges to the operation (`evaluationCost`), the bytes it is counted as holding (`KEPT_BUILT_BYTES`), its evaluations so far by their tints and the numbers they hold, and the last tints it was asked for with their evaluation. */
interface Built {
  readonly evaluate: PdfFunction;
  readonly bounded: BoundedFunction;
  readonly cost: number;
  readonly bytes: number;
  readonly evaluations: Map<string, Evaluation | undefined>;
  numbers: number;
  last: { readonly tints: ReadonlyArray<number>; readonly evaluation: Evaluation | undefined } | undefined;
}

/** Where an instance keeps what building a space's transform gave, until the bound on kept bytes drops it and leaves `dropped` in its place. */
interface Slot {
  built: Built | undefined | 'dropped';
}

/** What an object a transform read is counted as holding (`countedObject`), and the values in it. */
export interface Counted {
  readonly bytes: number;
  readonly values: number;
}

const FUNCTION_TYPE = pdfName('FunctionType').bytes;
// How far apart, as a part of a component's range, renderers may compute a component that is reported.
const NEAR = 2 ** -12;
const SIZE = pdfName('Size').bytes;
const RANGE = pdfName('Range').bytes;
const BITS_PER_SAMPLE = pdfName('BitsPerSample').bytes;
const C0 = pdfName('C0').bytes;
const FUNCTIONS = pdfName('Functions').bytes;
const DOMAIN = pdfName('Domain').bytes;
// The processed bytes an evaluation charges, measured to follow the time it takes whatever the functions' types: for the work of an evaluation besides its functions; for an evaluation that fails, which builds an error; for each output of a sampled function, which it also reads on bounds, and each of the 2^m samples it interpolates for it and each bit and input of each; for each output of an exponential function; for a stitching function, for each of its subfunctions, whose Bounds it searches on bounds too, and for each output of its Range, which it clips and checks on bounds; for each byte of a calculator program, for each of its inputs and outputs, which it clips and copies, and for each operator in it that does more than one step of arithmetic.
export const EVALUATION_BYTES = 192;
export const FAILED_EVALUATION_BYTES = 512;
const SAMPLED_OUTPUT_BYTES = 64;
const EXPONENTIAL_OUTPUT_BYTES = 96;
const STITCHING_BYTES = 16;
const SUBFUNCTION_BYTES = 5;
const STITCHING_RANGE_BYTES = 16;
const PROGRAM_BYTES = 3;
const PROGRAM_VALUE_BYTES = 16;
// roll moves up to the 100 values a stack holds; and, or and xor on integers run a loop over 32 bits; an arithmetic operator computes its result and its bounds, each rounded.
const OPERATOR_BYTES: ReadonlyMap<string, number> = new Map([
  ['roll', 256],
  ['and', 24],
  ['or', 24],
  ['xor', 24],
  ...[
    'abs',
    'add',
    'atan',
    'ceiling',
    'cos',
    'cvi',
    'cvr',
    'div',
    'exp',
    'floor',
    'idiv',
    'ln',
    'log',
    'mod',
    'mul',
    'neg',
    'round',
    'sin',
    'sqrt',
    'sub',
    'truncate',
  ].map(word => [word, 8] as const),
]);
// The bytes each lookup of an evaluation charges for each tint: comparing it with the last tints, and spelling it in the key of the evaluations kept.
const COMPARED_TINT_BYTES = 1;
const KEYED_TINT_BYTES = 4;
// The evaluations one instance keeps, and the numbers they hold in all: their tints, outputs and the two bounds of each output.
const MAX_EVALUATIONS = 4096;
const MAX_EVALUATION_NUMBERS = 65_536;
// What a kept evaluation is counted at under a held-bytes ledger, beside EVALUATION_NUMBER_HELD_BYTES for each number it holds: 640 and 16, above the 741 bytes an evaluation of 13 numbers of a Separation space, 555 of 14 of a DeviceN space of two colorants and 1,218 of 44 of one of 32, at most, that 1,000 to 4,095 evaluations kept held on Node 26, measured as heap used plus ArrayBuffers after a forced collection.
const EVALUATION_HELD_BYTES = 640;
const EVALUATION_NUMBER_HELD_BYTES = 16;
// The bytes the built transforms one instance keeps are counted as holding in all, the one used last counted inside it but kept whatever its count, as a multiple of the document's `maxDecodedBytes`, so that the transforms of about four of the largest tables a stream may decode stay kept together; and what each is counted as holding, measured to cover its heap, apart from arrays nested hundreds of levels deep, which hold up to about 1.3 times their count: for the transform, for each function object it reads, for each byte of a calculator program besides its data, which is held read into words twice, for the function and on bounds, and for each value of the objects it reads (`countedObject`); the decoded data of each stream it reads counts once.
const KEPT_DECODED_LIMITS = 4;
const KEPT_BUILT_BYTES = 4096;
const KEPT_FUNCTION_BYTES = 3072;
const KEPT_PROGRAM_BYTES = 23;
const KEPT_VALUE_BYTES = 160;
const KEPT_DICTIONARY_BYTES = 352;
const KEPT_STRING_BYTES = 256;
const KEPT_KEY_BYTES = 64;

// What a transform is counted as holding for an object it read: KEPT_DICTIONARY_BYTES for each dictionary in it, a stream's included, KEPT_STRING_BYTES for each string, KEPT_VALUE_BYTES for each other value, the entries of its arrays included, KEPT_KEY_BYTES for each key of a dictionary, and one for each byte of its strings, names and keys; an indirect object it names counts where it is read, and a stream's data where it is decoded.
export const countedObject = (object: PdfObject): Counted => {
  let bytes = 0;
  let values = 0;
  const pending: Array<PdfObject> = [object];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    values++;
    bytes += item.kind === 'dictionary' || item.kind === 'stream' ? KEPT_DICTIONARY_BYTES : item.kind === 'string' ? KEPT_STRING_BYTES : KEPT_VALUE_BYTES;
    if (item.kind === 'string' || item.kind === 'name') {
      bytes += item.bytes.byteLength;
    } else if (item.kind === 'array') {
      for (const entry of item.items) {
        pending.push(entry);
      }
    } else if (item.kind === 'dictionary' || item.kind === 'stream') {
      forEachEntry(item.kind === 'stream' ? item.dictionary : item.entries, (name, value) => {
        bytes += KEPT_KEY_BYTES + name.byteLength;
        pending.push(value);
      });
    }
  }
  return { bytes, values };
};

// The tints exactly, -0 apart from 0, since String gives each other number its own shortest round-trip spelling.
const tintsKey = (tints: ReadonlyArray<number>): string => tints.map(tint => (Object.is(tint, -0) ? '-0' : String(tint))).join(' ');

// The bytes a calculator program's operators charge beyond its length, each word counted as the program reads it, comments removed.
const operatorCost = (words: ReadonlyArray<CalculatorWord>): number =>
  words.reduce((sum, word) => sum + (typeof word === 'string' ? (OPERATOR_BYTES.get(word) ?? 0) : operatorCost(word.words)), 0);

/**
 * The processed bytes one evaluation of a function that a function reader has built charges, besides EVALUATION_BYTES: each of the n outputs of a sampled function of m inputs and its 2^m × (BitsPerSample + m) sample bits and inputs (ISO 32000-1:2008, 7.10.2), or where m is past PRECHARGED_INPUTS each input, the evaluation itself charging for the samples it reads, each output of an exponential function, its C0 or one where C0 is absent or null (7.10.3), a stitching function, each of its subfunctions and each output of its Range plus its costliest subfunction, the one an evaluation evaluates (7.10.4, and 7.10.1, Table 38, for the Range that clips every function's outputs), and each byte, input and output and costly operator of a calculator program, `streams` giving each stream's decoded data (7.10.5).
 * Each object, and each Functions array however many stitching functions share it, is costed once, one processed byte for each object and each array entry walked, so that the walk is linear in the graph.
 * `kept` gains the bytes each function object and each calculator program are counted as holding (`KEPT_FUNCTION_BYTES`, `KEPT_PROGRAM_BYTES`).
 */
export const evaluationCost = (
  value: PdfObject,
  resolve: FunctionResolver,
  streams: WeakMap<PdfObject, Uint8Array>,
  known: Map<PdfObject, number>,
  kept: { bytes: number },
): number => {
  const object = value.kind === 'reference' ? resolve(value) : value;
  const cached = known.get(object);
  if (cached !== undefined) {
    return cached;
  }
  currentMeter().charge(1);
  kept.bytes += KEPT_FUNCTION_BYTES;
  // 7.3.7: a null value, direct or through a reference, is an absent entry.
  const entry = (dictionary: PdfDictionaryEntries | undefined, key: Uint8Array): PdfObject | undefined => {
    const item = dictionary?.get(key);
    const direct = item?.kind === 'reference' ? resolve(item) : item;
    return direct?.kind === 'null' ? undefined : direct;
  };
  const dictionary = object.kind === 'stream' ? object.dictionary : object.kind === 'dictionary' ? object.entries : undefined;
  const items = (key: Uint8Array): ReadonlyArray<PdfDirectObject> => {
    const item = entry(dictionary, key);
    return item?.kind === 'array' ? item.items : [];
  };
  let cost = 0;
  const type = numberOf(entry(dictionary, FUNCTION_TYPE));
  if (type === 0) {
    const inputs = items(SIZE).length;
    const outputs = items(RANGE).length / 2;
    const samples = inputs > PRECHARGED_INPUTS ? 0 : 2 ** inputs * ((numberOf(entry(dictionary, BITS_PER_SAMPLE)) ?? 0) + inputs);
    cost = outputs * (SAMPLED_OUTPUT_BYTES + SAMPLE_BYTES * samples) + (inputs > PRECHARGED_INPUTS ? SAMPLE_BYTES * inputs : 0);
  } else if (type === 2) {
    cost = EXPONENTIAL_OUTPUT_BYTES * (entry(dictionary, C0) === undefined ? 1 : items(C0).length);
  } else if (type === 3) {
    const functions = entry(dictionary, FUNCTIONS);
    const subfunctions = functions?.kind === 'array' ? functions.items : [];
    let costliest = functions === undefined ? 0 : known.get(functions);
    if (costliest === undefined && functions !== undefined) {
      currentMeter().charge(subfunctions.length);
      costliest = subfunctions.reduce((most, item) => Math.max(most, evaluationCost(item, resolve, streams, known, kept)), 0);
      known.set(functions, costliest);
    }
    cost = STITCHING_BYTES + SUBFUNCTION_BYTES * subfunctions.length + (STITCHING_RANGE_BYTES * items(RANGE).length) / 2 + (costliest ?? 0);
  } else if (type === 4) {
    const program = streams.get(object);
    kept.bytes += KEPT_PROGRAM_BYTES * (program?.length ?? 0);
    cost =
      (program === undefined ? 0 : program.length * PROGRAM_BYTES + operatorCost(readCalculatorProgram(program))) +
      PROGRAM_VALUE_BYTES * ((items(DOMAIN).length + items(RANGE).length) / 2);
  }
  known.set(object, cost);
  return cost;
};

/**
 * Whether a component of an alternate colour is the one every renderer computes, within what the walk reports: its bounds lie within the component's range, so that no renderer clamps it, and either every arithmetic gives the same value, or every one gives a value strictly inside the range within NEAR × the range of the others, which differ by rounding only.
 */
export const agrees = (value: number, bounds: Bounded | undefined, minimum: number, maximum: number): boolean =>
  bounds !== undefined &&
  bounds.low >= minimum &&
  bounds.high <= maximum &&
  bounds.low <= value &&
  value <= bounds.high &&
  (bounds.low === bounds.high || (bounds.low > minimum && bounds.high < maximum && bounds.high - bounds.low <= (maximum - minimum) * NEAR));

/**
 * Evaluates the tint transforms of Separation and DeviceN colour spaces, building each space's function once and charging each evaluation to the operation's processed bytes.
 * Each tint transform is evaluated once for each set of tints: the instance keeps up to 4,096 evaluations, holding up to 65,536 numbers in all, and evaluates and charges the others each time. A tint transform that is indirect is known by its object number and generation, so that spaces naming it share what was kept, and a direct one in an indirect space by the space's, so that parsing either again finds what was kept; an edit of the document's objects drops everything kept.
 * The built transforms kept are counted as holding at most `maxKeptBytes` in all, by default four times the document's `maxDecodedBytes` (64 MiB at the default limits), the one used last counted inside it but kept even when it alone counts more: 4,096 bytes for each, 3,072 for each function object it reads, 352 for each dictionary, 256 for each string and 160 for each other value of the objects it reads, 64 for each key and one for each byte of their strings, names and keys, the decoded data of each stream it reads and 23 more for each byte of a calculator program. Past the bound the least recently used are dropped with their evaluations, and a transform dropped is built, charged and evaluated again on its next use, giving the same colours, and also charges one byte for each value of the objects it reads, which the document's cache may give it without a charge. A transform that cannot be built holds nothing and is kept whatever the bound.
 */
export class TintTransforms {
  private readonly document: DocumentInternals;
  private readonly read: ObjectReader;
  private readonly maxKeptBytes: number;
  // Built transforms by the indirect function or, for a direct function, the indirect space they come from, which stays the same object however often the document parses it again, and by space object for a direct space with a direct function. An entry under a reference always reflects what that reference resolves to at the current object revision: a function is built through the resolver, which reads its current body, a caller passes a space's reference only for a space it read at the current revision, and an edit drops every entry.
  private keyed = new Map<string, Slot>();
  private direct = new WeakMap<PdfObject, Slot>();
  // What each object read is counted as holding, walked once for each parsed object, a stream known by its dictionary since each build decodes it into a new object, and the values walked in all. An edit keeps it: an edit stores new objects and changes none in place, so a count kept for an object stays true.
  private readonly counted = new WeakMap<object, Counted>();
  private walked = 0;
  // The slots of built transforms, least recently used first, the bytes they are counted as holding, and the slot used last among them.
  private held = new Set<Slot>();
  private heldBytes = 0;
  private newest: Slot | undefined = undefined;
  private evaluations = 0;
  private numbers = 0;
  private revision: number;
  private readonly heldCount: HeldMirror;
  // The `held` the instance was given, through which each build takes the buffers its decodes write until the transform it built is taken at what it counts.
  private readonly decodeHeld: HeldCount | undefined;

  /**
   * Given `held`, the instance takes through it what the transforms it keeps are counted as holding (`keptBytes`), with EVALUATION_HELD_BYTES for each evaluation kept and EVALUATION_NUMBER_HELD_BYTES for each number the evaluations hold, before it keeps a transform or an evaluation, gives back what it drops, and gives back the rest at `releaseHeld` (CWE-770). While it builds a transform it takes through it each buffer the decode of a stream the transform reads writes, before it is allocated, as decodedData takes them, and keeps the decoded data taken until it takes the transform, which counts the data, in its place, so that a stream past the room left is refused before its bytes are; a build that fails gives back what it took. The transforms are taken at what they count, which 300 distinct transforms of Type 2, calculator, sampled and stitching functions, some with arrays of 1,000 numbers or 300 dictionaries they do not use, held at most 0.84 times of on Node 26, measured as heap used plus ArrayBuffers after a forced collection.
   */
  constructor(document: DocumentInternals, read: ObjectReader, maxKeptBytes: number = KEPT_DECODED_LIMITS * document.maxDecodedBytes, held?: HeldCount) {
    this.document = document;
    this.read = read;
    this.maxKeptBytes = maxKeptBytes;
    this.revision = document.objects.objectRevision;
    this.heldCount = new HeldMirror(held);
    this.decodeHeld = held;
  }

  /** Gives back what the instance took through `held`, when the call ends. */
  releaseHeld(): void {
    this.heldCount.to(0);
  }

  // Takes through `held` what the kept transforms and evaluations are counted at, with `bytes` and `evaluations` evaluations holding `numbers` numbers about to be kept beside them.
  private hold(bytes = 0, evaluations = 0, numbers = 0): void {
    this.heldCount.to(
      this.heldBytes + bytes + (this.evaluations + evaluations) * EVALUATION_HELD_BYTES + (this.numbers + numbers) * EVALUATION_NUMBER_HELD_BYTES,
    );
  }

  /** The bytes the built transforms kept are counted as holding in all. */
  get keptBytes(): number {
    return this.heldBytes;
  }

  /** The values the instance has walked to count what the objects its transforms read hold, each parsed object once. */
  get walkedValues(): number {
    return this.walked;
  }

  private count(object: PdfObject): Counted {
    const key = object.kind === 'stream' ? object.dictionary : object;
    let known = this.counted.get(key);
    if (known === undefined) {
      known = countedObject(object);
      this.walked += known.values;
      this.counted.set(key, known);
    }
    return known;
  }

  // Drops the least recently used transforms while they hold more than the bound, never `kept`, the one just built: a transform dropped takes its evaluations with it, and is built again on its next use.
  private trim(kept: Slot): void {
    for (const slot of this.held) {
      if (this.heldBytes <= this.maxKeptBytes || slot === kept) {
        return;
      }
      const { built } = slot;
      this.held.delete(slot);
      if (typeof built === 'object') {
        this.heldBytes -= built.bytes;
        this.evaluations -= built.evaluations.size;
        this.numbers -= built.numbers;
      }
      slot.built = 'dropped';
    }
  }

  // The space's tint transform, built once whether or not it can be read, unless the bound drops it: a function that fails to build is not kept by a function reader, and building it again on every call would count its objects again. An edit of the document's objects drops every transform and evaluation kept, since any object a transform reads may have changed.
  private transform(space: PdfObject & { readonly kind: 'array' }, reference: PdfReference | undefined): Built | undefined {
    if (this.document.objects.objectRevision !== this.revision) {
      this.revision = this.document.objects.objectRevision;
      this.keyed = new Map();
      this.direct = new WeakMap();
      this.held = new Set();
      this.heldBytes = 0;
      this.newest = undefined;
      this.evaluations = 0;
      this.numbers = 0;
      this.hold();
    }
    const value = space.items[3];
    // A transform depends only on its function, so spaces that name one indirect function share its transform; a direct function is known by its indirect space.
    const key =
      value?.kind === 'reference'
        ? `function ${String(value.objectNumber)} ${String(value.generation)}`
        : reference !== undefined
          ? `space ${String(reference.objectNumber)} ${String(reference.generation)}`
          : undefined;
    const slot = key === undefined ? this.direct.get(space) : this.keyed.get(key);
    if (slot !== undefined && slot.built !== 'dropped') {
      if (slot !== this.newest && this.held.delete(slot)) {
        this.held.add(slot);
        this.newest = slot;
      }
      return slot.built;
    }
    const { document } = this;
    const streams = new WeakMap<PdfObject, Uint8Array>();
    // The decoded data of each stream read, and what the functions read are counted as holding besides.
    const held = { bytes: KEPT_BUILT_BYTES };
    const resolved = new Map<string, PdfObject>();
    // Each buffer the decodes write, taken before it is allocated, and the decoded data, kept taken until the transform built is taken at what it counts, the data among it; a build that fails gives it all back.
    const taken = this.decodeHeld === undefined ? undefined : new TakenCount(this.decodeHeld);
    // A stream that cannot be decoded is a function that cannot be read.
    const decode = (value: PdfDirectObject): PdfObject => {
      // A function object a renderer fails to read makes it refuse the whole function, as Ghostscript 10.05.1 does for a number of 256 characters or more.
      if (value.kind === 'reference' && !document.objects.spelling(value.objectNumber).regular) {
        throw new ParseError('an object of a tint transform is not regularly written', 0);
      }
      const object = document.objects.deref(value);
      if (object?.kind !== 'stream') {
        return object ?? { kind: 'null' };
      }
      const data = decodedData(document, object, taken);
      if (typeof data === 'string') {
        throw new ParseError(`a tint transform cannot be decoded: ${data}`, 0);
      }
      const decoded: PdfObject = { kind: 'stream', dictionary: object.dictionary, data };
      streams.set(decoded, data);
      held.bytes += data.byteLength;
      return decoded;
    };
    // Each object is read and decoded once, for the function and for its bounds.
    const resolve: FunctionResolver = value => {
      const key = value.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)}` : undefined;
      const known = key === undefined ? undefined : resolved.get(key);
      if (known !== undefined) {
        return known;
      }
      const object = decode(value);
      if (key !== undefined) {
        resolved.set(key, object);
      }
      return object;
    };
    let built: Built | undefined;
    try {
      const evaluate = value === undefined ? undefined : pdfFunctionReader(resolve)(value);
      if (evaluate !== undefined && value !== undefined) {
        const bounded = createBoundedFunctionReader(resolve)(value);
        const cost = EVALUATION_BYTES + evaluationCost(value, resolve, streams, new Map(), held);
        // The objects read, which the functions built hold, the function object of a direct transform among them.
        let values = 0;
        for (const object of [...(value.kind === 'reference' ? [] : [value]), ...resolved.values()]) {
          const counted = this.count(object);
          held.bytes += counted.bytes;
          values += counted.values;
        }
        // A transform built again after the bound dropped it may read its objects from the document's cache, which charges nothing for them, so it charges one byte for each value they hold, which its function readers read again.
        if (slot?.built === 'dropped') {
          currentMeter().charge(values);
        }
        built = { evaluate, bounded, cost, bytes: held.bytes, evaluations: new Map(), numbers: 0, last: undefined };
      }
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
    } finally {
      if (built === undefined) {
        taken?.release(taken.bytes);
      }
    }
    const kept: Slot = { built };
    if (key === undefined) {
      this.direct.set(space, kept);
    } else {
      this.keyed.set(key, kept);
    }
    if (built !== undefined) {
      taken?.release(taken.bytes);
      this.hold(built.bytes);
      this.held.add(kept);
      this.heldBytes += built.bytes;
      this.newest = kept;
      this.trim(kept);
      this.hold();
    }
    return built;
  }

  /**
   * The colour that `tints` in a Separation or DeviceN space give in its alternate space (ISO 32000-1:2008, 8.6.6.4 and 8.6.6.5): the tint transform "shall be called with a tint value and shall return the corresponding colour component values", one value for each colorant.
   * Undefined for another space, a number of tints the space does not take, a transform that cannot be read or evaluated or gives a number of outputs the alternate space does not take, a transform outside the regular class of `createBoundedFunctionReader` or a tint it does not admit, a transform with an indirect object that is not regularly written, and a component that `agrees` does not accept. A transform past the limits of PDF functions, or evaluations past the operation's processed bytes, throw ResourceLimitError.
   * `reference`, when given, is the indirect object `space` was read from at the document's current object revision.
   */
  alternate(space: PdfObject | undefined, tints: ReadonlyArray<number>, reference?: PdfReference): AlternateColour | undefined {
    const family = colorSpaceFamily(this.read, space);
    if (space?.kind !== 'array' || (family !== 'Separation' && family !== 'DeviceN')) {
      return undefined;
    }
    const colorants = this.read(space.items[1]);
    const inputs = family === 'Separation' ? 1 : colorants?.kind === 'array' ? colorants.items.length : 0;
    const alternate = this.read(space.items[2]);
    const count = componentCount(this.read, alternate);
    const transform = this.transform(space, reference);
    if (tints.length !== inputs || count === undefined || transform === undefined) {
      return undefined;
    }
    const evaluation = this.evaluation(transform, tints);
    if (evaluation === undefined) {
      return undefined;
    }
    const { outputs, bounded } = evaluation;
    const ranges = outputs.length === count ? componentRanges(this.read, alternate) : undefined;
    if (ranges === undefined || bounded?.length !== outputs.length) {
      return undefined;
    }
    const components = [...outputs];
    const agreed = components.every((value, index) => agrees(value, bounded[index], ranges[index * 2] ?? 0, ranges[index * 2 + 1] ?? 1));
    return agreed ? { space: alternate, components } : undefined;
  }

  // The transform's evaluation at the tints: the one kept, or a new one, charged to the operation and kept while the instance holds fewer than its limits; a function is the same for the same tints, so a kept evaluation is the one evaluating again gives. Every lookup charges for comparing the tints with the last kept ones it was asked for, and one that differs for spelling them in a key.
  private evaluation(transform: Built, tints: ReadonlyArray<number>): Evaluation | undefined {
    const meter = currentMeter();
    meter.charge(COMPARED_TINT_BYTES * tints.length);
    const { last } = transform;
    if (last?.tints.length === tints.length && last.tints.every((tint, index) => Object.is(tint, tints[index]))) {
      return last.evaluation;
    }
    meter.charge(KEYED_TINT_BYTES * tints.length);
    const key = tintsKey(tints);
    const known = transform.evaluations.get(key);
    if (known !== undefined || transform.evaluations.has(key)) {
      transform.last = { tints: [...tints], evaluation: known };
      return known;
    }
    currentMeter().charge(transform.cost);
    let outputs: ReadonlyArray<number> | undefined;
    try {
      outputs = transform.evaluate(tints);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      currentMeter().charge(FAILED_EVALUATION_BYTES);
    }
    let evaluation: Evaluation | undefined;
    if (outputs !== undefined) {
      const bounds = tints.map(tint => boundedReal(tint));
      evaluation = { outputs, bounded: bounds.every(value => value !== undefined) ? transform.bounded(bounds) : undefined };
    }
    const numbers = tints.length + (evaluation === undefined ? 0 : evaluation.outputs.length + 2 * (evaluation.bounded?.length ?? 0));
    if (this.evaluations < MAX_EVALUATIONS && this.numbers + numbers <= MAX_EVALUATION_NUMBERS) {
      this.hold(0, 1, numbers);
      this.evaluations++;
      this.numbers += numbers;
      transform.numbers += numbers;
      transform.evaluations.set(key, evaluation);
      transform.last = { tints: [...tints], evaluation };
    }
    return evaluation;
  }
}
