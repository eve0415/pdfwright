import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TextPdf } from '../../testing/textPdf.ts';
import type { RenderColoursOptions, RenderColourWarning } from '../colour/renderColour.ts';
import type { RenderSpace } from '../colour/renderSpace.ts';

import { interpretPage } from '../../content/interpreter.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderColours } from '../colour/renderColour.ts';

export const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
export const iccStream = (number: number, components: number, bytes: Uint8Array, entries = ''): TestObject => ({
  number,
  body: streamBody(`/N ${String(components)}${entries}/Filter/ASCIIHexDecode`, `${hex(bytes)}>`),
});

export interface Painted {
  readonly space: RenderSpace;
  readonly components: ReadonlyArray<number>;
}

// The fill space and colour of each fill a page paints, resolved as a renderer resolves them, with the warnings resolving gave.
export const paintsOf = (
  input: TextPdf,
  options?: RenderColoursOptions,
): { readonly paints: Array<Painted>; readonly warnings: ReadonlyArray<RenderColourWarning>; readonly colours: RenderColours } =>
  inOperation(() => {
    const document = loadDocument(textPdfBytes(input));
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const colours = new RenderColours(internals, options);
    const paints: Array<Painted> = [];
    interpretPage(internals, 0, {
      paint: event => {
        const [use] = event.colorSpaces;
        // The page's own paints, not those of a tiling pattern's cell.
        if (use !== undefined && event.context.sources.length === 1) {
          paints.push({ space: colours.resolve(use.space, event.resources), components: use.components });
        }
        return undefined;
      },
    });
    return { paints, warnings: colours.warnings, colours };
  });

export const rgb = (value: number): Array<number> => [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];

export const converter = (
  content: string,
  resources = '',
  objects: ReadonlyArray<TestObject> = [],
  options?: RenderColoursOptions,
): Extract<RenderSpace, { kind: 'colour' }> => {
  const space = paintsOf({ pages: [{ content, resources }], objects }, options).paints[0]?.space;
  if (space?.kind !== 'colour') {
    throw new Error('the space converts no colours');
  }
  return space;
};
export const row = (
  space: Extract<RenderSpace, { kind: 'colour' }>,
  decode: ReadonlyArray<number> | undefined,
  bits: number,
  samples: ReadonlyArray<number>,
): Array<Array<number>> => {
  const pixels = samples.length / space.components;
  // Alpha bytes start at 7 and must stay so.
  const output = new Uint8Array(pixels * 4).fill(7);
  inOperation(() => {
    space.rows(decode, bits)(Uint8Array.from(samples), output, pixels);
  });
  return Array.from({ length: pixels }, (_, pixel) => [...output.subarray(pixel * 4, pixel * 4 + 4)]);
};
