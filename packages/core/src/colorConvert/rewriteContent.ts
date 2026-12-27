import type { ColorSource } from '../color/createColorTransform.ts';
import type { Lut8LabEncoding } from '../color/pcs.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { EncodingTable } from '../font/encoding/simpleEncodings.ts';
import type { IccProfile } from '../icc/iccProfile.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfName, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { MemoryStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { ContentOperand, SpannedContentOperation } from '../parse/contentOperations.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';
import type { ConvertedInlineImage } from './convertInlineImage.ts';
import type { NameRead, NotedReads, PageNames } from './nameReads.ts';
import type { SourceSpace, SpaceCache } from './sourceSpace.ts';
import type { Paints, Shape, Type3Font } from './type3Glyphs.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { hexText } from '../bytes/hexText.ts';
import { inlineSpaceComponents } from '../content/defaultColorSpace.ts';
import { FILLING_MODES, isTextRenderingMode, STROKING_MODES, TEXT_SHOWING } from '../content/operands.ts';
import { requireInternals } from '../document/documentInternals.ts';
import { copiedBytes } from '../error/allocation.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { DEFAULT_FRACTION_DIGITS, formatNumber } from '../number/formatNumber.ts';
import { dictionaryOf, latin1, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { byteView, writeByteRange } from '../object/spanView.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';
import { mustPropagate } from '../operation/operation.ts';
import { directValues, PATH_CONSTRUCTION, readContentByteSpans } from '../parse/contentOperations.ts';
import { inlineImageParameters } from '../parse/inlineImageParameters.ts';
import { serializeObject } from '../serialize/serializeObject.ts';

import { conversionIntent } from './conversionIntent.ts';
import { conversionTransform } from './conversionTransforms.ts';
import { convertInlineImage } from './convertInlineImage.ts';
import { inlineNamesOf } from './inlineResources.ts';
import { namedIntent } from './namedIntent.ts';
import { NotedNames, PageMemo, pageNames, spaceReads } from './nameReads.ts';
import { convertsToCmyk, resolveSourceSpace, spaceKey, writtenOut } from './sourceSpace.ts';
import { drawnKind, drawnPaints, glyphProcedure, shapeOf, type3Font, type3GlyphNames } from './type3Glyphs.ts';

/** How `convertToCmyk` converts colours: the rendering intent, what black, gray, spots, images and transparency groups become, and what it refuses. */
export interface ColorConversionOptions {
  /** 'document' by default: uses the intent in content, initially relativeColorimetric, and an image's Intent when present; a colour that a pattern or glyph starts with, and one of an uncoloured pattern that a form does, keeps the intent in force where it was set; standalone colour-space definitions use relativeColorimetric. An explicit ICC intent overrides those choices. */
  readonly intent?: 'document' | RenderingIntent;
  /** Whether to request black-point compensation; true by default. The colour transform applies it only for intents and profiles that support it. */
  readonly blackPointCompensation?: boolean;
  /** 'k-only' by default: exact RGB and calibrated-gray black in fill, stroke and annotation colours becomes [0, 0, 0, 1]. 'convert' uses the profile transform instead. */
  readonly pureBlack?: 'k-only' | 'convert';
  /** 'convert' by default: converts ICCBased and calibrated gray to CMYK. 'keep' preserves those spaces. */
  readonly iccGray?: 'convert' | 'keep';
  /** 'keep' by default: preserves DeviceGray. 'promote-to-cmyk' writes its gray values as K-only CMYK. */
  readonly deviceGray?: 'keep' | 'promote-to-cmyk';
  /** How lut8 Lab a and b components are scaled: 'icc' (the default) uses 255, and 'adobe' uses 256. */
  readonly lut8LabEncoding?: Lut8LabEncoding;
  /** 'preserve-appearance' by default: adds graphics states when converting a zero component under overprint mode 1 requires a mode change. 'refuse' throws ValidationError with reason 'overprint-mode-change' instead, as either does for one operator that fills and strokes, overprinting both, with such a colour and with a DeviceCMYK colour of the document that has a zero component. */
  readonly overprintMode?: 'preserve-appearance' | 'refuse';
  /** 'keep-icc-tagged' by default: keeps RGB DCT and JPX image data with its colour space or a source-profile tag. 'refuse' rejects it; 'transcode' decodes supported RGB JPEGs and writes Flate CMYK, refusing JPEG 2000. */
  readonly compressedRgbImages?: 'keep-icc-tagged' | 'refuse' | 'transcode';
  /** 'cmyk' by default: permits conversion of RGB transparency blending spaces. 'refuse' rejects a blend-space change that can change compositing, with ValidationError reason 'blend-space-change'. */
  readonly blendingSpace?: 'cmyk' | 'refuse';
  /** 'keep' by default: retains calibrated and ICCBased RGB luminosity groups. 'gray' converts those groups to gray; DeviceRGB luminosity groups are converted to gray in either mode. */
  readonly luminosityGroups?: 'keep' | 'gray';
  /** Most steps of repeated work one conversion may spend on content that forms, patterns, annotation appearances and Type 3 glyphs paint; default 16,777,216. Past it, ResourceLimitError with reason `max-carrier-scan-steps`; a value other than a non-negative safe integer throws InvalidArgumentError. */
  readonly maxCarrierScanSteps?: number;
}

/** ColorConversionOptions with the profiles parsed, as the passes of a conversion take them. */
export interface RewriteColorOptions extends ColorConversionOptions {
  readonly sourceRgbProfile: IccProfile;
  readonly outputProfile: IccProfile;
}

export interface RewrittenContent<Data extends MemoryStreamBytes = Uint8Array> {
  readonly bytes: Data;
  readonly operators: number;
  readonly kOnly: number;
  readonly overprintAdjustments: number;
  readonly formUses: ReadonlyArray<FormUse>;
  readonly shadingUses: ReadonlyArray<ShadingUse>;
  /** The names that scn and SCN operators select, in order, which name patterns when the colour space is a Pattern space, each recorded where a path or image mask of the content first paints with the colour it selected. */
  readonly patternUses: ReadonlyArray<Uint8Array>;
  readonly textUses: ReadonlyArray<TextUse>;
  /** Whether a path or image mask of the content paints with the fill or the stroke colour the content started with. */
  readonly inheritedPaint: InheritedPaint;
  readonly inlineImages: number;
  /** The bytes of samples that converting the inline images decoded. */
  readonly inlineImageBytes: number;
  readonly newInlineImages: ReadonlyArray<ConvertedInlineImage & { readonly name: string }>;
  /** The images converted with an intent of their own that could keep the space they name, by their place among the inline images of the content, with the text that `ConvertedInlineImage.own` gives each. */
  readonly ownImages: ReadonlyMap<number, string>;
}

export interface OverprintNames {
  readonly off: string;
  readonly on: string;
}

export interface ColorEntryState {
  readonly fill: SourceSpace;
  readonly stroke: SourceSpace;
  readonly intent: RenderingIntent;
  readonly fillOverprint: boolean;
  readonly strokeOverprint: boolean;
  readonly overprintMode: number;
  /** Whether conversion set overprint mode 0 in the place of the mode 1 that the document has in force, for a text operator whose glyphs need it, so that what they paint which needs mode 1 is refused. */
  readonly modeReplaced: boolean;
  readonly fillConvertedZero: boolean;
  readonly strokeConvertedZero: boolean;
  /** Whether the fill colour is one the document gives in DeviceCMYK with a zero component, which overprint mode 1 leaves unpainted. */
  readonly fillKeptZero: boolean;
  readonly strokeKeptZero: boolean;
  /** The colours in force that the profile transform converted, undefined for any other colour. */
  readonly fillColor?: ConvertedColor | undefined;
  readonly strokeColor?: ConvertedColor | undefined;
  readonly textRenderMode: number;
  /** The font that Tf or a graphics state's Font entry selected last, if any. */
  readonly font?: TextFont | undefined;
}

/** A font that content selects: the entry `name` of the Font category of its resources, which Tf names, or `font`, which a graphics state's Font entry does. */
export type SelectedFont = { readonly kind: 'resource'; readonly name: Uint8Array } | { readonly kind: 'state'; readonly font: PdfDirectObject };

/** A font the graphics state holds, with the resources that its name was selected from. */
export type TextFont = Extract<SelectedFont, { kind: 'state' }> | (Extract<SelectedFont, { kind: 'resource' }> & { readonly resources: PdfDictionaryEntries });

/** Text-showing operators that show glyphs of a selected font, with the graphics state they start in; consecutive operators in one graphics state are recorded as one use, and a font selected again is a use of its own. */
export interface TextUse {
  /** The font in force, which is the one the content started with when the content selected none. */
  readonly font: TextFont | undefined;
  readonly entry: ColorEntryState;
  /** The single-byte character codes shown, as 256 bits: code `c` is bit `c % 8` of byte `c >> 3`. */
  readonly codes: Uint8Array;
  /** No ri operator or gs RI entry in the scanned content selected the rendering intent in force, so it is the one the content started with. */
  readonly inherited: boolean;
  readonly colors: SiteColors;
  /** Conversion brackets the operators with states that set overprint mode 0 (ISO 32000-1:2008, 8.6.7), in which the glyphs then start. */
  readonly neutralised: boolean;
}

/** A colour in force at an operator: a pattern that scn or SCN in the content selected by name, the colour the content started with, or undefined for another colour that the content set. */
export type SiteColor = Uint8Array | 'inherited' | undefined;

/** The fill and stroke colours in force at a Do or text-showing operator, which what it paints may paint with. */
export interface SiteColors {
  readonly fill: SiteColor;
  readonly stroke: SiteColor;
}

/** Whether content paints with the fill and with the stroke colour it started with. */
export interface InheritedPaint {
  readonly fill: boolean;
  readonly stroke: boolean;
}

/** The text rendering mode and font in force in content, each `started` where it is the one the content started with. */
export interface StartText {
  readonly mode: number | 'started';
  readonly font: SelectedFont | 'started' | undefined;
}

/** The text state that content starts with. */
export const STARTED_TEXT: StartText = { mode: 'started', font: 'started' };

/** A place where content paints, or lets what a Do operator draws or a text-showing operator shows paint, with the fill or the stroke colour it started with. */
export interface StartUse extends InheritedPaint {
  /** The rendering intent in force there, or undefined for the one the content started with. */
  readonly intent: RenderingIntent | undefined;
  /** The name that the Do operator selects. */
  readonly drawn: Uint8Array | undefined;
  /** The character codes that the text shows, as `TextUse` holds them; like `drawn` undefined where a path or image mask of the content paints. */
  readonly codes: Uint8Array | undefined;
  /** What the drawn object starts with, or the text is shown in. */
  readonly text: StartText;
}

type TextStartUse = StartUse & { readonly codes: Uint8Array };

const fontText = (font: StartText['font']): string => {
  if (font === undefined || font === 'started') {
    return font ?? 'none';
  }
  if (font.kind === 'resource') {
    return `/${hexText(font.name)}`;
  }
  return font.font.kind === 'reference' ? referenceKey(font.font) : 'none';
};

/** The distinct uses that content makes of the colours it starts with. */
export class StartUses {
  private readonly painted = new Map<string, StartUse>();
  private readonly texts = new Map<string, TextStartUse>();
  /** The one of `texts` that `addText` found last. */
  private shown: TextStartUse | undefined;

  add(use: Omit<StartUse, 'codes'>): void {
    const { intent, fill, stroke, drawn, text } = use;
    if (fill || stroke) {
      const object = drawn === undefined ? '' : `/${hexText(drawn)}|${String(text.mode)}|${fontText(text.font)}`;
      const key = `${intent ?? ''}|${String(fill)}|${String(stroke)}|${object}`;
      this.painted.set(key, this.painted.get(key) ?? { ...use, codes: undefined });
    }
  }

  /** Adds the use by an operator that shows `string`, its last operand. */
  addText(use: Omit<StartUse, 'codes' | 'drawn'>, string: ContentOperand | undefined): void {
    const { intent, fill, stroke, text } = use;
    if (!fill && !stroke) {
      return;
    }
    // Content shows one string after another in one text state, so the last text is compared before a key is made.
    let { shown } = this;
    if (shown === undefined || shown.text !== text || shown.intent !== intent || shown.fill !== fill || shown.stroke !== stroke) {
      const key = `${intent ?? ''}|${String(fill)}|${String(stroke)}|${String(text.mode)}|${fontText(text.font)}`;
      shown = this.texts.get(key) ?? { ...use, drawn: undefined, codes: new Uint8Array(32) };
      this.texts.set(key, shown);
      this.shown = shown;
    }
    markCodes(shown.codes, string);
  }

  list(): ReadonlyArray<StartUse> {
    return [...this.painted.values(), ...this.texts.values()];
  }
}

export interface FormUse {
  readonly name: Uint8Array;
  readonly entry: ColorEntryState;
  readonly colors: SiteColors;
  /** No ri operator or gs RI entry in the scanned content selected the rendering intent in force, so it is the one the content started with. */
  readonly inherited: boolean;
  readonly start: number;
  readonly end: number;
}

export interface ShadingUse {
  readonly name: Uint8Array;
  readonly intent: RenderingIntent;
  /** No ri operator or gs RI entry in the scanned content selected the rendering intent in force, so it is the one the content started with. */
  readonly inherited: boolean;
}

interface ContentEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** What painting under overprint mode 1 needs of the mode: `zero`, that it is 0, for a zero component that conversion gives, and `one`, that it stays, for one of a DeviceCMYK colour of the document. */
interface ModeNeeds {
  readonly zero: boolean;
  readonly one: boolean;
}

/** What is read once of a Type 3 font to tell what its glyphs need of the overprint mode. */
interface GlyphNeeds {
  /** A number that tells the font from the others of its `KeptGlyphs`. */
  readonly font: number;
  readonly names: EncodingTable;
  /** The needs of each glyph, by its reference and all of the graphics state that they depend on, and by the names of the page that they do. */
  readonly needs: Map<string, PageMemo<ModeNeeds>>;
  /** The keys in `needs` of the glyphs being read. */
  readonly reading: Set<string>;
}

/** What contents read of the Type 3 fonts that their text shows, for contents whose `page` gives values that can be compared: those of one plan scan, or those that take `pageNames`. */
export interface KeptGlyphs {
  /** By the dictionary of the font. */
  readonly fonts: WeakMap<PdfDictionaryEntries, GlyphNeeds>;
  fontCount: number;
  /** The shapes of the d1 glyphs, by `referenceKey`. */
  readonly shapes: Map<string, Shape>;
  /** Those of the forms that d1 glyphs draw, or undefined for one that cannot be read. */
  readonly forms: Map<string, Shape | undefined>;
}

export const keptGlyphs = (): KeptGlyphs => ({ fonts: new WeakMap(), fontCount: 0, shapes: new Map(), forms: new Map() });

/** Text that is equal for two pages where a glyph that text shows needs the same of its operator on both, which is all that the conversion of the text depends on. */
export type PageNeed = (page: PageNames) => string;

/** The uses of fonts, forms, shadings and patterns that content makes, as `rewriteContentColors` records them. */
export type ContentUses = Pick<RewrittenContent, 'formUses' | 'shadingUses' | 'patternUses' | 'textUses' | 'inheritedPaint'>;

type LookUp = (value: PdfDirectObject | undefined) => PdfObject | undefined;

/** The first index from `start` on whose `PWIM` name the XObject category of the content's resources does not hold. */
export type InlineNames = (start: number) => number;

/** A colour that content set and the profile transform converted, and what the content was given for it. */
export interface ConvertedColor {
  readonly source: ColorSource;
  readonly components: ReadonlyArray<number>;
  /** The operator that sets it, after the pattern name if it takes one. */
  readonly operator: string;
  readonly text: string;
}

interface RewriteContext {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  /** `convert` rewrites colours and records uses; `uses` only records uses and the graphics state they start in. */
  readonly mode: 'convert' | 'uses';
  readonly lookUp: LookUp;
  readonly cache: SpaceCache | undefined;
  readonly resources: PdfDictionaryEntries;
  readonly page: PageNames;
  readonly options: RewriteColorOptions;
  readonly edits: Array<ContentEdit>;
  readonly formUses: Array<FormUse>;
  readonly shadingUses: Array<ShadingUse>;
  readonly patternUses: Array<Uint8Array>;
  readonly textUses: Array<TextUse>;
  readonly newInlineImages: Array<ConvertedInlineImage & { readonly name: string }>;
  readonly overprintNames: OverprintNames | undefined;
  readonly patternSpace: PdfName | undefined;
  readonly movesImages: boolean;
  /** Found when the first image that moves to an image XObject needs a name, unless the caller gave it. */
  inlineNames: InlineNames | undefined;
  /** The index of the last name an image XObject that this content's inline images move to took, or -1. */
  lastImageName: number;
  kOnly: number;
  inlineImages: number;
  inlineImageBytes: number;
  /** How many inline images the content has shown, converted or not. */
  shownImages: number;
  readonly keptImages: ReadonlySet<number> | undefined;
  readonly ownImages: Map<number, string>;
  overprintAdjustments: number;
  pathStart: number | undefined;
  state: ColorEntryState;
  intentInherited: boolean;
  /** The fill and stroke colours in force, as a Do or text-showing operator records them. */
  colors: SiteColors;
  /** The selections of a pattern that painted, which are recorded once. */
  readonly painted: Set<Uint8Array>;
  readonly inheritedPaint: { fill: boolean; stroke: boolean };
  /** The text state in force, as far as the content selected it. */
  text: StartText;
  /** Found only in `uses` mode. */
  readonly startUses: StartUses;
  /** Whether the text-showing operator read last is to be bracketed. */
  textNeutralised: boolean;
  readonly glyphNesting: number;
  readonly glyphs: KeptGlyphs;
  readonly pageNeeds: NotedReads<PageNeed> | undefined;
  readonly stack: Array<{
    readonly state: ColorEntryState;
    readonly intentInherited: boolean;
    readonly colors: SiteColors;
    readonly text: StartText;
  }>;
}

/** What reading a glyph for its needs takes of the content whose text shows it. */
type GlyphReading = Pick<
  RewriteContext,
  'document' | 'internals' | 'lookUp' | 'cache' | 'options' | 'patternSpace' | 'glyphs' | 'glyphNesting' | 'state' | 'page'
>;

const EXT_G_STATE = pdfName('ExtGState').bytes;
const RENDERING_INTENT = pdfName('RI').bytes;
const XOBJECT = pdfName('XObject').bytes;
const FONT = pdfName('Font').bytes;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-operator');
};

const numberValue = (operand: ContentOperand): number | undefined => {
  if (operand.kind === 'integer') {
    return operand.value;
  }
  if (operand.kind === 'real' && typeof operand.value === 'number') {
    return operand.value;
  }
  return undefined;
};

const colorValues = (operands: ReadonlyArray<ContentOperand>, count: number): Array<number> => {
  if (operands.length !== count) {
    return invalid(`colour operator requires ${String(count)} components`);
  }
  const values = operands.map(operand => numberValue(operand));
  if (values.some(value => value === undefined)) {
    return invalid('colour operator has a nonnumeric component');
  }
  return values.map(value => value ?? 0);
};

const nameBytes = (operand: ContentOperand | undefined): Uint8Array => {
  if (operand?.kind !== 'name') {
    return invalid('colour operator requires a name');
  }
  return operand.bytes;
};

const deref = (context: RewriteContext, value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  const found = context.lookUp(value);
  return found?.kind === 'stream' ? undefined : found;
};

/** Asks the page for `reads`, which content is about to look up in `resources`, where those are the page's and the content is that of a glyph read for its needs: a caller that keeps a conversion tells what other content looks up from the content itself. */
const askPage = ({ glyphNesting, page }: RewriteContext, resources: PdfDictionaryEntries, reads: ReadonlyArray<NameRead>): void => {
  if (glyphNesting > 0 && resources === page.entries) {
    for (const read of reads) {
      page.valueOf(read);
    }
  }
};

const gsEntries = (context: RewriteContext, name: Uint8Array): PdfDictionaryEntries | undefined => {
  askPage(context, context.resources, [{ kind: 'state', name }]);
  const category = deref(context, context.resources.get(EXT_G_STATE));
  if (category?.kind !== 'dictionary') {
    return undefined;
  }
  const state = deref(context, category.entries.get(name));
  return state?.kind === 'dictionary' ? state.entries : undefined;
};

const updateOverprint = (context: RewriteContext, entries: PdfDictionaryEntries): void => {
  const fill = deref(context, entries.get(pdfName('op').bytes));
  const stroke = deref(context, entries.get(pdfName('OP').bytes));
  const mode = deref(context, entries.get(pdfName('OPM').bytes));
  // ISO 32000-1:2008, 8.4.5 Table 58: OP sets both flags when op is absent.
  let { fillOverprint } = context.state;
  if (stroke?.kind === 'boolean') {
    fillOverprint = stroke.value;
  }
  if (fill?.kind === 'boolean') {
    fillOverprint = fill.value;
  }
  context.state = {
    ...context.state,
    fillOverprint,
    strokeOverprint: stroke?.kind === 'boolean' ? stroke.value : context.state.strokeOverprint,
    overprintMode: mode?.kind === 'integer' ? mode.value : context.state.overprintMode,
    modeReplaced: mode?.kind !== 'integer' && context.state.modeReplaced,
  };
};

const transformed = (context: RewriteContext, source: ColorSource, values: ReadonlyArray<number>): Array<number> => {
  const output = new Float64Array(4);
  conversionTransform(context.options, source, conversionIntent(context.options, context.state.intent)).convert(Float64Array.from(values), output);
  return [...output];
};

const formatted = (values: ReadonlyArray<number>, operator: string): string =>
  `${values.map(value => formatNumber(value, DEFAULT_FRACTION_DIGITS)).join(' ')} ${operator}`;

/** A name as content writes it. */
const nameToken = (name: PdfName): string => latin1(serializeObject(name, { fractionDigits: DEFAULT_FRACTION_DIGITS }));

const setSpace = (context: RewriteContext, stroke: boolean, space: SourceSpace): void => {
  context.state = stroke
    ? { ...context.state, stroke: space, strokeConvertedZero: false, strokeKeptZero: false }
    : { ...context.state, fill: space, fillConvertedZero: false, fillKeptZero: false };
  setConverted(context, stroke, undefined);
};

const setConverted = (context: RewriteContext, stroke: boolean, color: ConvertedColor | undefined): void => {
  context.state = stroke ? { ...context.state, strokeColor: color } : { ...context.state, fillColor: color };
};

/** Notes whether `operands` give a DeviceCMYK colour that conversion keeps a zero component. */
const setKeptZero = (context: RewriteContext, stroke: boolean, operands: ReadonlyArray<ContentOperand>): void => {
  const zero = operands.some(operand => numberValue(operand) === 0);
  context.state = stroke ? { ...context.state, strokeKeptZero: zero } : { ...context.state, fillKeptZero: zero };
};

const setConvertedZero = (context: RewriteContext, stroke: boolean, values: ReadonlyArray<number>): void => {
  // Overprint mode 1 goes by the number the file holds, which is the converted one rounded.
  const zero = values.some(value => formatNumber(value, DEFAULT_FRACTION_DIGITS) === '0');
  context.state = stroke ? { ...context.state, strokeConvertedZero: zero } : { ...context.state, fillConvertedZero: zero };
};

/** Sets the colour that `components` give in `source` and returns the operator that sets it in DeviceCMYK. */
const setSourceColor = (context: RewriteContext, stroke: boolean, color: Omit<ConvertedColor, 'text'>): string => {
  if (context.options.pureBlack !== 'convert' && color.components.every(value => value === 0)) {
    context.kOnly++;
    setConverted(context, stroke, undefined);
    setConvertedZero(context, stroke, [0, 0, 0, 1]);
    return formatted([0, 0, 0, 1], color.operator);
  }
  const values = transformed(context, color.source, color.components);
  const text = formatted(values, color.operator);
  setConverted(context, stroke, { ...color, text });
  setConvertedZero(context, stroke, values);
  return text;
};

// ISO 32000-1:2008, 8.6.5.8: the rendering intent applies when an object is painted, so a colour set before an operator that changes the intent is converted again after it.
const convertAgain = (context: RewriteContext, position: number): void => {
  for (const stroke of [false, true]) {
    const color = stroke ? context.state.strokeColor : context.state.fillColor;
    const text = color === undefined ? undefined : setSourceColor(context, stroke, color);
    if (text !== undefined && text !== color?.text) {
      context.edits.push({ start: position, end: position, text: `\n${text}` });
    }
  }
};

const setIntent = (context: RewriteContext, name: Uint8Array, position: number): void => {
  const intent = namedIntent(name);
  const changed = intent !== context.state.intent;
  context.state = { ...context.state, intent };
  context.intentInherited = false;
  if (changed) {
    convertAgain(context, position);
  }
};

const selectedSpace = (context: RewriteContext, stroke: boolean): SourceSpace => (stroke ? context.state.stroke : context.state.fill);

const sourceFor = (context: RewriteContext, value: PdfDirectObject, operand = false): SourceSpace => {
  askPage(context, context.resources, spaceReads(value, operand));
  return resolveSourceSpace(context.document, value, {
    resources: context.resources,
    sourceRgbProfile: context.options.sourceRgbProfile,
    options: { iccGray: context.options.iccGray ?? 'convert' },
    operand,
    cache: context.cache,
    lookUp: context.cache === undefined ? undefined : context.lookUp,
  });
};

const setColorSpace = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): string | undefined => {
  const stroke = operation.operator === 'CS';
  const space = sourceFor(context, { kind: 'name', bytes: nameBytes(operation.operands[0]) }, true);
  setSpace(context, stroke, space);
  if (space.kind === 'rgb' || space.kind === 'gray') {
    // ISO 32000-1:2008, 8.6.8 Table 74: CS/cs also sets the space's initial colour.
    const selected = `/DeviceCMYK ${operation.operator}`;
    if (context.options.pureBlack !== 'convert') {
      setConvertedZero(context, stroke, [0, 0, 0, 1]);
      return selected;
    }
    const components = space.kind === 'rgb' ? [0, 0, 0] : [0];
    return `${selected}\n${setSourceColor(context, stroke, { source: space.source, components, operator: stroke ? 'SC' : 'sc' })}`;
  }
  if (space.kind === 'deviceCmyk') {
    // ISO 32000-1:2008, 8.6.8 Table 74: the initial colour of DeviceCMYK is 0 0 0 1.
    context.state = stroke ? { ...context.state, strokeKeptZero: true } : { ...context.state, fillKeptZero: true };
    return undefined;
  }
  if (space.kind === 'deviceGray' && context.options.deviceGray === 'promote-to-cmyk') {
    setConvertedZero(context, stroke, [0, 0, 0, 1]);
    return `/DeviceCMYK ${operation.operator}`;
  }
  // ISO 32000-1:2008, 8.7.3.3: the operands of scn and SCN give the colour of an uncoloured tiling pattern in the underlying space, so the space over DeviceCMYK takes the place of one whose colours are converted.
  return context.patternSpace !== undefined &&
    space.kind === 'pattern' &&
    space.underlying !== undefined &&
    convertsToCmyk(context.options.deviceGray, space.underlying)
    ? `${nameToken(context.patternSpace)} ${operation.operator}`
    : undefined;
};

/** Sets the colour that `operands` give in `space` and returns the operator that sets it in DeviceCMYK, or undefined for a space whose colours stay as they are. */
const setColorIn = (
  context: RewriteContext,
  target: { readonly stroke: boolean; readonly space: SourceSpace; readonly operator: string },
  operands: ReadonlyArray<ContentOperand>,
): string | undefined => {
  const { stroke, space, operator } = target;
  if (space.kind === 'rgb' || space.kind === 'gray') {
    return setSourceColor(context, stroke, { source: space.source, components: colorValues(operands, space.kind === 'rgb' ? 3 : 1), operator });
  }
  if (!convertsToCmyk(context.options.deviceGray, space)) {
    return undefined;
  }
  const values = [0, 0, 0, 1 - (colorValues(operands, 1)[0] ?? 0)];
  setConvertedZero(context, stroke, values);
  return formatted(values, operator);
};

const setComponents = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): string | undefined => {
  const { operator, operands } = operation;
  const stroke = operator === operator.toUpperCase();
  const space = selectedSpace(context, stroke);
  const last = operands.at(-1);
  if ((space.kind === 'pattern' ? space.underlying : space)?.kind === 'deviceCmyk') {
    setKeptZero(context, stroke, operands);
    return undefined;
  }
  if (space.kind === 'pattern') {
    // ISO 32000-1:2008, 8.7.3.3: an uncoloured tiling pattern takes its colour, in the underlying colour space of the Pattern space, from the operands before its name; a coloured one has none.
    setConverted(context, stroke, undefined);
    setConvertedZero(context, stroke, []);
    return context.patternSpace === undefined || space.underlying === undefined || operands.length < 2 || last?.kind !== 'name'
      ? undefined
      : setColorIn(context, { stroke, space: space.underlying, operator: `${nameToken(last)} ${operator}` }, operands.slice(0, -1));
  }
  return setColorIn(context, { stroke, space, operator }, operands);
};

const directRgb = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): string => {
  const stroke = operation.operator === 'RG';
  const space = sourceFor(context, pdfName('DeviceRGB'));
  if (space.kind !== 'rgb') {
    return invalid('DefaultRGB is not an RGB colour space');
  }
  setSpace(context, stroke, space);
  return setSourceColor(context, stroke, { source: space.source, components: colorValues(operation.operands, 3), operator: stroke ? 'K' : 'k' });
};

const directGray = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): string | undefined => {
  setSpace(context, operation.operator === 'G', { kind: 'deviceGray' });
  if (context.options.deviceGray !== 'promote-to-cmyk') {
    return undefined;
  }
  const gray = colorValues(operation.operands, 1)[0] ?? 0;
  const converted = [0, 0, 0, 1 - gray];
  setConvertedZero(context, operation.operator === 'G', converted);
  return formatted(converted, operation.operator === 'G' ? 'K' : 'k');
};

const categoryNames = (context: RewriteContext): InlineNames => {
  const category = deref(context, context.resources.get(XOBJECT));
  return inlineNamesOf(context.internals.objects, category?.kind === 'dictionary' ? category.entries : undefined).free;
};

// Names that earlier images of this content took are no later than the last one, so the first free index past both that name and the images converted so far is the first that neither the category nor this content uses.
const nextImageIndex = (context: RewriteContext): number => {
  context.inlineNames ??= categoryNames(context);
  return context.inlineNames(Math.max(context.inlineImages, context.lastImageName + 1));
};

/** The text state that `operation` leaves in force where `text` was, of which Tr sets the mode and Tf the font. */
export const textAfter = (text: StartText, { operator, operands }: SpannedContentOperation<MemoryStreamBytes>): StartText => {
  const [operand] = operands;
  if (operator === 'Tf') {
    return { ...text, font: operand?.kind === 'name' ? { kind: 'resource', name: copiedBytes(operand.bytes, 'the bytes of a name') } : undefined };
  }
  const mode = operator === 'Tr' && operand !== undefined ? numberValue(operand) : undefined;
  // A renderer keeps the mode in force at a Tr of any other number.
  return mode === undefined || !isTextRenderingMode(mode) ? text : { ...text, mode };
};

const updateGraphicsState = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): void => {
  const { operator } = operation;
  if (operator === 'q') {
    context.stack.push({ state: context.state, intentInherited: context.intentInherited, colors: context.colors, text: context.text });
    return;
  }
  if (operator === 'Q') {
    const saved = context.stack.pop();
    if (saved === undefined) {
      return invalid('unbalanced graphics state in page content');
    }
    context.state = saved.state;
    context.intentInherited = saved.intentInherited;
    context.colors = saved.colors;
    context.text = saved.text;
    return;
  }
  if (context.mode === 'uses') {
    context.text = textAfter(context.text, operation);
  }
  if (operator === 'ri') {
    setIntent(context, nameBytes(operation.operands[0]), operation.end);
    return;
  }
  if (operator === 'gs') {
    const entries = gsEntries(context, nameBytes(operation.operands[0]));
    if (entries !== undefined) {
      const intent = deref(context, entries.get(RENDERING_INTENT));
      if (intent?.kind === 'name') {
        setIntent(context, intent.bytes, operation.end);
      }
      // ISO 32000-1:2008, Table 58: a graphics state's Font entry is an array whose first element is an indirect reference to a font dictionary.
      const font = deref(context, entries.get(FONT));
      const [selected] = font?.kind === 'array' ? font.items : [];
      if (selected !== undefined) {
        const held = { kind: 'state', font: selected } as const;
        context.state = { ...context.state, font: held };
        context.text = { ...context.text, font: held };
      }
      updateOverprint(context, entries);
    }
    return;
  }
  if (operator === 'Tf') {
    const [name] = operation.operands;
    context.state = {
      ...context.state,
      font: name?.kind === 'name' ? { kind: 'resource', name: copiedBytes(name.bytes, 'the bytes of a name'), resources: context.resources } : undefined,
    };
    return;
  }
  if (operator === 'Tr') {
    const mode = colorValues(operation.operands, 1)[0] ?? 0;
    // As `textAfter` does.
    if (isTextRenderingMode(mode)) {
      context.state = { ...context.state, textRenderMode: mode };
    }
  }
};

const markCodes = (codes: Uint8Array, operand: ContentOperand | undefined): void => {
  if (operand?.kind === 'string') {
    for (const code of operand.bytes) {
      codes[code >> 3] = (codes[code >> 3] ?? 0) | (1 << (code % 8));
    }
  } else if (operand?.kind === 'array') {
    for (const item of operand.items) {
      markCodes(codes, item);
    }
  }
};

// ISO 32000-1:2008, Table 109: Tj, ' and " show the string that is their last operand, and TJ the strings in the array that is.
// Text shown before any Tf in the content is recorded too, because it shows the font that the content starts with, which differs between the places that paint it.
const recordText = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): void => {
  const { font } = context.state;
  const neutralised = context.mode === 'convert' && needsNeutralisation(context, textNeeds(context, operation));
  context.textNeutralised = neutralised;
  const last = context.textUses.at(-1);
  // Glyphs start in the whole graphics state of the operator that shows them (ISO 32000-1:2008, 9.6.5), so only operators in one state are one use.
  const use =
    last?.entry === context.state && last.inherited === context.intentInherited && last.colors === context.colors && last.neutralised === neutralised
      ? last
      : { font, entry: context.state, codes: new Uint8Array(32), inherited: context.intentInherited, colors: context.colors, neutralised };
  if (use !== last) {
    context.textUses.push(use);
  }
  markCodes(use.codes, operation.operands.at(-1));
};

const isImageMask = (operation: SpannedContentOperation<MemoryStreamBytes>): boolean => {
  const mask = inlineImageParameters(directValues(operation.inlineImage?.parameters ?? [])).get('ImageMask');
  return mask?.kind === 'boolean' && mask.value;
};

/** Whether the XObject that `operand` names is an image mask. */
const drawsImageMask = (context: RewriteContext, operand: ContentOperand | undefined): boolean => {
  if (operand?.kind !== 'name') {
    return false;
  }
  const { lookUp, resources } = context;
  askPage(context, resources, [{ kind: 'image-mask', name: operand.bytes }]);
  return drawnKind(lookUp, lookUp(dictionaryOf(lookUp(resources.get(XOBJECT)))?.get(operand.bytes))) === 'mask';
};

const objectOperation = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): string | undefined => {
  const { operator } = operation;
  if (operator === 'Do') {
    context.formUses.push({
      name: copiedBytes(nameBytes(operation.operands[0]), 'the bytes of a name'),
      entry: context.state,
      colors: context.colors,
      inherited: context.intentInherited,
      start: operation.start,
      end: operation.end,
    });
    return undefined;
  }
  if (operator === 'Tj' || operator === 'TJ' || operator === "'" || operator === '"') {
    recordText(context, operation);
    return undefined;
  }
  if (operator === 'sh') {
    context.shadingUses.push({
      name: copiedBytes(nameBytes(operation.operands[0]), 'the bytes of a name'),
      intent: context.state.intent,
      inherited: context.intentInherited,
    });
    return undefined;
  }
  // ISO 32000-1:2008, 8.9.6.2: an image mask has no colour space, and paints with the current colour; an image in a glyph that is read for its needs of the overprint mode has none.
  if (operator === 'BI' && operation.inlineImage !== undefined && context.mode === 'convert' && context.glyphNesting === 0 && !isImageMask(operation)) {
    const place = context.shownImages++;
    const converted = convertInlineImage({
      document: context.document,
      internals: context.internals,
      image: operation.inlineImage,
      resolve: value => sourceFor(context, value),
      writtenOut: value => writtenOut(value, context),
      moves: context.movesImages,
      options: context.options,
      intent: context.state.intent,
    });
    if (converted === undefined || (converted.own !== undefined && context.keptImages?.has(place) === true)) {
      return undefined;
    }
    if (converted.own !== undefined) {
      context.ownImages.set(place, converted.own);
    }
    // Named before this image counts as converted, and only when it moves: one that stays inline takes no name.
    const index = converted.replacement === undefined ? nextImageIndex(context) : undefined;
    context.inlineImages++;
    context.inlineImageBytes += converted.decodedBytes ?? 0;
    if (index === undefined) {
      return converted.replacement;
    }
    const name = `PWIM${String(index)}`;
    context.newInlineImages.push({ ...converted, name });
    context.lastImageName = index;
    return `/${name} Do`;
  }
  return undefined;
};

export const COLOR_OPERATORS: ReadonlySet<string> = new Set(['rg', 'RG', 'g', 'G', 'k', 'K', 'cs', 'CS', 'sc', 'SC', 'scn', 'SCN']);

// ISO 32000-1:2008, 8.6.8 Table 74: in a Pattern colour space, the last operand of scn and SCN names an entry in the Pattern subdictionary, and every other colour operator sets a colour that is not a pattern.
const selectPattern = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): void => {
  const { operator } = operation;
  const last = operation.operands.at(-1);
  const pattern = (operator === 'scn' || operator === 'SCN') && last?.kind === 'name' ? copiedBytes(last.bytes, 'the bytes of a name') : undefined;
  context.colors = operator === operator.toUpperCase() ? { ...context.colors, stroke: pattern } : { ...context.colors, fill: pattern };
};

const paintWith = (context: RewriteContext, channel: 'fill' | 'stroke'): void => {
  const color = context.colors[channel];
  if (color === 'inherited') {
    context.inheritedPaint[channel] = true;
  } else if (color !== undefined && !context.painted.has(color)) {
    context.painted.add(color);
    context.patternUses.push(color);
  }
};

/** The current colours that a path-painting operator or an inline image mask, which paints with the nonstroking colour (ISO 32000-1:2008, 8.9.6.2), paints with. */
const paintedColors = (operation: SpannedContentOperation<MemoryStreamBytes>): InheritedPaint => {
  const { operator } = operation;
  return {
    fill: FILL_PATH.has(operator) || BOTH_PATH.has(operator) || (operator === 'BI' && isImageMask(operation)),
    stroke: STROKE_PATH.has(operator) || BOTH_PATH.has(operator),
  };
};

/** Notes in `uses` what `operation` can paint with of the colours that `started` tells are those the content started with: what a Do operator draws or text shows can paint with either, which a reader of the uses decides from the object, or from the text state and codes. */
export const noteStartUse = (
  uses: StartUses,
  operation: SpannedContentOperation<MemoryStreamBytes>,
  { started, intent, text }: { readonly started: InheritedPaint; readonly intent: RenderingIntent | undefined; readonly text: StartText },
): void => {
  const { operator, operands } = operation;
  const [name] = operands;
  if (!started.fill && !started.stroke) {
    return;
  }
  if (TEXT_SHOWING.has(operator)) {
    uses.addText({ ...started, intent, text }, operands.at(-1));
  } else if (operator === 'Do') {
    if (name?.kind === 'name') {
      uses.add({ ...started, intent, drawn: copiedBytes(name.bytes, 'the bytes of a name'), text });
    }
  } else {
    const { fill, stroke } = paintedColors(operation);
    uses.add({ fill: fill && started.fill, stroke: stroke && started.stroke, intent, drawn: undefined, text });
  }
};

// What an XObject or text paints with depends on what it paints, which a reader of the uses decides from the colours its Do or text-showing operator records.
const recordPatternPaint = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): void => {
  if (context.mode === 'uses') {
    const { fill: filling, stroke: stroking } = context.colors;
    noteStartUse(context.startUses, operation, {
      started: { fill: filling === 'inherited', stroke: stroking === 'inherited' },
      intent: context.intentInherited ? undefined : context.state.intent,
      text: context.text,
    });
  }
  const { fill, stroke } = paintedColors(operation);
  if (fill) {
    paintWith(context, 'fill');
  }
  if (stroke) {
    paintWith(context, 'stroke');
  }
};

const rewriteOperation = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): string | undefined => {
  const { operator } = operation;
  if (operator === 'q' || operator === 'Q' || operator === 'ri' || operator === 'gs' || operator === 'Tf' || operator === 'Tr') {
    updateGraphicsState(context, operation);
    return undefined;
  }
  if (COLOR_OPERATORS.has(operator)) {
    selectPattern(context, operation);
    if (context.mode === 'uses') {
      return undefined;
    }
  }
  if (operator === 'rg' || operator === 'RG') {
    return directRgb(context, operation);
  }
  if (operator === 'g' || operator === 'G') {
    return directGray(context, operation);
  }
  if (operator === 'k' || operator === 'K') {
    setSpace(context, operator === 'K', { kind: 'deviceCmyk' });
    setKeptZero(context, operator === 'K', operation.operands);
    return undefined;
  }
  if (operator === 'cs' || operator === 'CS') {
    return setColorSpace(context, operation);
  }
  if (operator === 'sc' || operator === 'SC' || operator === 'scn' || operator === 'SCN') {
    return setComponents(context, operation);
  }
  recordPatternPaint(context, operation);
  return objectOperation(context, operation);
};

const FILL_PATH = new Set(['f', 'F', 'f*']);
const STROKE_PATH = new Set(['S', 's']);
const BOTH_PATH = new Set(['B', 'B*', 'b', 'b*']);
const NO_NEEDS: ModeNeeds = { zero: false, one: false };

/** What painting with the fill colour of `state`, its stroke colour or both needs. */
const paintNeeds = (state: ColorEntryState, { fill, stroke }: Paints): ModeNeeds => ({
  zero:
    state.overprintMode === 1 && ((fill && state.fillOverprint && state.fillConvertedZero) || (stroke && state.strokeOverprint && state.strokeConvertedZero)),
  one:
    (state.overprintMode === 1 || state.modeReplaced) &&
    ((fill && state.fillOverprint && state.fillKeptZero) || (stroke && state.strokeOverprint && state.strokeKeptZero)),
});

const needsNeutralisation = (context: RewriteContext, { zero, one }: ModeNeeds): boolean => {
  // ISO 32000-1:2008, 8.4.5, Table 58: OPM holds for the whole operator, so one that fills with one colour and strokes with the other, or that shows glyphs of which some paint with the one and some, themselves or through what they draw, with the other, has no mode that suits both.
  if (one && (zero || context.state.modeReplaced)) {
    throw new ValidationError('one operator paints with a converted and a DeviceCMYK colour that need different overprint modes', 'overprint-mode-change');
  }
  return zero;
};

/** What a glyph whose content cannot be told needs at most, without refusing it for what it may not paint. */
const unknownNeeds = (state: ColorEntryState): ModeNeeds => ({ ...paintNeeds(state, { fill: true, stroke: true }), one: false });

/**
 * What a glyph of `font` needs of the text operator that shows it: a d1 glyph, which gives a shape alone, what painting that with the colours of the text does (ISO 32000-1:2008, 9.6.5, Table 113), and a d0 glyph mode 0 for its own operators, whose font cannot name a graphics state that sets it.
 * The forms and patterns that a d0 glyph draws set mode 0 where they need it, and all that it paints that needs mode 1 is refused where the scan of what the text shows meets it in the state that replaces that mode.
 */
const glyphNeeds = (reading: GlyphReading, font: Type3Font, glyph: PdfReference): ModeNeeds => {
  const { document, internals, lookUp, options, state, page, glyphs } = reading;
  const key = referenceKey(glyph);
  const shapeNeeds = (shape: Shape): ModeNeeds => {
    const { paints, known } = drawnPaints(shape, {
      lookUp,
      resources: font.resources,
      page: page.entries,
      inPage: name => {
        page.valueOf({ kind: 'drawn', name });
      },
      read: (form, id) => {
        if (!glyphs.forms.has(id)) {
          const content = decodedBytes(internals, form);
          glyphs.forms.set(id, typeof content === 'string' ? undefined : shapeOf(content, REWRITE_MAX_NESTING));
        }
        return glyphs.forms.get(id);
      },
    });
    const needs = paintNeeds(state, paints);
    return known ? needs : { zero: needs.zero || unknownNeeds(state).zero, one: needs.one };
  };
  try {
    const shape = glyphs.shapes.get(key);
    if (shape !== undefined) {
      return shapeNeeds(shape);
    }
    const stream = lookUp(glyph);
    if (stream?.kind !== 'stream') {
      return NO_NEEDS;
    }
    const bytes = decodedBytes(internals, stream);
    if (typeof bytes === 'string') {
      return unknownNeeds(state);
    }
    const [first] = readContentByteSpans(bytes, REWRITE_MAX_NESTING);
    if (first?.operator !== 'd0') {
      const read = shapeOf(bytes, REWRITE_MAX_NESTING);
      glyphs.shapes.set(key, read);
      return shapeNeeds(read);
    }
    if (state.overprintMode !== 1) {
      return NO_NEEDS;
    }
    const { overprintAdjustments } = rewriteContentColors(document, memoryStreamBytes(bytes), {
      resources: font.resources ?? page.entries,
      page,
      options,
      initialState: withoutColors(state),
      overprintNames: { off: '', on: '' },
      patternSpace: reading.patternSpace,
      movesImages: false,
      lookUp,
      cache: reading.cache,
      glyphs,
      glyphNesting: reading.glyphNesting + 1,
    });
    return { zero: overprintAdjustments > 0, one: false };
  } catch (error: unknown) {
    if (mustPropagate(error)) {
      throw error;
    }
    // An operator of the glyph needs both modes, which the scan of the glyph refuses, or its need of mode 0 is refused, as that of the text that shows it then is.
    if (error instanceof ValidationError && error.reason === 'overprint-mode-change') {
      return { zero: true, one: false };
    }
    return unknownNeeds(state);
  }
};

/** What the needs of glyph `glyph` depend on of the state it is shown in. */
const needsKey = (glyph: PdfReference, state: ColorEntryState, cache: SpaceCache | undefined): string =>
  [
    referenceKey(glyph),
    state.intent,
    state.textRenderMode,
    state.overprintMode === 1,
    state.modeReplaced,
    state.fillOverprint,
    state.strokeOverprint,
    state.fillConvertedZero,
    state.strokeConvertedZero,
    state.fillKeptZero,
    state.strokeKeptZero,
    spaceKey(state.fill, cache),
    spaceKey(state.stroke, cache),
  ].join('|');

/** As `glyphNeeds` finds it, once for each `key` of `needsKey` and, where it depends on names of the page, for the values that pages give them. */
const knownGlyphNeeds = (
  reading: GlyphReading,
  font: Type3Font,
  { glyph, kept, key }: { readonly glyph: PdfReference; readonly kept: GlyphNeeds; readonly key: string },
): ModeNeeds => {
  const memo = kept.needs.get(key) ?? new PageMemo<ModeNeeds>();
  kept.needs.set(key, memo);
  // A glyph that shows itself is met while it is read, and needs then what it may paint.
  const known = kept.reading.has(key) ? unknownNeeds(reading.state) : memo.find(reading.page.valueOf);
  if (known !== undefined) {
    return known;
  }
  kept.reading.add(key);
  const page = new NotedNames(reading.page);
  const needs = glyphNeeds({ ...reading, page }, font, glyph);
  kept.reading.delete(key);
  memo.keep(page.noted, needs);
  return needs;
};

/** As `knownGlyphNeeds` finds it for text of `context`, noting in `pageNeeds` a need that depends on names of the page. */
const shownGlyphNeeds = (context: RewriteContext, font: Type3Font, { glyph, kept }: { readonly glyph: PdfReference; readonly kept: GlyphNeeds }): ModeNeeds => {
  const { document, internals, lookUp, cache, options, patternSpace, glyphs, glyphNesting, state, pageNeeds } = context;
  const reading = { document, internals, lookUp, cache, options, patternSpace, glyphs, glyphNesting, state };
  const key = needsKey(glyph, state, cache);
  if (pageNeeds === undefined) {
    return knownGlyphNeeds({ ...reading, page: context.page }, font, { glyph, kept, key });
  }
  const page = new NotedNames(context.page);
  const needs = knownGlyphNeeds({ ...reading, page }, font, { glyph, kept, key });
  if (page.noted.size > 0) {
    pageNeeds.set(`${String(kept.font)} ${key}`, {
      read: other => needsText(knownGlyphNeeds({ ...reading, page: other }, font, { glyph, kept, key })),
      value: needsText(needs),
    });
  }
  return needs;
};

const needsText = ({ zero, one }: ModeNeeds): string => `${String(zero)} ${String(one)}`;

const fontOf = (context: RewriteContext, font: TextFont | undefined): Type3Font | undefined => {
  if (font === undefined) {
    return undefined;
  }
  if (font.kind === 'state') {
    return type3Font(context.lookUp, font.font);
  }
  askPage(context, font.resources, [{ kind: 'type3-font', name: font.name }]);
  return type3Font(context.lookUp, dictionaryOf(context.lookUp(font.resources.get(FONT)))?.get(font.name));
};

/** What text needs that a text-showing operator shows. */
const textNeeds = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): ModeNeeds => {
  const { state } = context;
  if (state.overprintMode !== 1 && !state.modeReplaced) {
    return NO_NEEDS;
  }
  const font = fontOf(context, state.font);
  if (font === undefined) {
    return paintNeeds(state, { fill: FILLING_MODES.has(state.textRenderMode), stroke: STROKING_MODES.has(state.textRenderMode) });
  }
  // ISO 32000-1:2008, 9.3.6: no rendering mode but 3 has any effect on text in a Type 3 font, whose glyphs paint as their own operators do.
  if (state.textRenderMode === 3) {
    return NO_NEEDS;
  }
  // Glyphs that show one another deeper than this are not followed.
  if (context.glyphNesting >= REWRITE_MAX_NESTING) {
    return unknownNeeds(state);
  }
  const { glyphs } = context;
  let kept = glyphs.fonts.get(font.entries);
  if (kept === undefined) {
    kept = { font: glyphs.fontCount++, names: type3GlyphNames(context.internals, font), needs: new Map(), reading: new Set() };
    glyphs.fonts.set(font.entries, kept);
  }
  const codes = new Uint8Array(32);
  markCodes(codes, operation.operands.at(-1));
  let [zero, one] = [false, false];
  for (const [code, name] of kept.names.entries()) {
    const glyph = ((codes[code >> 3] ?? 0) & (1 << (code % 8))) === 0 ? null : glyphProcedure(font.charProcs, name);
    if (glyph === null) {
      continue;
    }
    const needs = shownGlyphNeeds(context, font, { glyph, kept });
    zero ||= needs.zero;
    one ||= needs.one;
  }
  return { zero, one };
};

const neutralise = (context: RewriteContext, start: number, end: number): void => {
  if (context.options.overprintMode === 'refuse') {
    throw new ValidationError('converted paint changes overprint mode 1 behaviour', 'overprint-mode-change');
  }
  const names = context.overprintNames;
  if (names === undefined) {
    return invalid('overprint resource names are missing');
  }
  // ISO 32000-1:2008, 8.6.7: OPM 1 affects zero DeviceCMYK components; Figure 9 forbids gs within a path object.
  context.edits.push({ start, end: start, text: `/${names.off} gs\n` }, { start: end, end, text: `\n/${names.on} gs` });
  context.overprintAdjustments++;
};

const recordPaint = (context: RewriteContext, operation: SpannedContentOperation<MemoryStreamBytes>): void => {
  const { operator } = operation;
  if (operator === 'BI' && operation.inlineImage === undefined) {
    throw new UnsupportedFeatureError('malformed inline image cannot be converted');
  }
  if (PATH_CONSTRUCTION.has(operator)) {
    context.pathStart ??= operation.start;
    return;
  }
  if (operator === 'n') {
    context.pathStart = undefined;
    return;
  }
  const { fill, stroke } = paintedColors(operation);
  if (fill || stroke) {
    if (needsNeutralisation(context, paintNeeds(context.state, { fill, stroke }))) {
      neutralise(context, context.pathStart ?? operation.start, operation.end);
    }
    context.pathStart = undefined;
    return;
  }
  if (operator === 'Do') {
    const needs = paintNeeds(context.state, { fill: true, stroke: false });
    if ((needs.zero || needs.one) && drawsImageMask(context, operation.operands[0]) && needsNeutralisation(context, needs)) {
      neutralise(context, operation.start, operation.end);
    }
    return;
  }
  if (TEXT_SHOWING.has(operator) && context.textNeutralised) {
    neutralise(context, operation.start, operation.end);
  }
};

export const REWRITE_MAX_NESTING = 256;

/** `state` for content that keeps the colours it starts with as they were converted where they were set, whatever intent it selects. */
export const withoutColors = (state: ColorEntryState): ColorEntryState => ({ ...state, fillColor: undefined, strokeColor: undefined });

/** The graphics state a page starts in (ISO 32000-1:2008, 8.4.1, Table 52). */
export const DEFAULT_STATE: ColorEntryState = {
  fill: { kind: 'deviceGray' },
  stroke: { kind: 'deviceGray' },
  intent: 'relativeColorimetric',
  fillOverprint: false,
  strokeOverprint: false,
  overprintMode: 0,
  modeReplaced: false,
  fillConvertedZero: false,
  strokeConvertedZero: false,
  fillKeptZero: false,
  strokeKeptZero: false,
  textRenderMode: 0,
};

interface ContextConfig {
  /** The resources that the names of the content resolve in. */
  readonly resources: PdfDictionaryEntries;
  readonly options: RewriteColorOptions;
  readonly overprintNames?: OverprintNames | undefined;
  /** The name of the Pattern space over DeviceCMYK that content selects in place of one whose colours are converted, which `resources` must hold wherever they hold such a space; without it, the colours of uncoloured tiling patterns stay as they are. */
  readonly patternSpace?: PdfName | undefined;
  /** Skip images that the page rewrite converts separately. */
  readonly skipInlineImages?: boolean;
  /** Finds the names of the image XObjects that inline images move to in an index of the XObject category that the caller shares between contents; without it, the index `inlineNamesOf` keeps. */
  readonly inlineNames?: InlineNames | undefined;
  /** Whether an inline image that only an image XObject could paint as it is painted moves to one, as it does by default, or stays as it is, for a glyph, whose font cannot name one. */
  readonly movesImages?: boolean;
  /** The inline images, by their place among those of the content, that keep the space they name, whatever intent they are painted with. */
  readonly keptImages?: ReadonlySet<number> | undefined;
  readonly initialState?: ColorEntryState | undefined;
  /** Looks up the objects that content names; the document's own lookup when absent. */
  readonly lookUp?: LookUp | undefined;
  /** Keeps the colour spaces that conversion decodes for the whole conversion. */
  readonly cache?: SpaceCache | undefined;
  /** The names of the page the content is painted on, which a Type 3 font and a form without Resources take; those of `resources` when absent, which the resources of a page are. */
  readonly page?: PageNames | undefined;
  /** Keeps what the contents converted with it read of Type 3 fonts; what this content alone reads when absent. */
  readonly glyphs?: KeptGlyphs | undefined;
  /** Filled with what the glyphs that the text of the content shows need where that depends on names of the page, through which alone the conversion depends on them where the content itself looks up no name there. */
  readonly pageNeeds?: NotedReads<PageNeed> | undefined;
  /** For the content of a glyph that is read for what it needs of the overprint mode, how many glyphs show one another down to it. */
  readonly glyphNesting?: number;
}

const newContext = (document: LoadedDocument, config: ContextConfig, reading: Pick<RewriteContext, 'internals' | 'mode' | 'lookUp'>): RewriteContext => {
  const { cache, options, resources } = config;
  return {
    document,
    ...reading,
    cache,
    resources,
    page: config.page ?? pageNames(document, { entries: resources, options, lookUp: reading.lookUp, cache }),
    options,
    edits: [],
    formUses: [],
    shadingUses: [],
    patternUses: [],
    textUses: [],
    newInlineImages: [],
    overprintNames: config.overprintNames,
    patternSpace: config.patternSpace,
    movesImages: config.movesImages ?? true,
    inlineNames: config.inlineNames,
    lastImageName: -1,
    kOnly: 0,
    inlineImages: 0,
    inlineImageBytes: 0,
    shownImages: 0,
    keptImages: config.keptImages,
    ownImages: new Map(),
    overprintAdjustments: 0,
    pathStart: undefined,
    state: config.initialState ?? DEFAULT_STATE,
    intentInherited: true,
    colors: { fill: 'inherited', stroke: 'inherited' },
    painted: new Set(),
    inheritedPaint: { fill: false, stroke: false },
    text: STARTED_TEXT,
    startUses: new StartUses(),
    textNeutralised: false,
    glyphNesting: config.glyphNesting ?? 0,
    glyphs: config.glyphs ?? keptGlyphs(),
    pageNeeds: config.pageNeeds,
    stack: [],
  };
};

/** The number of components that the resources of the content give the space an inline image names, which decides where its data ends (ISO 32000-1:2008, 8.9.7). */
const spaceComponents = (context: RewriteContext): SpaceComponents => {
  const { lookUp, resources } = context;
  const components = inlineSpaceComponents(lookUp, () => resources);
  return space => {
    if (space.kind === 'name') {
      askPage(context, resources, [{ kind: 'image-size', name: space.bytes }]);
    }
    return components(space);
  };
};

/**
 * The uses that `rewriteContentColors` records for `bytes`, from the same graphics state, found without resolving colour spaces or converting colours and inline images, so that the cost of reading content for its uses alone is that of parsing it.
 * Graphics states that gs selects are looked up through `lookUp`.
 */
export const contentUses = (
  document: LoadedDocument,
  bytes: StreamBytes,
  config: Omit<ContextConfig, 'overprintNames'> & { readonly lookUp: LookUp },
): ContentUses & { readonly startUses: ReadonlyArray<StartUse> } => {
  const context = newContext(document, config, { internals: requireInternals(document), mode: 'uses', lookUp: config.lookUp });
  for (const operation of readContentByteSpans(bytes, REWRITE_MAX_NESTING, undefined, spaceComponents(context))) {
    rewriteOperation(context, operation);
  }
  return {
    formUses: context.formUses,
    shadingUses: context.shadingUses,
    patternUses: context.patternUses,
    textUses: context.textUses,
    inheritedPaint: { ...context.inheritedPaint },
    startUses: context.startUses.list(),
  };
};

/** Rewrites only colour-setting operations; all other bytes are copied directly from the source stream. */
export const rewriteContentColors = <Data extends MemoryStreamBytes>(
  document: LoadedDocument,
  bytes: Data,
  config: ContextConfig,
): RewrittenContent<Data | Uint8Array> => {
  const internals = requireInternals(document);
  const lookUp: LookUp = config.lookUp ?? (value => internals.objects.deref(value));
  const context = newContext(document, config, { internals, mode: 'convert', lookUp });
  let operators = 0;
  for (const operation of readContentByteSpans(bytes, REWRITE_MAX_NESTING, undefined, spaceComponents(context))) {
    if (config.skipInlineImages === true && operation.inlineImage !== undefined) {
      continue;
    }
    const replacement = rewriteOperation(context, operation);
    if (replacement !== undefined) {
      context.edits.push({ start: operation.start, end: operation.end, text: replacement });
      operators++;
    }
    recordPaint(context, operation);
  }
  if (context.edits.length === 0) {
    return {
      bytes,
      operators,
      kOnly: context.kOnly,
      overprintAdjustments: 0,
      formUses: context.formUses,
      shadingUses: context.shadingUses,
      patternUses: context.patternUses,
      textUses: context.textUses,
      inheritedPaint: { ...context.inheritedPaint },
      inlineImages: context.inlineImages,
      inlineImageBytes: context.inlineImageBytes,
      newInlineImages: context.newInlineImages,
      ownImages: context.ownImages,
    };
  }
  const writer = new ByteWriter();
  const source = byteView(bytes);
  let cursor = 0;
  for (const edit of context.edits.toSorted((left, right) => left.start - right.start || left.end - right.end)) {
    if (edit.start < cursor) {
      return invalid('overlapping colour edits');
    }
    writeByteRange(writer, source, cursor, edit.start);
    writer.writeAscii(edit.text);
    cursor = edit.end;
  }
  writeByteRange(writer, source, cursor, source.length);
  return {
    bytes: writer.toUint8Array(),
    operators,
    kOnly: context.kOnly,
    overprintAdjustments: context.overprintAdjustments,
    formUses: context.formUses,
    shadingUses: context.shadingUses,
    patternUses: context.patternUses,
    textUses: context.textUses,
    inheritedPaint: { ...context.inheritedPaint },
    inlineImages: context.inlineImages,
    inlineImageBytes: context.inlineImageBytes,
    newInlineImages: context.newInlineImages,
    ownImages: context.ownImages,
  };
};
