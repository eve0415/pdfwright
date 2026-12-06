// Small pages that draw images, rendered at 72 pixels per inch so that one point is one pixel, for the image drawing tests. Internal to the tests, not exported from testing.ts.

import type { LoadOptions } from '../document/loadDocument.ts';
import type { RenderedPage, RenderPageOptions } from '../render/renderPage.ts';
import type { TestObject } from './pdfBuilder.ts';

import { loadDocument } from '../document/loadDocument.ts';
import { renderPage } from '../render/renderPage.ts';

import { latin1Text, streamBody } from './pdfBuilder.ts';
import { textPdfBytes } from './textPdf.ts';

/** One page of `width` by `height` points, its CropBox [0 0 width height], whose content draws images. */
export interface ImagePage {
  readonly width: number;
  readonly height: number;
  readonly content: string;
  /** The entries of the page's Resources dictionary, by default `/XObject<</Im1 100 0 R>>`. */
  readonly resources?: string;
  /** The image objects and what they refer to, numbered from 100. */
  readonly objects?: ReadonlyArray<TestObject>;
  readonly load?: LoadOptions;
  /** Options beside the 72 pixels per inch and the transparent background, which they may replace. */
  readonly render?: RenderPageOptions;
}

/** Renders the page on a transparent background, so that a pixel's colour is the colour drawn and its alpha the alpha drawn wherever one opaque paint covers it. */
export const renderImagePage = ({ width, height, content, resources = '/XObject<</Im1 100 0 R>>', objects = [], load, render }: ImagePage): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content, resources, entries: `/CropBox[0 0 ${String(width)} ${String(height)}]` }], objects }), load), 0, {
    size: { kind: 'resolution', pixelsPerInch: 72 },
    background: 'transparent',
    ...render,
  });

/** An image XObject numbered `number`: `dictionary` holds its entries beside Type, Subtype and Length, and `data` its stream bytes. */
export const imageObject = (number: number, dictionary: string, data: Uint8Array): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image${dictionary}`, latin1Text(data)),
});

/** A stream object numbered `number` that is not an image, such as an SMask, a function or an ICC profile: `dictionary` holds its entries beside Length. */
export const streamObject = (number: number, dictionary: string, data: Uint8Array): TestObject => ({ number, body: streamBody(dictionary, latin1Text(data)) });

/** One pixel: red, green, blue and alpha. */
export type Rgba = readonly [red: number, green: number, blue: number, alpha: number];

/** The RGBA bytes of rows of pixels, top row first. */
export const rgbaRows = (...rows: ReadonlyArray<ReadonlyArray<Rgba>>): Array<number> => rows.flatMap(row => row.flatMap(pixel => [...pixel]));

/** An opaque grey pixel. */
export const grey = (value: number): Rgba => [value, value, value, 255];

/** The pixel nothing paints on the transparent background. */
export const CLEAR: Rgba = [0, 0, 0, 0];

/** The grey placeholder fully covering a pixel at alpha 255. */
export const PLACEHOLDER: Rgba = [128, 128, 128, 255];

/** LZWDecode data (ISO 32000-1:2008, 7.4.4.2) for `bytes`: a clear-table code, one 9-bit literal code per byte and the end-of-data code, packed from the most significant bit; fewer than 250 literals keep every code 9 bits wide under either EarlyChange. */
export const lzwLiterals = (bytes: Iterable<number>): Uint8Array => {
  const codes = [256, ...bytes, 257];
  const bits = codes.map(code => code.toString(2).padStart(9, '0')).join('');
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return Uint8Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2));
};
