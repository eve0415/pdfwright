import type { ColorSpaceUse, PaintEvent } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { PdfFunction } from '../../function/pdfFunction.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { ColourConverter, RenderColours } from '../colour/renderColour.ts';
import type { RenderWarningKind } from './renderWarnings.ts';

import { functionEvaluationCost } from '../../content/tintTransform.ts';
import { currentMeter } from '../../document/operation.ts';
import { ParseError } from '../../error/parseError.ts';
import { decodedData, dictionaryOf, numberOf } from '../../font/fontValues.ts';
import { createPdfFunctionReader } from '../../function/pdfFunction.ts';
import { pdfName } from '../../object/pdfObject.ts';

const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;
const SHADING = pdfName('Shading').bytes;
const SHADING_TYPE = pdfName('ShadingType').bytes;
const FUNCTION = pdfName('Function').bytes;
const DOMAIN = pdfName('Domain').bytes;
const BACKGROUND = pdfName('Background').bytes;
const BBOX = pdfName('BBox').bytes;

/** An sRGB colour as three bytes. */
export type Srgb = readonly [red: number, green: number, blue: number];

/** The flat colour a coloured tiling pattern and a mesh shading without Background are drawn in. */
export const MIDDLE_GREY: Srgb = [128, 128, 128];

/** The key a warning about an indirect object uses as its subject. */
export const referenceSubject = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)} R`;

const unpack = (packed: number): Srgb => [(packed >> 16) & 0xff, (packed >> 8) & 0xff, packed & 0xff];

/**
 * The sRGB colours of paints, through the call's colour resolver, with the resolver's warnings forwarded after every resolution and conversion so that its list never holds more than one call adds.
 * Patterns are drawn flat: a coloured tiling pattern in sRGB 128 128 128 and an uncoloured one in the colour scn gave in its base space, each with `pattern-approximated`; a shading pattern in the colour of its shading at the middle of its Domain, or its Background for a mesh, with `shading-approximated`.
 */
export class PaintColours {
  private readonly colours: RenderColours;
  private readonly document: DocumentInternals;
  private readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: string) => void;

  constructor(colours: RenderColours, document: DocumentInternals, warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: string) => void) {
    this.colours = colours;
    this.document = document;
    this.warn = warn;
  }

  /** Forwards the resolver's warnings and empties its list; each warning's subject is its detail. */
  drain(): void {
    const { warnings } = this.colours;
    for (const { kind, detail, reason } of warnings) {
      this.warn(kind, detail, detail, reason);
    }
    warnings.length = 0;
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
   * `sequence` is the paint's draw event sequence, the subject of a pattern warning for a pattern that is not an indirect object.
   */
  colourOf(event: PaintEvent, index: number, sequence: number): Srgb | undefined {
    const use = event.colorSpaces[index];
    if (use === undefined) {
      return undefined;
    }
    const space = this.resolve(use, event.resources);
    if (space.kind === 'colour') {
      return this.convert(space, use.components);
    }
    if (space.kind !== 'pattern' || use.pattern === undefined) {
      return undefined;
    }
    const pattern = use.pattern;
    const value = pattern.value?.kind === 'reference' ? this.read(pattern.value) : pattern.value;
    const dictionary = value?.kind === 'stream' ? value.dictionary : dictionaryOf(value);
    const subject = pattern.reference === undefined ? `paint:${String(sequence)}` : referenceSubject(pattern.reference);
    const type = numberOf(this.read(dictionary?.get(PATTERN_TYPE)));
    // The space a pattern paints in is appended after the paint's own spaces.
    const appended = event.spaceOf.findIndex((own, at) => own === index && at !== index);
    const appendedUse = appended < 0 ? undefined : event.colorSpaces[appended];
    if (type === 1) {
      this.warn('pattern-approximated', subject, 'a tiling pattern is drawn in one flat colour');
      // ISO 32000-1:2008, 8.7.3.3: an uncoloured pattern's cell is painted in the colour scn gave in the underlying space.
      if (numberOf(this.read(dictionary?.get(PAINT_TYPE))) !== 2) {
        return MIDDLE_GREY;
      }
      if (appendedUse !== undefined) {
        const base = this.resolve(appendedUse, event.resources);
        return base.kind === 'colour' ? this.convert(base, appendedUse.components) : undefined;
      }
      return space.underlying === undefined ? undefined : this.convert(space.underlying, use.components);
    }
    if (type === 2) {
      this.warn('shading-approximated', subject, 'a shading pattern is drawn in one flat colour');
      return appendedUse === undefined ? undefined : this.shadingColour(dictionary?.get(SHADING), appendedUse, event.resources, true);
    }
    return undefined;
  }

  /**
   * The one colour a shading is drawn in, in its ColorSpace `use` resolved against `resources`, or undefined when the space paints nothing: for types 1 to 3 its Function at the middle of its Domain (for type 1 the centre of the Domain rectangle, [0 1 0 1] by default; for types 2 and 3 (t0 + t1) / 2 of [0 1] by default), each evaluation charged as the content interpreter charges a function's; for types 4 to 7 the Background of a shading pattern when it has one (ISO 32000-1:2008, 8.7.4.5.1, Table 78: Background applies only to a shading pattern), else sRGB 128 128 128.
   * A shading that cannot be read throws ParseError.
   */
  shadingColour(shading: PdfObject | undefined, use: ColorSpaceUse, resources: PdfDictionaryEntries | undefined, pattern: boolean): Srgb | undefined {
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
    // An array holds one function of one output for each component.
    const components = functions.kind === 'array' ? functions.items.map(item => this.evaluate(item, input)[0] ?? 0) : this.evaluate(entry, input);
    return this.convert(space, components);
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

  // Evaluates a function once, charging what the content interpreter charges for one evaluation of it.
  private evaluate(value: PdfDirectObject, input: ReadonlyArray<number>): ReadonlyArray<number> {
    const streams = new WeakMap<PdfObject, Uint8Array>();
    const read = new Map<string, PdfObject>();
    const resolve = (item: PdfDirectObject): PdfObject => {
      const key = item.kind === 'reference' ? referenceSubject(item) : undefined;
      const known = key === undefined ? undefined : read.get(key);
      if (known !== undefined) {
        return known;
      }
      const object = this.read(item);
      if (object === undefined) {
        throw new ParseError('a function object cannot be read', 0);
      }
      let result = object;
      if (object.kind === 'stream') {
        const data = decodedData(this.document, object);
        if (typeof data === 'string') {
          throw new ParseError(`a function stream cannot be decoded: ${data}`, 0);
        }
        result = { kind: 'stream', dictionary: object.dictionary, data };
        streams.set(result, data);
      }
      if (key !== undefined) {
        read.set(key, result);
      }
      return result;
    };
    const fn: PdfFunction = createPdfFunctionReader(resolve)(value);
    currentMeter().charge(functionEvaluationCost(value, resolve, streams));
    return fn(input);
  }
}
