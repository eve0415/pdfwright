import type { InspectWarningCode } from '../content/inspectWarning.ts';
import type { InterpretResult } from '../content/interpreter.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { CMapProvider } from '../font/cmap/cmapProvider.ts';
import type { IccProfile } from '../icc/iccProfile.ts';
import type { RenderSize } from './page/deviceSpace.ts';
import type { FontProvider } from './page/drawText.ts';
import type { RenderWarning, RenderWarningKind } from './page/renderWarnings.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { createColorTransform } from '../color/createColorTransform.ts';
import { srgbColorSource } from '../color/srgbSource.ts';
import { interpretPage, processedBytesCap } from '../content/interpreter.ts';
import { OptionalContent } from '../content/optionalContent.ts';
import { internalsOf, withCappedDocumentOperation } from '../document/documentInternals.ts';
import { readPageGeometry } from '../document/pageGeometry.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';
import { FontCache } from '../font/loadFont.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';

import { RenderColours } from './colour/renderColour.ts';
import { ClipChain } from './page/clipChain.ts';
import { deviceSpace } from './page/deviceSpace.ts';
import { PageDrawer } from './page/drawPage.ts';
import { FontProviderError, TextDrawer } from './page/drawText.ts';
import { pageTarget } from './page/pageRender.ts';
import { PaintColours } from './page/paintColour.ts';
import { RenderCharges } from './page/renderCharges.ts';
import { RenderWarnings } from './page/renderWarnings.ts';
import { RenderMemory } from './renderMemory.ts';

/** A page boundary renderPage can draw: the page is drawn inside the box, intersected with the MediaBox (ISO 32000-1:2008, 14.11.2). */
export type RenderBox = 'CropBox' | 'MediaBox' | 'BleedBox' | 'TrimBox' | 'ArtBox';

/** Options for renderPage. */
export interface RenderPageOptions {
  /** The size of the result, by default `{ kind: 'fit', width: 1024, height: 1024 }`. */
  readonly size?: RenderSize;
  /** The page boundary drawn, by default `CropBox`. */
  readonly box?: RenderBox;
  /** `default` (the default) hides the optional content the document's default configuration turns off; `ignore` draws everything. */
  readonly optionalContent?: 'default' | 'ignore';
  /** Which annotations' normal appearances are drawn over the page: those displayed on a screen, neither Hidden nor NoView (`view`, the default), those that print (`printable`), or none. */
  readonly annotations?: 'view' | 'printable' | 'none';
  /** `honour` (the default) converts device colours through the document's output intent profile; `ignore` reads none. */
  readonly outputIntent?: 'honour' | 'ignore';
  /** A CMYK ICC profile that converts DeviceCMYK where neither a DefaultCMYK space nor an honoured output intent applies, in place of the built-in default CMYK profile. */
  readonly defaultCmykProfile?: Uint8Array;
  /** `paper` (the default) draws on opaque white; `transparent` on transparent black. */
  readonly background?: 'paper' | 'transparent';
  /** Gives a font program for a font whose own program cannot be drawn, called once per font; what it throws propagates from renderPage unchanged. */
  readonly fontProvider?: FontProvider;
  /** Supplies predefined CMaps that Type 0 fonts name, as for text extraction. */
  readonly cmapProvider?: CMapProvider;
  /** The most pixels the page buffer may hold, by default 2,097,152; past it ResourceLimitError `max-render-pixels` is thrown before anything is allocated. */
  readonly maxPixels?: number;
  /** The most bytes the rendering buffers other than the page's may hold at once, by default 33,554,432 (32 MiB); an object whose buffers would pass it is skipped with a `paint-not-drawn` warning. */
  readonly maxRenderBytes?: number;
  /** The most bytes the call may process, capped by the document's own limit. */
  readonly maxProcessedBytes?: number;
}

/** A rendered page: `width` by `height` pixels of 8-bit sRGB with straight alpha, four bytes a pixel, rows top to bottom, and what was drawn otherwise than the page describes. */
export interface RenderedPage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray<ArrayBuffer>;
  readonly warnings: ReadonlyArray<RenderWarning>;
}

const BOXES: ReadonlySet<unknown> = new Set<RenderBox>(['CropBox', 'MediaBox', 'BleedBox', 'TrimBox', 'ArtBox']);
const OPTIONAL_CONTENT: ReadonlySet<unknown> = new Set(['default', 'ignore']);
const ANNOTATIONS: ReadonlySet<unknown> = new Set(['view', 'printable', 'none']);
const OUTPUT_INTENT: ReadonlySet<unknown> = new Set(['honour', 'ignore']);
const BACKGROUND: ReadonlySet<unknown> = new Set(['paper', 'transparent']);
const DEFAULT_SIZE: RenderSize = { kind: 'fit', width: 1024, height: 1024 };

const refused = (name: string, value: unknown, expected: string): InvalidArgumentError =>
  new InvalidArgumentError(`renderPage: ${name} ${shownValue(value)} is not ${expected}`);

const oneOf = <T extends string>(name: string, value: unknown, allowed: ReadonlySet<unknown>, fallback: T, isT: (value: unknown) => value is T): T => {
  if (value === undefined) {
    return fallback;
  }
  if (!allowed.has(value) || !isT(value)) {
    throw refused(name, value, `one of ${[...allowed].join(', ')}`);
  }
  return value;
};

const count = (name: string, value: unknown): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw refused(name, value, 'a non-negative safe integer');
  }
  return value;
};

const positiveCount = (name: string, value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw refused(name, value, 'a positive safe integer');
  }
  return value;
};

const sizeOf = (value: unknown): RenderSize => {
  if (value === undefined) {
    return DEFAULT_SIZE;
  }
  if (typeof value !== 'object' || value === null || !('kind' in value)) {
    throw refused('size', value, 'a resolution or fit size');
  }
  if (value.kind === 'resolution') {
    const pixelsPerInch = 'pixelsPerInch' in value ? value.pixelsPerInch : undefined;
    if (typeof pixelsPerInch !== 'number' || !Number.isFinite(pixelsPerInch) || pixelsPerInch <= 0) {
      throw refused('size.pixelsPerInch', pixelsPerInch, 'a positive finite number');
    }
    return { kind: 'resolution', pixelsPerInch };
  }
  if (value.kind === 'fit') {
    return {
      kind: 'fit',
      width: positiveCount('size.width', 'width' in value ? value.width : undefined),
      height: positiveCount('size.height', 'height' in value ? value.height : undefined),
    };
  }
  throw refused('size.kind', value.kind, 'one of resolution, fit');
};

// The resolver's conversion of DeviceCMYK, built here so that a profile that cannot convert DeviceCMYK to sRGB is refused before anything is drawn.
const cmykProfileOf = (value: unknown): IccProfile | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (!isUint8Array(value)) {
    throw refused('defaultCmykProfile', value, 'a Uint8Array');
  }
  try {
    const profile = parseIccProfile(value);
    if (profile.header.colorSpace !== 'CMYK') {
      const space = profile.header.colorSpace;
      throw new InvalidArgumentError(
        `renderPage: defaultCmykProfile is a ${typeof space === 'string' ? space : `${String(space.colorants)}-colour`} profile, not a CMYK profile`,
      );
    }
    const transform = createColorTransform({ kind: 'icc', profile }, srgbColorSource().profile, {
      intent: 'relativeColorimetric',
      blackPointCompensation: true,
    });
    if (transform.inputChannels !== 4) {
      throw new InvalidArgumentError('renderPage: defaultCmykProfile does not convert four components');
    }
    transform.convert(new Float64Array(4), new Float64Array(3));
    return profile;
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError || error instanceof InvalidArgumentError) {
      throw error;
    }
    throw new InvalidArgumentError(
      `renderPage: defaultCmykProfile cannot convert DeviceCMYK to sRGB: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

interface Checked {
  readonly size: RenderSize;
  readonly box: RenderBox;
  readonly optionalContent: 'default' | 'ignore';
  readonly annotations: 'view' | 'printable' | 'none';
  readonly outputIntent: 'honour' | 'ignore';
  readonly background: 'paper' | 'transparent';
  readonly defaultCmykProfile: IccProfile | undefined;
  readonly fontProvider: FontProvider | undefined;
  readonly maxPixels: number | undefined;
  readonly maxRenderBytes: number | undefined;
}

const isBox = (value: unknown): value is RenderBox => BOXES.has(value);
const isOptionalContent = (value: unknown): value is 'default' | 'ignore' => OPTIONAL_CONTENT.has(value);
const isAnnotations = (value: unknown): value is 'view' | 'printable' | 'none' => ANNOTATIONS.has(value);
const isOutputIntent = (value: unknown): value is 'honour' | 'ignore' => OUTPUT_INTENT.has(value);
const isBackground = (value: unknown): value is 'paper' | 'transparent' => BACKGROUND.has(value);

// A caller without type checking can pass anything, so every option is checked before anything is drawn.
const checked = (options: RenderPageOptions): Checked => {
  const fontProvider: unknown = options.fontProvider;
  if (fontProvider !== undefined && typeof fontProvider !== 'function') {
    throw refused('fontProvider', fontProvider, 'a function');
  }
  const cmapProvider: unknown = options.cmapProvider;
  if (
    cmapProvider !== undefined &&
    (typeof cmapProvider !== 'object' || cmapProvider === null || !('cmap' in cmapProvider) || typeof cmapProvider.cmap !== 'function')
  ) {
    throw refused('cmapProvider', cmapProvider, 'an object with a cmap function');
  }
  const result: Checked = {
    size: sizeOf(options.size),
    box: oneOf('box', options.box, BOXES, 'CropBox', isBox),
    optionalContent: oneOf('optionalContent', options.optionalContent, OPTIONAL_CONTENT, 'default', isOptionalContent),
    annotations: oneOf('annotations', options.annotations, ANNOTATIONS, 'view', isAnnotations),
    outputIntent: oneOf('outputIntent', options.outputIntent, OUTPUT_INTENT, 'honour', isOutputIntent),
    background: oneOf('background', options.background, BACKGROUND, 'paper', isBackground),
    fontProvider: options.fontProvider,
    maxPixels: count('maxPixels', options.maxPixels),
    maxRenderBytes: count('maxRenderBytes', options.maxRenderBytes),
    defaultCmykProfile: undefined,
  };
  return { ...result, defaultCmykProfile: cmykProfileOf(options.defaultCmykProfile) };
};

// The render warning that reports an interpreter warning, or undefined for one that says nothing was left out: an unknown operator or one with bad operands, unbalanced marked content, a font's widths or Unicode mapping, and what optional content reading recovered from.
// A font's `font-unreadable` and `cmap-unavailable` for its Encoding (the other `cmap-unavailable` is the CID-to-Unicode map, which only text extraction reads) leave glyphs undrawn, and a missing resource, a form that draws itself and unreadable content leave what they name undrawn.
const forwardedKind = (code: InspectWarningCode, detail: string): RenderWarningKind | undefined => {
  switch (code) {
    case 'content-unreadable':
    case 'content-cycle':
    case 'resource-missing':
      return 'content-unreadable';
    case 'font-unreadable':
      return 'font-not-drawn';
    case 'cmap-unavailable':
      return detail.includes(': the predefined CMap ') ? 'font-not-drawn' : undefined;
    default:
      return undefined;
  }
};

const render = (
  parts: DocumentInternals,
  document: LoadedDocument,
  pageIndex: number,
  options: RenderPageOptions,
  observe: (memory: RenderMemory) => void,
): RenderedPage => {
  const settings = checked(options);
  if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= parts.pages.length) {
    throw refused('pageIndex', pageIndex, `a page index from 0 to ${String(parts.pages.length - 1)}`);
  }
  const { maxPixels, maxRenderBytes } = settings;
  const memory = new RenderMemory({ maxPixels, maxRenderBytes });
  observe(memory);
  const geometry = readPageGeometry(document, pageIndex, settings.box);
  const device = deviceSpace(geometry, settings.size, memory);
  const { width, height } = device;
  const rgba = new Uint8ClampedArray(width * height * 4);
  if (settings.background === 'paper') {
    rgba.fill(255);
  }
  const warnings = new RenderWarnings();
  const warn = warnings.add.bind(warnings);
  const { outputIntent, defaultCmykProfile } = settings;
  const colours = new RenderColours(parts, document.catalog(), defaultCmykProfile === undefined ? { outputIntent } : { outputIntent, defaultCmykProfile });
  const surface = {
    target: pageTarget(rgba, width, height),
    memory,
    charges: new RenderCharges(),
    guard: { left: -1, top: -1, right: width + 1, bottom: height + 1 },
  };
  const root = { rect: device.page };
  const text = new TextDrawer(parts, settings.fontProvider, warn);
  const chain = new ClipChain(surface, root, device.matrix, text);
  const paints = new PaintColours(colours, parts, warn);
  const drawer = new PageDrawer({ surface, device: device.matrix, root, chain, paints, text, colours, document: parts, warn });
  let result: InterpretResult;
  try {
    result = interpretPage(parts, pageIndex, {
      fonts: new FontCache(parts, options.cmapProvider),
      optionalContent: settings.optionalContent === 'ignore' ? 'ignore' : new OptionalContent(parts),
      annotations: settings.annotations,
      forms: 'every-draw',
      draw: event => {
        drawer.draw(event);
        return undefined;
      },
    });
  } finally {
    chain.release();
  }
  paints.drain();
  for (const { code, detail } of result.warnings) {
    const kind = forwardedKind(code, detail);
    if (kind !== undefined) {
      warn(kind, detail, detail);
    }
  }
  return { width, height, rgba, warnings: warnings.list() };
};

/**
 * Renders page `pageIndex` of `document` to 8-bit sRGB pixels with straight alpha, rows top to bottom, inside one document operation: the page box chosen by `box`, rotated by the page's Rotate and scaled by its UserUnit (ISO 32000-1:2008, 14.11.2, Table 30), at the size `size` gives, with the content interpreted as the page's content streams and the chosen annotations' appearances describe it.
 * Paths, text and clips are drawn with anti-aliasing; transparency groups, soft masks, blend modes, shadings and patterns are approximated, images are drawn as grey placeholders, and a font whose program cannot be drawn is drawn from `fontProvider` or as grey boxes, each with a warning.
 * Throws InvalidArgumentError for a document this library did not load, a page index that is not a page and an option outside its domain, naming it; ResourceLimitError `max-render-pixels` before anything is allocated for a page past `maxPixels`, and for the processed-bytes meter, the interpreter's limits and the colour resolver's; and what `fontProvider` throws, unchanged. An object past a limit that bounds one object, or that cannot be read, is skipped with a `paint-not-drawn` warning.
 */
export const renderPage = (document: LoadedDocument, pageIndex: number, options: RenderPageOptions = {}): RenderedPage =>
  renderPageObserved(document, pageIndex, options, () => undefined);

/** renderPage, giving `observe` the call's render memory once it is made, so that a test can read what stays reserved after the call returns or throws. */
export const renderPageObserved = (
  document: LoadedDocument,
  pageIndex: number,
  options: RenderPageOptions,
  observe: (memory: RenderMemory) => void,
): RenderedPage => {
  try {
    return withCappedDocumentOperation(document, processedBytesCap('renderPage', options), () => {
      const parts = internalsOf(document);
      if (parts === undefined) {
        throw new InvalidArgumentError('renderPage: the document was not loaded by loadDocument');
      }
      const given: unknown = options;
      if (typeof given !== 'object' || given === null) {
        throw refused('options', given, 'an object');
      }
      return render(parts, document, pageIndex, options, observe);
    });
  } catch (error: unknown) {
    if (error instanceof FontProviderError) {
      throw error.error;
    }
    throw error;
  }
};
