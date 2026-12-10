import type { PaintEvent } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadOptions } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderSpace } from './renderColour.ts';

import { buildPdf } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import displayP3Bytes from '../../../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import { interpretPage } from '../../content/interpreter.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { PdfDictionaryEntries, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { PaintColours } from '../page/paintColour.ts';
import { renderPage } from '../renderPage.ts';

import { OmittedColorants } from './omittedColorants.ts';
import { RenderColours } from './renderColour.ts';

// At a keptStateScaleBytes of 524,288 one space may count 262,144 bytes.
const SCALE_BYTES = 524_288;
// A stitching function of 85 Type 2 functions, whose 86 function objects count 264,192 bytes, past that bound.
const STITCHING = `<</FunctionType 3/Domain[0 1]/Functions[${'<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>'.repeat(85)}]/Bounds[${Array.from({ length: 84 }, (_, bound) => String((bound + 1) / 85)).join(' ')}]/Encode[${'0 1 '.repeat(85)}]>>`;
// Object 20, a Separation space refused for its tint transform, object 60; object 21, a Separation space that is drawn.
const SPOTS: ReadonlyArray<TestObject> = [
  { number: 20, body: '[/Separation/Big/DeviceGray 60 0 R]' },
  { number: 60, body: STITCHING },
  { number: 21, body: '[/Separation/Small/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]' },
];
// Object 30, a DeviceN space over Spot and Other whose calculator tint transform, object 70, counts past the bound; object 31, the same space with a short program, object 71.
const NAMED: ReadonlyArray<TestObject> = [
  { number: 30, body: '[/DeviceN[/Spot/Other]/DeviceGray 70 0 R]' },
  { number: 70, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', `{${'0 pop '.repeat(2000)}add 1 exch sub}`) },
  { number: 31, body: '[/DeviceN[/Spot/Other]/DeviceGray 71 0 R]' },
  { number: 71, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{add 1 exch sub}') },
];
const hex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
// A Display P3 profile of 480 bytes, three components.
const P3: TestObject = {
  number: 102,
  body: `<</N 3/Filter/ASCIIHexDecode/Length ${String(displayP3Bytes.length * 2 + 1)}>>\nstream\n${hex(displayP3Bytes)}>\nendstream`,
};

// The document of one page holding `objects`, loaded with a cache of `cache` bytes of parsed objects when given, and how many times it has parsed object `number` from its source.
const opened = (
  objects: ReadonlyArray<TestObject>,
  cache?: number,
  page: { readonly resources: string; readonly content: string } = { resources: '', content: '' },
) => {
  const read: Array<number> = [];
  const load: LoadOptions = {
    beforeRead: event => {
      if (event.kind === 'object') {
        read.push(event.objectNumber);
      }
    },
  };
  if (cache !== undefined) {
    load.parsedObjectCacheBytes = cache;
  }
  const internals = internalsOf(loadDocument(textPdfBytes({ pages: [page], objects }), load));
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  return { internals, reads: (number: number): number => read.filter(item => item === number).length };
};

const omitting = (internals: DocumentInternals): OmittedColorants => new OmittedColorants([new TextEncoder().encode('Spot')], internals);

const converted = (space: RenderSpace): number | string => (space.kind === 'colour' ? space.toSrgb([1, 0]) : space.kind);

const FILL = '/Big cs 0.25 scn 0 0 1 1 re f';
// An ICCBased space whose profile stream alone exceeds the bound.
const OVERSIZED_ICC: TestObject = { number: 102, body: streamBody('/N 3', '0'.repeat(270_000)) };

// A paint in /Big, with the objects for a shading or an inline image whose colour space is also /Big.
const paintSequence = (content: string) => {
  const { bytes } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 1 1]/Contents 4 0 R/Resources<</ColorSpace<</Big 20 0 R>>/Shading<</Sh<</ShadingType 2/ColorSpace 20 0 R/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>>>>>>>',
        },
        { number: 4, body: streamBody('', content) },
        ...SPOTS,
      ],
    },
  ]);
  const reads: Array<number> = [];
  const document = loadDocument(bytes, {
    parsedObjectCacheBytes: 0,
    beforeRead: event => {
      if (event.kind === 'object' && (event.objectNumber === 20 || event.objectNumber === 60)) {
        reads.push(event.objectNumber);
      }
    },
  });
  const page = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, keptStateScaleBytes: SCALE_BYTES });
  return { rgba: [...page.rgba], warnings: page.warnings, reads };
};

describe('a colour space refused for what it counts, remembered by its reference', () => {
  it.each([
    { route: 'a shading', paint: '/Sh sh' },
    { route: 'an inline image', paint: 'BI /W 1 /H 1 /BPC 8 /CS /Big ID x EI' },
  ])('reuses a refusal by object for $route after finding it by reference', ({ paint }) => {
    const first = paintSequence(FILL);
    const mixed = paintSequence(`${FILL} ${FILL} ${paint}`);
    expect(first).toStrictEqual({
      rgba: [255, 255, 255, 255],
      warnings: [
        { kind: 'colour-space-unreadable', reason: 'color-space-bytes', detail: 'colour space /Big (20 0 R): the colour space counts more than 262144 bytes' },
      ],
      reads: [20, 60],
    });
    expect(mixed).toStrictEqual({ ...first, reads: [20, 60, 20] });
  });

  it('is not remembered under a reference that an edit has since pointed at another space', () => {
    const kinds = inOperation(() => {
      const { internals } = opened(SPOTS, undefined);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES });
      const reference = pdfReference(20, 0);
      const first = colours.resolve(internals.objects.deref(reference), undefined, undefined, 'left-out', reference).kind;
      const replacement = internals.objects.deref(pdfReference(21, 0));
      if (replacement !== undefined) {
        internals.objects.set(reference, replacement);
      }
      return [first, colours.resolve(internals.objects.deref(reference), undefined, undefined, 'left-out', reference).kind];
    });
    expect(kinds).toStrictEqual(['unreadable', 'colour']);
  });

  it('is not given the reference of a paint read before an edit that pointed it at another space', () => {
    const kinds = inOperation(() => {
      const { internals } = opened(SPOTS, undefined, { resources: '/ColorSpace<</R 20 0 R>>', content: '/R cs 0.5 scn 0 0 1 1 re f' });
      const paints = new PaintColours(new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES }), internals, () => undefined);
      const events: Array<PaintEvent> = [];
      interpretPage(internals, 0, {
        paint: event => {
          events.push(event);
        },
      });
      const replacement = internals.objects.deref(pdfReference(21, 0));
      if (replacement !== undefined) {
        internals.objects.set(pdfReference(20, 0), replacement);
      }
      // The paint read before the edit gives the space it read, refused, but not its reference, which now names the space drawn.
      const found = events.map(event => paints.spaceOf(event, 0)?.kind ?? 'none');
      interpretPage(internals, 0, {
        paint: event => {
          found.push(paints.spaceOf(event, 0)?.kind ?? 'none');
        },
      });
      return found;
    });
    expect(kinds).toStrictEqual(['unreadable', 'colour']);
  });

  it.each([
    { part: 'Pattern underlying', space: '[/Pattern[/Separation/Big/DeviceGray 60 0 R]]', read: 60, kind: 'pattern' },
    {
      part: 'Separation alternate',
      space: '[/Separation/Big[/ICCBased 102 0 R]<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>]',
      read: 102,
      kind: 'unreadable',
    },
    { part: 'Indexed base', space: '[/Indexed[/Separation/Big/DeviceGray 60 0 R]1<00ff>]', read: 60, kind: 'unreadable' },
  ])('gives the reference to the space read through it and not to a direct part of it ($part)', ({ space, read, kind }) => {
    const found = inOperation(() => {
      const { internals, reads } = opened([{ number: 12, body: space }, { number: 60, body: STITCHING }, OVERSIZED_ICC], 0);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES });
      const reference = pdfReference(12, 0);
      const kinds = [0, 1].map(() => colours.resolve(internals.objects.deref(reference), undefined, undefined, 'left-out', reference).kind);
      return { kinds, space: reads(12), part: reads(read) };
    });
    expect(found).toStrictEqual({ kinds: [kind, kind], space: 2, part: 2 });
  });

  it('is found refused by its object when met again through its reference', () => {
    const found = inOperation(() => {
      const { internals, reads } = opened(SPOTS, 64);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES });
      const reference = pdfReference(20, 0);
      const space = internals.objects.deref(reference);
      const first = colours.resolve(space, undefined).kind;
      // Parsing object 21 takes the tint transform out of the document's cache of 64 bytes, so that a build after it would read object 60 again.
      internals.objects.deref(pdfReference(21, 0));
      const second = colours.resolve(space, undefined, undefined, 'left-out', reference).kind;
      const again = internals.objects.deref(reference);
      return {
        kinds: [first, second, colours.resolve(again, undefined, undefined, 'left-out', reference).kind],
        parsedAgain: space !== again,
        transform: reads(60),
      };
    });
    expect(found).toStrictEqual({ kinds: ['unreadable', 'unreadable', 'unreadable'], parsedAgain: true, transform: 1 });
  });

  it('reuses a refusal for a parsed luminosity group colour space after finding it by reference', () => {
    const found = inOperation(() => {
      const { internals, reads } = opened([{ number: 12, body: '[/ICCBased 102 0 R]' }, OVERSIZED_ICC], 0);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES });
      const reference = pdfReference(12, 0);
      const first = colours.luminosityGroup(reference, undefined, undefined, { name: () => '/ICC' });
      const parsedAgain = internals.objects.deref(reference);
      const byReference = colours.resolve(parsedAgain, undefined, undefined, 'left-out', reference).kind;
      const byObject = colours.luminosityGroup(parsedAgain, undefined, undefined);
      return { first, byReference, byObject, reads: [reads(12), reads(102)], warnings: colours.warnings };
    });
    const group = { mode: 'device-luminosity', colourSpace: 'unusable', backdrop: 0, backdropReading: 'absent' };
    expect(found).toStrictEqual({
      first: group,
      byReference: 'unreadable',
      byObject: group,
      reads: [2, 1],
      warnings: [{ kind: 'colour-space-unreadable', reason: 'color-space-bytes', detail: 'colour space /ICC: the colour space counts more than 262144 bytes' }],
    });
  });

  it.each([
    { key: 'object', colorant: 'omitted', objects: NAMED, number: 30, transform: 70, drawnReads: 2 },
    { key: 'reference', colorant: 'omitted', objects: NAMED, number: 30, transform: 70, drawnReads: 2 },
    { key: 'object', colorant: 'kept', objects: SPOTS, number: 20, transform: 60, drawnReads: 1 },
    { key: 'reference', colorant: 'kept', objects: SPOTS, number: 20, transform: 60, drawnReads: 1 },
  ])('preserves the $colorant colorant status when linking a refusal by $key', ({ key, objects, number, transform, drawnReads }) => {
    const found = inOperation(() => {
      const { internals, reads } = opened(objects, 0);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES, omitColorants: omitting(internals) });
      const reference = pdfReference(number, 0);
      const first = internals.objects.deref(reference);
      const byObject = colours.resolve(first, undefined, undefined, 'left-out').kind;
      colours.resolve(first, undefined, undefined, 'left-out', reference);
      const again = internals.objects.deref(reference);
      const byReference = colours.resolve(again, undefined, undefined, 'left-out', reference).kind;
      const leftOut = reads(transform);
      if (key === 'reference') {
        // Evict the parsed space so the draw can find the omission status only by its reference.
        internals.objects.deref(pdfReference(number + 1, 0));
      }
      const drawn = colours.resolve(key === 'object' ? again : reference, undefined, undefined, 'drawn').kind;
      return { kinds: [byObject, byReference, drawn], reads: [leftOut, reads(transform)] };
    });
    expect(found).toStrictEqual({ kinds: ['unreadable', 'unreadable', 'unreadable'], reads: [1, drawnReads] });
  });

  it('warns only under the name it was first met by when met again under another name through its reference after the document parses it again', () => {
    const found = inOperation(() => {
      const { internals, reads } = opened(SPOTS, 64);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES });
      const reference = pdfReference(20, 0);
      const first = internals.objects.deref(reference);
      const kinds = [colours.resolve(first, undefined, { name: () => '/CS1 (20 0 R)' }, 'left-out', reference).kind];
      // The document's cache of 64 bytes keeps no parsed object, so the space is parsed again as a new object.
      const again = internals.objects.deref(reference);
      kinds.push(colours.resolve(again, undefined, { name: () => '/CS2 (20 0 R)' }, 'left-out', reference).kind);
      return {
        kinds,
        parsedAgain: first !== again,
        transform: reads(60),
        warnings: colours.warnings.map(warning => `${warning.kind}:${warning.reason ?? ''} ${warning.detail}`),
      };
    });
    expect(found).toStrictEqual({
      kinds: ['unreadable', 'unreadable'],
      parsedAgain: true,
      transform: 1,
      warnings: ['colour-space-unreadable:color-space-bytes colour space /CS1 (20 0 R): the colour space counts more than 262144 bytes'],
    });
  });

  it.each(['resources', 'colour mode'] as const)('rebuilds a refused reference after changing %s', change => {
    const found = inOperation(() => {
      const { internals, reads } = opened(SPOTS, 0);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES });
      const reference = pdfReference(20, 0);
      const resources = new PdfDictionaryEntries();
      const resolve = (inResources: PdfDictionaryEntries | undefined) => [colours.resolve(reference, inResources).kind, reads(60)];
      const first = [resolve(resources), resolve(resources)];
      colours.mode = change === 'colour mode' ? 'device-luminosity' : 'page';
      const nextResources = change === 'resources' ? undefined : resources;
      return [...first, resolve(nextResources), resolve(nextResources)];
    });
    expect(found).toStrictEqual([
      ['unreadable', 1],
      ['unreadable', 1],
      ['unreadable', 2],
      ['unreadable', 2],
    ]);
  });

  it('is found refused by its reference while drawn when it names a colorant omitColorants names', () => {
    const found = inOperation(() => {
      const { internals, reads } = opened(NAMED, 64);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES, omitColorants: omitting(internals) });
      const reference = pdfReference(30, 0);
      return { kinds: [0, 1].map(() => colours.resolve(reference, undefined, undefined, 'drawn').kind), transform: reads(70) };
    });
    expect(found).toStrictEqual({ kinds: ['unreadable', 'unreadable'], transform: 1 });
  });

  it('is built again while drawn when refused while left out, since it names a colorant omitColorants names', () => {
    const found = inOperation(() => {
      const { internals, reads } = opened(NAMED, 64);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES, omitColorants: omitting(internals) });
      const reference = pdfReference(30, 0);
      const kinds = [colours.resolve(reference, undefined, undefined, 'left-out').kind, colours.resolve(reference, undefined, undefined, 'drawn').kind];
      return { kinds, transform: reads(70) };
    });
    expect(found).toStrictEqual({ kinds: ['unreadable', 'unreadable'], transform: 2 });
  });

  it('is built again while drawn when refused through its reference while left out and met again by its object, since it names a colorant omitColorants names', () => {
    const found = inOperation(() => {
      const { internals, reads } = opened(NAMED, 64);
      const colours = new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES, omitColorants: omitting(internals) });
      const reference = pdfReference(30, 0);
      const space = internals.objects.deref(reference);
      const first = colours.resolve(space, undefined, undefined, 'left-out', reference).kind;
      // Parsing object 31 takes the tint transform out of the document's cache of 64 bytes, so that a build after it reads object 70 again.
      internals.objects.deref(pdfReference(31, 0));
      const kinds = [first, colours.resolve(space, undefined, undefined, 'drawn').kind];
      return { kinds, transform: reads(70) };
    });
    expect(found).toStrictEqual({ kinds: ['unreadable', 'unreadable'], transform: 2 });
  });

  it('leaves a kept space that names a colorant omitColorants names to be found by its object, which converts it drawn as a resolver that kept nothing', () => {
    const found = inOperation(() => {
      const { internals } = opened(NAMED, undefined);
      const options = { keptStateScaleBytes: SCALE_BYTES, omitColorants: omitting(internals) };
      const colours = new RenderColours(internals, options);
      const reference = pdfReference(31, 0);
      const space = internals.objects.deref(reference);
      return {
        leftOut: converted(colours.resolve(space, undefined, undefined, 'left-out', reference)),
        drawn: converted(colours.resolve(space, undefined, undefined, 'drawn')),
        alone: converted(new RenderColours(internals, options).resolve(space, undefined, undefined, 'drawn')),
      };
    });
    expect(found.drawn).toBe(found.alone);
    expect(found.leftOut).not.toBe(found.alone);
  });

  it('is not built again through its reference when refused for what it keeps, its profile among it', () => {
    const found = inOperation(() => {
      const space: TestObject = { number: 5, body: '[/Separation/Spot[/ICCBased 102 0 R]<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1>>]' };
      const { internals, reads } = opened([space, P3], 64);
      // At a keptStateScaleBytes of 15,731 the space reads less than the bound and counts more once its profile is counted at twice its buffer.
      const colours = new RenderColours(internals, { keptStateScaleBytes: 15_731 });
      const reference = pdfReference(5, 0);
      return { kinds: [0, 1].map(() => colours.resolve(reference, undefined).kind), profile: reads(102) };
    });
    expect(found).toStrictEqual({ kinds: ['unreadable', 'unreadable'], profile: 1 });
  });
});
