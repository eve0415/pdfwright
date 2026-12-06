import type { PdfObject } from '../../object/pdfObject.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfName, pdfReference, pdfString } from '../../object/pdfObject.ts';
import { gammaCurveTag, iccProfileBytes } from '../../testing/iccProfileBytes.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { RenderColours } from './renderColour.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collect = async (): Promise<void> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  // A WeakRef keeps its target until the job that made or read it has ended, so each collection runs in a later task.
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

// A resolver over a document of `objects` whose parsed objects are not cached, so that nothing but the resolver can hold a space it was given.
const resolverOver = (objects: ReadonlyArray<TestObject>): RenderColours => {
  const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects }), { parsedObjectCacheBytes: 0 }));
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  return new RenderColours(internals);
};

// The kind of space each of `spaces` resolves to under its resources, and whether each is still alive once only weak references to it are left and the collector has run.
const resolvedAndCollected = async (
  colours: RenderColours,
  spaces: () => ReadonlyArray<readonly [PdfObject, PdfDictionaryEntries | undefined]>,
): Promise<{ kinds: Array<string>; alive: Array<boolean> }> => {
  const resolve = () => {
    const given = spaces();
    const kinds = inOperation(() => given.map(([space, resources]) => colours.resolve(space, resources).kind));
    return { kinds, refs: given.map(([space]) => new WeakRef(space)) };
  };
  const { kinds, refs } = resolve();
  await collect();
  return { kinds, alive: refs.map(ref => ref.deref() !== undefined) };
};

// [/DeviceRGB (…)] with a string of 16 MiB, which its own object counts past the 16 MiB the kept spaces may count.
const oversized = (): PdfObject => pdfArray([pdfName('DeviceRGB'), pdfString(new Uint8Array(16 * 1024 * 1024))]);

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
const grayProfile = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.8)]] });

// [/Separation/S [/ICCBased 100 0 R] 101 0 R], whose tint transform, object 101, is a sampled function of `samples` zeros: with 16,769,479 samples the space counts 16,776,529 bytes alone, and with the profile its alternate names, counted 688 bytes, a byte more than 16 MiB; with one sample fewer it counts exactly 16 MiB with the profile.
const separationOver = (samples: number) => ({
  colours: resolverOver([
    { number: 100, body: streamBody('/N 1/Filter/ASCIIHexDecode', `${hex(grayProfile)}>`) },
    {
      number: 101,
      body: streamBody(
        `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(samples)}]/BitsPerSample 8/Filter/FlateDecode`,
        latin1Text(deflateZlib(new Uint8Array(samples))),
      ),
    },
  ]),
  space: () => pdfArray([pdfName('Separation'), pdfName('S'), pdfArray([pdfName('ICCBased'), pdfReference(100, 0)]), pdfReference(101, 0)]),
});

describe('the spaces a resolver keeps', () => {
  it('holds a space refused for what its own object counts only weakly, under resources and under none', async () => {
    const colours = resolverOver([]);
    const resources = new PdfDictionaryEntries();
    const outcome = await resolvedAndCollected(colours, () => [
      [oversized(), undefined],
      [oversized(), resources],
    ]);
    expect({ ...outcome, keptBytes: colours.keptBytes }).toStrictEqual({ kinds: ['unreadable', 'unreadable'], alive: [false, false], keptBytes: 0 });
  });

  it('holds a space refused for what it counts with its profiles only weakly, and keeps one counted exactly 16 MiB with them', async () => {
    const refused = separationOver(16_769_479);
    const fits = separationOver(16_769_478);
    expect([
      await resolvedAndCollected(refused.colours, () => [[refused.space(), undefined]]),
      await resolvedAndCollected(fits.colours, () => [[fits.space(), undefined]]),
    ]).toStrictEqual([
      { kinds: ['unreadable'], alive: [false] },
      { kinds: ['colour'], alive: [true] },
    ]);
  });
});
