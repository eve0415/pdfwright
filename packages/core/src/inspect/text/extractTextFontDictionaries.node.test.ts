import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { extractText } from './extractText.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The bytes of the heap and of ArrayBuffers in use after two collections, which only the node project can count; the node project starts its workers with --expose-gc.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  gc();
  gc();
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('process.memoryUsage is not available');
  }
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || typeof usage.heapUsed !== 'number' || !('arrayBuffers' in usage) || typeof usage.arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return usage.heapUsed + usage.arrayBuffers;
};

// A TrueType program whose cmap maps U+0041 to glyph 1.
const PROGRAM = syntheticTrueType({ name: 'Mapped', glyphs: [{ advance: 500 }, { advance: 600 }], characters: [[0x41, 1]] });

const FORMS = 40;
const DESCRIPTOR_ITEMS = 5000;
const SENTINEL = 9999;
// An image drawn before SENTINEL, so that the document, which holds only the object parsed last in an operation and none between operations, holds it rather than a form when SENTINEL is read.
const PARSED_LAST = 9998;
const IMAGE = streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '\u0080');

// A page that draws FORMS forms, objects 300 on, each showing one code in its font F, written directly in the form's resources: a Type 0 font whose CIDFontType2 descendant, written in it, has a descriptor written in it that embeds program 12 and holds an array of DESCRIPTOR_ITEMS empty dictionaries; then draws images PARSED_LAST and SENTINEL. No object but the form holds a font's dictionary, so once the form is drawn only what extractText keeps of the font holds it.
const directFontFormsPage = (): Uint8Array => {
  const font = `<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor<</Type/FontDescriptor/FontName/X/Flags 4/FontFile2 12 0 R/Pad[${'<<>>'.repeat(DESCRIPTOR_ITEMS)}]>>>>]>>`;
  const forms = Array.from({ length: FORMS }, (_, index) => ({
    number: 300 + index,
    body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Font<</F ${font}>>>>`, 'BT /F 1 Tf <0001> Tj ET'),
  }));
  return textPdfBytes({
    pages: [
      {
        content: `${forms.map(({ number }) => `/X${String(number)} Do`).join(' ')} /P Do /S Do`,
        resources: `/XObject<<${forms.map(({ number }) => `/X${String(number)} ${String(number)} 0 R`).join('')}/P ${String(PARSED_LAST)} 0 R/S ${String(SENTINEL)} 0 R>>`,
        mediaBox: '0 0 10 10',
      },
    ],
    objects: [{ number: 12, body: streamBody('', latin1Text(PROGRAM)) }, { number: PARSED_LAST, body: IMAGE }, { number: SENTINEL, body: IMAGE }, ...forms],
  });
};

describe('the font dictionaries extractText keeps', () => {
  it('holds the dictionary of a direct font it shows, whose descriptor written in it holds a large array, only while its font cache keeps the font', () => {
    let held: number | undefined;
    const loaded = loadDocument(directFontFormsPage(), {
      parsedObjectCacheBytes: 0,
      maxObjectValues: 1_000_000,
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === SENTINEL) {
          held ??= heldBytes();
        }
      },
    });
    const before = heldBytes();
    const text = extractText(loaded, 0);
    // Each descriptor counts about 1.5 MB, so the font cache keeps about 11 of the fonts, which hold about 16.7 MB when SENTINEL is read; the dictionaries of all 40 shown fonts would hold about 57 MB.
    expect([
      text.glyphs.length,
      text.fonts.filter(({ cmap }) => cmap !== undefined).length,
      held === undefined ? undefined : held - before < 30_000_000,
    ]).toStrictEqual([FORMS, FORMS, true]);
  });
});
