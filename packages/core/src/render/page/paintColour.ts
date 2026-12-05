import type { ColorSpaceUse, PaintEvent } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { FunctionResolver, PdfFunction } from '../../function/pdfFunction.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { ColourConverter, RenderColours } from '../colour/renderColour.ts';
import type { RenderWarningKind } from './renderWarnings.ts';

import { countedObject, FAILED_EVALUATION_BYTES, functionEvaluationCost } from '../../content/tintTransform.ts';
import { currentMeter } from '../../document/operation.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { decodedData, dictionaryOf, latin1, numberOf } from '../../font/fontValues.ts';
import { createPdfFunctionReader } from '../../function/pdfFunction.ts';
import { pdfName } from '../../object/pdfObject.ts';

import { holdingStream, referenceSubject } from './warningSubject.ts';

const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;
const SHADING = pdfName('Shading').bytes;
const SHADING_TYPE = pdfName('ShadingType').bytes;
const FUNCTION = pdfName('Function').bytes;
const DOMAIN = pdfName('Domain').bytes;
const BACKGROUND = pdfName('Background').bytes;
const BBOX = pdfName('BBox').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;

/** An sRGB colour as three bytes. */
export type Srgb = readonly [red: number, green: number, blue: number];

/** The flat colour a coloured tiling pattern and a mesh shading without Background are drawn in. */
export const MIDDLE_GREY: Srgb = [128, 128, 128];

/** The reasons of the limits that bound one PDF function rather than the call: a function past one cannot be built or evaluated, and the shading that names it is skipped. */
export const FUNCTION_LIMITS: ReadonlySet<string> = new Set([
  'function-cycle',
  'function-depth',
  'function-objects',
  'sampled-function-entries',
  'calculator-procedure-depth',
  'calculator-stack-values',
  'calculator-tokens',
]);

// What a shading's Functions came to: each built with the processed bytes one evaluation charges, whether they were an array of one function for each component, and the bytes the entry is counted as holding; or the error that ended building or evaluating them, which the next evaluation throws again.
type ShadingFunctions =
  | {
      readonly kind: 'built';
      readonly functions: ReadonlyArray<{ readonly evaluate: PdfFunction; readonly cost: number }>;
      readonly array: boolean;
      readonly bytes: number;
    }
  | { readonly kind: 'failed'; readonly error: Error; readonly bytes: number };

// Errors that mean one function cannot be used, whatever the call goes on to do.
const isFunctionFailure = (error: unknown): error is Error =>
  error instanceof ParseError || error instanceof UnsupportedFeatureError || (error instanceof ResourceLimitError && FUNCTION_LIMITS.has(error.reason));

// The built shadings' functions one call keeps, as entries and as the bytes they are counted as holding (`build`); the least recently used are dropped past either, and the newest is kept whatever it counts, alone when it counts more than KEPT_BYTES, so that a shading painted again is never built again while it stays kept. A failed build or evaluation is kept as its error, counted as FAILED_BYTES.
const KEPT_SHADINGS = 64;
const KEPT_BYTES = 16_777_216;
const FAILED_BYTES = 256;
const FILTER = pdfName('Filter').bytes;

// How the functions of a shading are read: `resolve` counts an object each time it is read, `quiet` only the first time.
interface FunctionReads {
  readonly resolve: FunctionResolver;
  readonly quiet: FunctionResolver;
}

// The subject of a pattern warning and the words that name the pattern in its detail.
interface NamedPattern {
  readonly subject: string;
  readonly object: string;
}

// Where the space a pattern paints in comes from: the space the content interpreter appended to the paint's spaces, if any, or the pattern itself for a space the paint does not list.
type PaintedSpace = { readonly kind: 'listed'; readonly use: ColorSpaceUse | undefined } | { readonly kind: 'unlisted' };

const unpack = (packed: number): Srgb => [(packed >> 16) & 0xff, (packed >> 8) & 0xff, packed & 0xff];

/**
 * The sRGB colours of paints, through the call's colour resolver, with the resolver's warnings forwarded after every resolution and conversion; the resolver records each kind and detail once and at most 1,024 warnings, so a warning it meets again is not forwarded again.
 * Patterns are drawn flat: a coloured tiling pattern in sRGB 128 128 128 and an uncoloured one in the colour scn gave in its base space, each with `pattern-approximated`; a shading pattern in the colour of its shading at the middle of its Domain, or its Background for a mesh, with `shading-approximated`.
 */
export class PaintColours {
  private readonly colours: RenderColours;
  private readonly document: DocumentInternals;
  private readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: string) => void;
  // The functions of each shading read, by the reference of a shading that is an indirect object, which stays the same however often the document parses it again, and by the dictionary of a direct one, least recently used first, and the bytes they are counted as holding; dropped when the document's objects are edited.
  private shadings = new Map<PdfDictionaryEntries | string, ShadingFunctions>();
  private heldBytes = 0;
  private revision: number;
  // What each object a shading's functions read is counted as holding (`countedObject`), walked once for each parsed object, a stream known by its dictionary, since each build decodes it into a new object; an edit stores new objects and changes none in place, so a count kept for an object stays true.
  private readonly counted = new WeakMap<object, number>();
  // How many of the resolver's warnings have been forwarded.
  private forwarded = 0;

  constructor(colours: RenderColours, document: DocumentInternals, warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: string) => void) {
    this.colours = colours;
    this.document = document;
    this.warn = warn;
    this.revision = document.objects.objectRevision;
  }

  /** The bytes the kept functions of shadings are counted as holding: at most 16 MiB in all, in at most 64 shadings, unless the functions of the shading painted last alone count more, which are then the only ones kept. */
  get keptBytes(): number {
    return this.heldBytes;
  }

  /** Forwards the resolver's warnings added since the last call, leaving its list as it is; each warning's subject is its detail. */
  drain(): void {
    const { warnings } = this.colours;
    while (this.forwarded < warnings.length) {
      const warning = warnings[this.forwarded];
      this.forwarded++;
      if (warning !== undefined) {
        this.warn(warning.kind, warning.detail, warning.detail, warning.reason);
      }
    }
  }

  private resolve(use: ColorSpaceUse, resources: PdfDictionaryEntries | undefined): ReturnType<RenderColours['resolve']> {
    const space = this.colours.resolve(use.space, resources);
    this.drain();
    return space;
  }

  /** A colour's components converted by `space` to sRGB, the resolver's warnings forwarded. */
  convert(space: ColourConverter, components: ReadonlyArray<number>): Srgb {
    const packed = space.toSrgb(components);
    this.drain();
    return unpack(packed);
  }

  private read(value: PdfObject | undefined): PdfObject | undefined {
    return value?.kind === 'reference' ? this.document.objects.deref(value) : value;
  }

  /**
   * The colour space at `index` of a paint in sRGB, or undefined when it paints nothing: a space that resolves to none or cannot be read, a Pattern space with no pattern or one that is neither a tiling nor a shading pattern.
   * A pattern warning's subject is the pattern's reference, or for a pattern that is not an indirect object the content stream that holds the paint.
   */
  colourOf(event: PaintEvent, index: number): Srgb | undefined {
    const use = event.colorSpaces[index];
    if (use === undefined) {
      return undefined;
    }
    // The space a pattern paints in is appended after the paint's own spaces.
    const appended = event.spaceOf.findIndex((own, at) => own === index && at !== index);
    return this.useColour(use, { kind: 'listed', use: appended < 0 ? undefined : event.colorSpaces[appended] }, event);
  }

  /**
   * The fill colour of the graphics state a paint happened in, in sRGB, resolved against the paint's resources, whether or not the paint lists the fill space; undefined as for `colourOf`.
   * A pattern is drawn flat as `colourOf` draws it, a shading pattern in the colour of its shading in the shading's own ColorSpace (ISO 32000-1:2008, 8.7.4.1).
   */
  fillOf(event: PaintEvent): Srgb | undefined {
    return this.useColour(event.state.fill, { kind: 'unlisted' }, event);
  }

  private useColour(use: ColorSpaceUse, painted: PaintedSpace, event: PaintEvent): Srgb | undefined {
    const { resources } = event;
    const space = this.resolve(use, resources);
    if (space.kind === 'colour') {
      return this.convert(space, use.components);
    }
    if (space.kind !== 'pattern' || use.pattern === undefined) {
      return undefined;
    }
    const pattern = use.pattern;
    const value = pattern.value?.kind === 'reference' ? this.read(pattern.value) : pattern.value;
    const dictionary = value?.kind === 'stream' ? value.dictionary : dictionaryOf(value);
    const type = numberOf(this.read(dictionary?.get(PATTERN_TYPE)));
    // A pattern is named as the stream whose scn chose it names it; one that is not an indirect object is keyed by the stream that holds the paint, so that its warning is one for that stream.
    const named = (kind: string): NamedPattern => {
      if (pattern.reference !== undefined) {
        return { subject: referenceSubject(pattern.reference), object: `the ${kind} /${latin1(pattern.name)} (${referenceSubject(pattern.reference)})` };
      }
      const stream = holdingStream(this.document, event.context, event.resourceChain);
      return { subject: `pattern:${stream.key}`, object: `the ${kind} /${latin1(pattern.name)}, which has no object number, in ${stream.description}` };
    };
    const paintedUse = painted.kind === 'listed' ? painted.use : undefined;
    if (type === 1) {
      const { subject, object } = named('tiling pattern');
      this.warn('pattern-approximated', subject, `${object} is drawn in one flat colour`);
      // ISO 32000-1:2008, 8.7.3.3: an uncoloured pattern's cell is painted in the colour scn gave in the underlying space.
      if (numberOf(this.read(dictionary?.get(PAINT_TYPE))) !== 2) {
        return MIDDLE_GREY;
      }
      if (paintedUse !== undefined) {
        const base = this.resolve(paintedUse, resources);
        return base.kind === 'colour' ? this.convert(base, paintedUse.components) : undefined;
      }
      return space.underlying === undefined ? undefined : this.convert(space.underlying, use.components);
    }
    if (type === 2) {
      const { subject, object } = named('shading pattern');
      this.warn('shading-approximated', subject, `${object} is drawn in one flat colour`);
      const shading = dictionary?.get(SHADING);
      const shadingUse = painted.kind === 'listed' ? paintedUse : this.shadingSpace(shading);
      return shadingUse === undefined ? undefined : this.shadingColour(shading, shadingUse, resources, true);
    }
    return undefined;
  }

  // The ColorSpace of a shading as a paint would list it, or undefined when the shading is not a dictionary or stream.
  private shadingSpace(shading: PdfObject | undefined): ColorSpaceUse | undefined {
    const object = this.read(shading);
    const dictionary = object?.kind === 'stream' ? object.dictionary : dictionaryOf(object);
    return dictionary === undefined
      ? undefined
      : { space: this.read(dictionary.get(COLOR_SPACE)), resourceName: undefined, components: [], pattern: undefined };
  }

  /**
   * The one colour a shading is drawn in, in its ColorSpace `use` resolved against `resources`, or undefined when the space paints nothing: for types 1 to 3 its Function at the middle of its Domain (for type 1 the centre of the Domain rectangle, [0 1 0 1] by default; for types 2 and 3 (t0 + t1) / 2 of [0 1] by default), each evaluation charged as the content interpreter charges a function's; for types 4 to 7 the Background of a shading pattern when it has one (ISO 32000-1:2008, 8.7.4.5.1, Table 78: Background applies only to a shading pattern), else sRGB 128 128 128.
   * `reference` is the indirect object the shading was read from, if any, under which its functions are kept.
   * A shading that cannot be read throws ParseError.
   */
  shadingColour(
    shading: PdfObject | undefined,
    use: ColorSpaceUse,
    resources: PdfDictionaryEntries | undefined,
    pattern: boolean,
    reference: PdfReference | undefined = shading?.kind === 'reference' ? shading : undefined,
  ): Srgb | undefined {
    const object = this.read(shading);
    const dictionary = object?.kind === 'stream' ? object.dictionary : dictionaryOf(object);
    if (dictionary === undefined) {
      throw new ParseError('the shading is not a dictionary or stream', 0);
    }
    const type = numberOf(this.read(dictionary.get(SHADING_TYPE)));
    const space = this.resolve(use, resources);
    if (space.kind !== 'colour') {
      return undefined;
    }
    if (type === 4 || type === 5 || type === 6 || type === 7) {
      const background = pattern ? this.numbers(dictionary.get(BACKGROUND)) : undefined;
      return background?.length === space.components ? this.convert(space, background) : MIDDLE_GREY;
    }
    if (type !== 1 && type !== 2 && type !== 3) {
      throw new ParseError('the ShadingType is not 1 to 7', 0);
    }
    const domain = this.numbers(dictionary.get(DOMAIN)) ?? (type === 1 ? [0, 1, 0, 1] : [0, 1]);
    const [d0 = 0, d1 = 1, d2 = 0, d3 = 1] = domain;
    // ISO 32000-1:2008, 8.7.4.5.2 to 8.7.4.5.4: Domain gives the function's input range.
    const input = type === 1 ? [(d0 + d1) / 2, (d2 + d3) / 2] : [(d0 + d1) / 2];
    const entry = dictionary.get(FUNCTION);
    const functions = this.read(entry);
    if (entry === undefined || functions === undefined) {
      throw new ParseError('the shading has no Function', 0);
    }
    // ISO 32000-1:2008, 8.7.4.5.2 to 8.7.4.5.4, Tables 79 to 81: an array of functions holds one function for each colour component, so another number is refused before any is built.
    if (functions.kind === 'array' && functions.items.length !== space.components) {
      throw new ParseError(
        `the shading's Function array holds ${String(functions.items.length)} functions for ${String(space.components)} colour components`,
        0,
      );
    }
    return this.convert(space, this.evaluate(reference === undefined ? dictionary : referenceSubject(reference), entry, input));
  }

  /** A shading's BBox in shading space as left, bottom, right and top (ISO 32000-1:2008, 8.7.4.5.1, Table 78), or undefined when it has none or it is not four numbers. */
  shadingBox(shading: PdfObject | undefined): readonly [number, number, number, number] | undefined {
    const object = this.read(shading);
    const dictionary = object?.kind === 'stream' ? object.dictionary : dictionaryOf(object);
    const box = this.numbers(dictionary?.get(BBOX));
    const [x0, y0, x1, y1] = box ?? [];
    return box?.length === 4 && x0 !== undefined && y0 !== undefined && x1 !== undefined && y1 !== undefined
      ? [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]
      : undefined;
  }

  private numbers(value: PdfObject | undefined): Array<number> | undefined {
    const array = this.read(value);
    if (array?.kind !== 'array') {
      return undefined;
    }
    const values = array.items.map(item => numberOf(this.read(item)));
    return values.every(item => item !== undefined && Number.isFinite(item)) ? values.map(item => item ?? 0) : undefined;
  }

  // Evaluates the Function of a shading at `input`, charging what the content interpreter charges for one evaluation of each function it holds. The functions are built once for each shading and kept, with the error of a build or an evaluation that fails, so that a shading painted again repeats none of that work.
  private evaluate(shading: PdfDictionaryEntries | string, entry: PdfDirectObject, input: ReadonlyArray<number>): ReadonlyArray<number> {
    if (this.document.objects.objectRevision !== this.revision) {
      this.revision = this.document.objects.objectRevision;
      this.shadings = new Map();
      this.heldBytes = 0;
    }
    const meter = currentMeter();
    let known = this.shadings.get(shading);
    if (known === undefined) {
      known = this.build(entry);
      this.keep(shading, known);
    } else {
      // Most recently used last.
      this.shadings.delete(shading);
      this.shadings.set(shading, known);
    }
    if (known.kind === 'failed') {
      meter.charge(FAILED_EVALUATION_BYTES);
      throw known.error;
    }
    try {
      const outputs = known.functions.map(({ evaluate, cost }) => {
        meter.charge(cost);
        return evaluate(input);
      });
      // An array holds one function of one output for each component.
      return known.array ? outputs.map(output => output[0] ?? 0) : (outputs[0] ?? []);
    } catch (error: unknown) {
      if (!isFunctionFailure(error)) {
        throw error;
      }
      meter.charge(FAILED_EVALUATION_BYTES);
      this.keep(shading, { kind: 'failed', error, bytes: FAILED_BYTES });
      throw error;
    }
  }

  private countOf(object: PdfObject): number {
    const key = object.kind === 'stream' ? object.dictionary : object;
    let bytes = this.counted.get(key);
    if (bytes === undefined) {
      bytes = countedObject(object).bytes;
      this.counted.set(key, bytes);
    }
    return bytes;
  }

  private keep(shading: PdfDictionaryEntries | string, functions: ShadingFunctions): void {
    const previous = this.shadings.get(shading);
    if (previous !== undefined) {
      this.shadings.delete(shading);
      this.heldBytes -= previous.bytes;
    }
    this.shadings.set(shading, functions);
    this.heldBytes += functions.bytes;
    for (const [oldest, { bytes }] of this.shadings) {
      if (this.shadings.size <= 1 || (this.shadings.size <= KEPT_SHADINGS && this.heldBytes <= KEPT_BYTES)) {
        break;
      }
      this.shadings.delete(oldest);
      this.heldBytes -= bytes;
    }
  }

  // Builds the functions the entry names and finds what one evaluation of each charges. A build that fails with an error that bounds or spoils one function charges for the objects it read and what a failed evaluation charges, and is kept as failed.
  // The functions are counted as the colour resolver counts a tint transform: each function object built and each calculator program as the content interpreter's tint transforms count them (`functionEvaluationCost`), the values of each object read through a reference each time a function object reads it, since each copies the arrays it names, and of a direct Function entry or an array of functions read through a reference (`countedObject`), and the decoded data of each stream, an unfiltered stream at its own length.
  private build(entry: PdfDirectObject): ShadingFunctions {
    let objects = 0;
    const held = { bytes: 0 };
    // The function reader reads through `resolve` and finding the evaluation cost through `quiet`.
    const readsFrom = (streams: WeakMap<PdfObject, Uint8Array>): FunctionReads => {
      const read = new Map<string, { readonly object: PdfObject; readonly bytes: number }>();
      const first = (item: PdfObject, key: string | undefined): PdfObject => {
        objects++;
        const object = this.read(item);
        if (object === undefined) {
          throw new ParseError('a function object cannot be read', 0);
        }
        const bytes = key === undefined ? 0 : this.countOf(object);
        held.bytes += bytes;
        let result = object;
        if (object.kind === 'stream') {
          const data = decodedData(this.document, object);
          if (typeof data === 'string') {
            throw new ParseError(`a function stream cannot be decoded: ${data}`, 0);
          }
          // An unfiltered stream's data is a view of the document's own bytes, which the document holds whatever the shading does.
          held.bytes += this.read(object.dictionary.get(FILTER)) === undefined ? data.byteLength : data.buffer.byteLength;
          result = { kind: 'stream', dictionary: object.dictionary, data };
          streams.set(result, data);
        }
        if (key !== undefined) {
          read.set(key, { object: result, bytes });
        }
        return result;
      };
      return {
        resolve: item => {
          const key = item.kind === 'reference' ? referenceSubject(item) : undefined;
          const known = key === undefined ? undefined : read.get(key);
          if (known === undefined) {
            return first(item, key);
          }
          held.bytes += known.bytes;
          return known.object;
        },
        quiet: item => {
          const key = item.kind === 'reference' ? referenceSubject(item) : undefined;
          return (key === undefined ? undefined : read.get(key)?.object) ?? first(item, key);
        },
      };
    };
    try {
      const functions = this.read(entry);
      const array = functions?.kind === 'array';
      if (functions !== undefined && (entry.kind !== 'reference' || array)) {
        held.bytes += this.countOf(functions);
      }
      // One reader builds every function of the array, so that the limits on function objects bound them together and an object two of them name is read and built once.
      const streams = new WeakMap<PdfObject, Uint8Array>();
      const { resolve, quiet } = readsFrom(streams);
      const reader = createPdfFunctionReader(resolve);
      const built = (array ? functions.items : [entry]).map(item => ({ evaluate: reader(item), cost: functionEvaluationCost(item, quiet, streams, held) }));
      return { kind: 'built', functions: built, array, bytes: held.bytes };
    } catch (error: unknown) {
      if (!isFunctionFailure(error)) {
        throw error;
      }
      currentMeter().charge(FAILED_EVALUATION_BYTES + objects);
      return { kind: 'failed', error, bytes: FAILED_BYTES };
    }
  }
}
