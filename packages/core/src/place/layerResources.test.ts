import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { FilteredPage, Fixture, Limits } from './testing/layerPages.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { createDocument } from '../document/pdfDocument.ts';
import { rect } from '../document/rect.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { pt } from '../length/length.ts';
import { stopCheck, withOperation } from '../operation/operation.ts';
import { renderPage } from '../render/renderPage.ts';
import { latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { placePage } from './placePage.ts';
import { applyPlan, filterPage, FONT, FORM, form, IMAGE, LAYERS, render, renderPlaced, SHADING, variantsOf } from './testing/layerPages.ts';

// The groups of LAYERS, A off and B on, U a group OCProperties does not list, with the image, form, shading and font of LAYERS, a shading pattern, and `objects` besides.
const withResources = (resources: string, objects: Fixture['objects'] = []): Fixture => ({
  catalog: LAYERS.catalog,
  resources,
  objects: [
    { number: 10, body: '<</Type/OCG/Name(A)>>' },
    { number: 11, body: '<</Type/OCG/Name(B)>>' },
    { number: 12, body: '<</Type/OCG/Name(U)>>' },
    IMAGE,
    FORM,
    SHADING,
    FONT,
    { number: 300, body: '<</PatternType 2/Shading 22 0 R>>' },
    ...objects,
  ],
  size: 64,
});

// Each key of a dictionary with, for a dictionary value, its keys, and otherwise the kind of the value.
const shape = (entries: PdfDictionaryEntries | undefined) =>
  entries === undefined
    ? undefined
    : [...entries.entries()].map(([key, value]) => [
        latin1Text(key),
        value.kind === 'dictionary' ? [...value.entries.entries()].map(([name]) => latin1Text(name)) : value.kind,
      ]);

const prunedPage = ({ pruned, resources }: FilteredPage) => shape(pruned.dictionaries.get(resources));

// The source resources of the variant of the form numbered `number`.
const variantResources = ({ plan }: FilteredPage, number: number): PdfDictionaryEntries | undefined =>
  plan.variants.find(variant => variant.form.objectNumber === number)?.resources;

// The dictionary written at the end of `path` from the Resources of the page of `document`, every reference on the way read in it.
const writtenAt = (document: LoadedDocument, path: ReadonlyArray<string | number>): PdfDictionaryEntries | undefined => {
  const page = document.get(document.page(0).reference);
  let value = page.kind === 'dictionary' ? page.entries.get(latin1Bytes('Resources')) : undefined;
  for (const step of path) {
    const object = value?.kind === 'reference' ? document.get(value) : value;
    value =
      typeof step === 'number'
        ? object?.kind === 'array'
          ? object.items[step]
          : undefined
        : object?.kind === 'dictionary'
          ? object.entries.get(latin1Bytes(step))
          : undefined;
  }
  const object = value?.kind === 'reference' ? document.get(value) : value;
  return object?.kind === 'dictionary' ? object.entries : undefined;
};

// A Type 3 font written directly whose A procedure is the object numbered `procedure` and whose Resources entry is `resources`.
const type3Font = (procedure: number, resources: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A ${String(procedure)} 0 R>>/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources ${resources}>>`;

// A page drawing form 345, which shows text in a Type 3 font written directly in its Resources, object 346, whose Resources are object 346 again, with `properties` besides.
const cyclicFont = (properties: string): Fixture =>
  withResources('/XObject<</F 345 0 R>>', [
    form(345, '/Resources 346 0 R', 'BT /T3 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET'),
    { number: 346, body: `<</Font<</T3 ${type3Font(342, '346 0 R')}>>${properties}>>` },
    { number: 342, body: streamBody('', '1000 0 d0 0 0 600 800 re f') },
  ]);

// A page showing text in a Type 3 font written directly in Font category 360, whose procedure shows the font again and whose Resources name category 360, with `properties` besides.
const selfShowingFont = (properties: string): Fixture =>
  withResources('/Font 360 0 R', [
    { number: 360, body: `<</T3 ${type3Font(361, `<</Font 360 0 R${properties}>>`)}>>` },
    { number: 361, body: streamBody('', '1000 0 d0 BT /T3 1000 Tf (A) Tj ET') },
  ]);

// A page showing text in the first of `links` Type 3 fonts written directly, the Resources of each, object 1000 plus its index, holding the next in its Font category and a property list no procedure names, which the copy drops, and the one procedure, object 999, only selecting the next font; the last Resources hold an indexed colour space instead of a font, and with `pruned` 'deepest' only the last hold the property list, so that only their copy differs from them. `extra` adds fonts to the page's Font category, which `content` shows. Placed under a selection, that colour space array is the deepest value written, 4 + 3 * `links` levels from the root of the form.
const CHAIN_TEXT = 'BT /F0 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET';
const chainFont = (index: number): string => type3Font(999, `${String(1000 + index)} 0 R`);
const fontChain = (links: number, extra = '', content = CHAIN_TEXT, pruned: 'every' | 'deepest' = 'every'): Uint8Array => {
  const fixture = withResources(`/Font<</F0 ${chainFont(0)}${extra}>>`, [
    { number: 999, body: streamBody('', '1000 0 d0 BT /F0 1 Tf ET') },
    ...Array.from({ length: links }, (_, index) => ({
      number: 1000 + index,
      body:
        index + 1 < links
          ? `<</Font<</F0 ${chainFont(index + 1)}>>${pruned === 'every' ? '/Properties<</X<<>>>>' : ''}>>`
          : '<</ColorSpace<</CS[/Indexed/DeviceRGB 0<000000>]>>/Properties<</X<<>>>>>>',
    })),
  ]);
  return textPdfBytes({
    pages: [{ content, resources: fixture.resources, mediaBox: '0 0 64 64' }],
    objects: fixture.objects,
    catalog: fixture.catalog,
  });
};

// The same page as `fontChain`, but the Resources of the last link hold the first font again, so the chain loops back to the page's font.
const loopChain = (links: number): Uint8Array => {
  const fixture = withResources(`/Font<</F0 ${chainFont(0)}>>`, [
    { number: 999, body: streamBody('', '1000 0 d0 BT /F0 1 Tf ET') },
    ...Array.from({ length: links }, (_, index) => ({
      number: 1000 + index,
      body: `<</Font<</F0 ${chainFont(index + 1 < links ? index + 1 : 0)}>>/Properties<</X<<>>>>>>`,
    })),
  ]);
  return textPdfBytes({
    pages: [{ content: CHAIN_TEXT, resources: fixture.resources, mediaBox: '0 0 64 64' }],
    objects: fixture.objects,
    catalog: fixture.catalog,
  });
};

// Places page 0 of `bytes`, loaded with `options`, in a new document under a selection that turns every group off.
const placeChain = (bytes: Uint8Array, options: LoadOptions = {}) => {
  const source = loadDocument(bytes, options);
  return () => placePage(createDocument(), source, 0, { optionalContent: { on: [] } });
};

// What placing page 0 of `fontChain(84, '', CHAIN_TEXT, 'deepest')`, the chain of 84 fonts of which only the deepest Resources are pruned, under a selection that turns every group off charges a budget on its source.
const FONT_CHAIN_CHARGE = 1_399_975;
// Places page 0 of that chain in a new document under a selection that turns every group off, under a budget of `maxProcessedBytes` on the source.
const placeDeepChain = (maxProcessedBytes: number): void => {
  const source = loadDocument(fontChain(84, '', CHAIN_TEXT, 'deepest'));
  createBudget([source], { maxProcessedBytes }).run(() => placePage(createDocument(), source, 0, { optionalContent: { on: [] } }));
};

// The keys of the Resources of the form that places page 0 of `bytes` under a selection that turns every group off, and of the Resources of each font written in them along the chain of entries that starts at `first` and goes on through F0 entries, read from the saved target under `maxNesting`.
const placedChain = (bytes: Uint8Array, maxNesting: number, first = 'F0'): Array<Array<string>> => {
  const target = createDocument();
  const form = placePage(target, loadDocument(bytes, { maxNesting }), 0, { optionalContent: { on: [] } });
  target.addPage({ mediaBox: rect(pt(0), pt(0), pt(64), pt(64)) }).draw(content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
  });
  const saved = loadDocument(target.save().chunks, { maxNesting });
  const get = (value: PdfDirectObject | undefined) => (value?.kind === 'reference' ? saved.get(value) : value);
  const entriesOf = (value: PdfDirectObject | undefined) => {
    const object = get(value);
    return object?.kind === 'dictionary' ? object.entries : object?.kind === 'stream' ? object.dictionary : undefined;
  };
  const [[, placed] = []] = entriesOf(saved.page(0).resources().get(latin1Bytes('XObject')))?.entries() ?? [];
  const chain: Array<Array<string>> = [];
  for (let resources = entriesOf(entriesOf(placed)?.get(latin1Bytes('Resources'))), name = first; resources !== undefined; name = 'F0') {
    chain.push([...resources.entries()].map(([key]) => latin1Text(key)));
    const font = entriesOf(entriesOf(resources.get(latin1Bytes('Font')))?.get(latin1Bytes(name)));
    resources = entriesOf(font?.get(latin1Bytes('Resources')));
  }
  return chain;
};

const softMask = (group: number): string => `<</SMask<</S/Luminosity/G ${String(group)} 0 R>>>>`;

// How many times a stop check that always stops is asked while the page's one operation and a soft-mask group's `count` are read, and what the pruned page is or what is thrown.
const stoppedUnfiltered = (count: number): { readonly asks: number; readonly result: unknown } => {
  const fixture = withResources(`/ExtGState<</SM${softMask(323)}>>`, [form(323, '/Resources<<>>', 'n '.repeat(count))]);
  let armed = false;
  let asks = 0;
  const shouldStop = (): boolean => {
    if (armed) {
      asks++;
    }
    return armed;
  };
  let result: unknown;
  try {
    result = prunedPage(
      filterPage('/SM gs', 'keep', {}, fixture, {}, run =>
        withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER, stops: [stopCheck(shouldStop)] }, () => {
          // The ask an operation makes when it starts is not the filter's.
          armed = true;
          return run();
        }),
      ),
    );
  } catch (error: unknown) {
    result = error;
  }
  return { asks, result };
};

describe('layerResources', () => {
  it('keeps of each category only the names the kept operations use, the default colour spaces, and every other key as it is', () => {
    const fixture = withResources(
      '/ProcSet[/PDF/ImageB]/Custom<</K 1>>/Properties<</A 10 0 R/B 11 0 R/U 12 0 R/Art<</MCID 0>>/Note<</MCID 1>>>>' +
        '/XObject<</Im 20 0 R/Spare 20 0 R/Fm 21 0 R>>/Font<</F 23 0 R/FH 23 0 R/FU 23 0 R>>/ExtGState<</GH<</CA 1>>/GR<</CA 1>>/GU<</CA 1>>>>' +
        '/ColorSpace<</CS0/DeviceGray/CS1/DeviceRGB/CSU/DeviceCMYK/DefaultGray[/CalGray<</WhitePoint[0.9505 1 1.089]>>]>>' +
        '/Pattern<</P0 300 0 R/PU 300 0 R>>/Shading<</Sh 22 0 R/ShH 22 0 R>>',
    );
    const content = [
      // A graphics state and a colour space set in hidden content stay; the hidden shading goes.
      '/OC /A BDC /GH gs /CS1 cs 0 0 5 5 re f /ShH sh EMC',
      // A dead group takes its graphics state and font with it.
      'q /OC /A BDC /GR gs /FH 8 Tf 1 1 3 3 re f EMC Q',
      // Pattern is a family, not a ColorSpace resource.
      '/OC /B BDC /F 8 Tf q 0 0 64 8 re W n /Sh sh Q /Pattern cs /P0 scn 0 10 4 4 re f EMC',
      // Marked content that is not optional content keeps its property lists; a hidden image and a renamed form keep no entry.
      '/Art /Art BDC q 8 0 0 8 20 20 cm /Im Do Q EMC /Tag /Note DP /OC /A BDC /Spare Do EMC /Fm Do',
    ].join('\n');
    const filtered = filterPage(content, 'keep', {}, fixture);
    expect([prunedPage(filtered), filtered.pruned.holders]).toStrictEqual([
      [
        ['ProcSet', 'array'],
        ['Custom', ['K']],
        ['Properties', ['Art', 'Note']],
        ['XObject', ['Im']],
        ['Font', ['F']],
        ['ExtGState', ['GH']],
        ['ColorSpace', ['CS1', 'DefaultGray']],
        ['Pattern', ['P0']],
        ['Shading', ['Sh']],
      ],
      [],
    ]);
    expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
  });

  it("keeps the ColorSpace resource a visible inline image names under the last of its keys, in either spelling, and not a hidden one's or a family's", () => {
    const fixture = withResources('/Properties<</A 10 0 R>>/ColorSpace<</CS0/DeviceGray/CS2/DeviceGray/CSU/DeviceCMYK/G/DeviceCMYK>>');
    const content = [
      'q 4 0 0 4 40 40 cm BI /CS /CS0 /W 1 /H 1 /BPC 8 /F /AHx ID 80> EI Q',
      'q 4 0 0 4 50 40 cm BI /ColorSpace /CS2 /W 1 /H 1 /BPC 8 /F /AHx ID 40> EI Q',
      'q 4 0 0 4 30 40 cm BI /CS /G /W 1 /H 1 /BPC 8 /F /AHx ID c0> EI Q',
      'q 4 0 0 4 20 40 cm BI /ColorSpace /CSU /CS /CS0 /W 1 /H 1 /BPC 8 /F /AHx ID a0> EI Q',
      '/OC /A BDC q BI /CS /CSU /W 1 /H 1 /BPC 8 /F /AHx ID 00000000> EI Q EMC',
    ].join('\n');
    const filtered = filterPage(content, 'keep', {}, fixture);
    expect(prunedPage(filtered)).toStrictEqual([['ColorSpace', ['CS0', 'CS2']]]);
    expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
  });

  // Twelve bytes of four RGB samples, which one component a sample ends at the first EI, leaving a hexadecimal string that cannot be read.
  it('reads inline images by the components of the space each stream’s resources name, filtered or copied unfiltered', () => {
    const image = 'q 8 0 0 8 4 4 cm BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI Q';
    const hidden = '/OC /A BDC 0 0 64 64 re f EMC';
    const own = '/Resources<</ColorSpace<</Z/DeviceRGB>>/Properties<</A 10 0 R>>>>';
    const fixture = withResources('/ColorSpace<</Z/DeviceRGB>>/Properties<</A 10 0 R>>/XObject<</Own 310 0 R/Page 311 0 R>>/Pattern<</P 312 0 R>>', [
      form(310, own, `${image} ${hidden}`),
      form(311, '', `1 0 0 1 16 0 cm ${image} ${hidden}`),
      {
        number: 312,
        body: streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 16 16]/XStep 16/YStep 16/Resources<</ColorSpace<</Z/DeviceRGB>>>>`, image),
      },
    ]);
    const content = `/Own Do /Page Do ${hidden} /Pattern cs /P scn 32 32 32 32 re f 1 0 0 1 48 0 cm ${image}`;
    const filtered = filterPage(content, 'keep', {}, fixture);
    expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
      content.replace(`${hidden} `, '').replace('/Own', '/PWLAYER0').replace('/Page', '/PWLAYER1'),
      [
        [310, 'unlayered', undefined, undefined, `${image} `],
        [311, 'unlayered', undefined, undefined, `1 0 0 1 16 0 cm ${image} `],
      ],
    ]);
    expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
  });

  it("keeps in the page's resources the names a form without Resources uses", () => {
    const fixture = withResources(
      '/Properties<</A 10 0 R/B 11 0 R>>/XObject<</NoRes 301 0 R/Spare 20 0 R/Im 20 0 R>>/ExtGState<</GX<</CA 1>>/GP<</CA 1>>/GU<</CA 1>>>>',
      [form(301, '', '/GX gs /OC /B BDC 0 0 1 rg 0 0 8 8 re f EMC /OC /A BDC /Spare Do EMC q 8 0 0 8 10 10 cm /Im Do Q')],
    );
    const filtered = filterPage('/GP gs /NoRes Do', 'keep', {}, fixture);
    expect([prunedPage(filtered), variantResources(filtered, 301) === filtered.resources]).toStrictEqual([
      [
        ['XObject', ['Im']],
        ['ExtGState', ['GX', 'GP']],
      ],
      true,
    ]);
    expect(renderPlaced(filtered)).toStrictEqual(render('/GP gs /NoRes Do', 'default', fixture));
  });

  it("keeps no name in the page's resources for a form without Resources whose variant keeps nothing, since it is not drawn", () => {
    const fixture = withResources('/Properties<</A 10 0 R>>/XObject<</D 305 0 R>>/ExtGState<</GD<</CA 1>>>>', [
      form(305, '', '/GD gs /OC /A BDC 0 0 1 1 re f EMC'),
    ]);
    const filtered = filterPage('/D Do', 'keep', {}, fixture);
    expect([latin1Text(filtered.content.bytes), variantsOf(filtered), prunedPage(filtered)]).toStrictEqual([
      '',
      [[305, 'unlayered', undefined, undefined, undefined]],
      [],
    ]);
  });

  it('keeps whole every category of the Resources of a form whose kept operations name a resource absent from them, and prunes those of a form naming only families or hiding the absent name', () => {
    const fixture = withResources('/XObject<</Loose 302 0 R/Tight 303 0 R>>/ExtGState<</GU<</CA 1>>>>', [
      form(302, '/Resources<</ExtGState<</G1<</CA 1>>/G2<</CA 1>>>>>>', '/G1 gs /Missing gs 0 0 4 4 re f'),
      form(
        303,
        '/Resources<</ExtGState<</G1<</CA 1>>/G2<</CA 1>>>>/Properties<</A 10 0 R>>/XObject<</Im 20 0 R>>>>',
        '/G1 gs /Pattern cs /DeviceRGB CS q 4 0 0 4 0 0 cm BI /CS /G /W 1 /H 1 /BPC 8 /F /AHx ID 80> EI Q /OC /A BDC /Gone Do EMC 0 0 1 rg 8 8 4 4 re f',
      ),
    ]);
    // The page names a graphics state absent from its resources, which leaves them pruned.
    const content = '/Nope gs /Loose Do /Tight Do';
    const filtered = filterPage(content, 'keep', {}, fixture);
    const [loose, tight] = [variantResources(filtered, 302), variantResources(filtered, 303)];
    if (loose === undefined || tight === undefined) {
      throw new Error('a form has no variant');
    }
    expect([filtered.pruned.dictionaries.get(loose) === loose, shape(filtered.pruned.dictionaries.get(tight)), prunedPage(filtered)]).toStrictEqual([
      true,
      [['ExtGState', ['G1']]],
      [],
    ]);
    expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
  });

  it('drops from the Resources of a form whose kept operations name a resource absent from them the property lists no kept operation names, and keeps every other category whole', () => {
    const fixture = withResources('/XObject<</Loose 304 0 R>>', [
      form(
        304,
        '/Resources<</Properties<</A 10 0 R/Tag<</MCID 1>>>>/ExtGState<</G1<</CA 1>>/G2<</CA 1>>>>>>',
        '/OC /A BDC 0 0 1 1 re f EMC /Span /Tag BDC /Missing gs 0 0 1 rg 0 0 4 4 re f EMC',
      ),
    ]);
    const content = '/Loose Do';
    const filtered = filterPage(content, 'keep', {}, fixture);
    const loose = variantResources(filtered, 304);
    expect([variantsOf(filtered), shape(loose === undefined ? undefined : filtered.pruned.dictionaries.get(loose))]).toStrictEqual([
      [[304, 'unlayered', undefined, undefined, '/Span /Tag BDC /Missing gs 0 0 1 rg 0 0 4 4 re f EMC']],
      [
        ['Properties', ['Tag']],
        ['ExtGState', ['G1', 'G2']],
      ],
    ]);
    expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
  });

  describe('streams copied unfiltered', () => {
    const TYPE3_LAYERED =
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 313 0 R>>/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources<</Properties<</A 10 0 R>>>>>>';
    const LAYERED_MASK = form(310, '/Group<</S/Transparency/CS/DeviceGray>>/Resources<</Properties<</A 10 0 R>>>>', '/OC /A BDC 1 g 0 0 1 1 re f EMC');
    const USES: ReadonlyArray<readonly [string, string, string, Fixture['objects']]> = [
      ['a soft-mask group', `/ExtGState<</SM${softMask(310)}>>`, '/SM gs 0 0 1 1 re f', [LAYERED_MASK]],
      [
        'a tiling pattern',
        '/Pattern<</T 311 0 R>>',
        '/Pattern cs /T scn 0 0 8 8 re f',
        [
          {
            number: 311,
            body: streamBody(
              '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 4 4]/XStep 4/YStep 4/Resources<</Properties<</B 11 0 R>>>>',
              '/OC /B BDC 0 0 2 2 re f EMC',
            ),
          },
        ],
      ],
      [
        'a Type 3 glyph procedure of a font Tf selects',
        '/Font<</T3 312 0 R>>',
        'BT /T3 8 Tf (A) Tj ET',
        [
          { number: 312, body: TYPE3_LAYERED },
          { number: 313, body: streamBody('', '1000 0 d0 /OC /A BDC 0 0 600 800 re f EMC') },
        ],
      ],
      [
        "a Type 3 glyph procedure of a graphics state's font",
        '/ExtGState<</S3<</Font[312 0 R 8]>>>>',
        '/S3 gs BT (A) Tj ET',
        [
          { number: 312, body: TYPE3_LAYERED },
          { number: 313, body: streamBody('', '1000 0 d0 /OC /A BDC 0 0 600 800 re f EMC') },
        ],
      ],
      [
        'the soft mask of a shading pattern',
        `/Pattern<</SP<</PatternType 2/Shading 22 0 R/ExtGState${softMask(310)}>>>>`,
        '/Pattern cs /SP scn 0 0 4 4 re f',
        [LAYERED_MASK],
      ],
      [
        "a soft-mask group without Resources, naming the page's",
        `/Properties<</B 11 0 R>>/ExtGState<</SM${softMask(317)}>>`,
        '/SM gs 0 0 1 1 re f',
        [form(317, '', '/OC /B BDC 1 g 0 0 1 1 re f EMC')],
      ],
      [
        'a form a soft-mask group draws',
        `/ExtGState<</SM${softMask(318)}>>`,
        '/SM gs 0 0 1 1 re f',
        [form(318, '/Resources<</XObject<</Y 310 0 R>>>>', '/Y Do'), LAYERED_MASK],
      ],
    ];

    it.each(USES)('refuses %s that names an optional content property list in BDC', (_, resources, content, objects) => {
      const fixture = withResources(resources, objects);
      expect(() => filterPage(content, 'keep', {}, fixture)).toThrow(UnsupportedFeatureError);
      expect(() => filterPage(content, 'keep', {}, fixture)).toThrow(expect.objectContaining({ reason: 'optional-content' }));
    });

    it('refuses a soft-mask group that draws a form or an image with an OC entry, whatever its state', () => {
      for (const entry of ['10 0 R', '11 0 R']) {
        for (const drawn of [
          form(316, `/OC ${entry}`, '1 g 0 0 1 1 re f'),
          {
            number: 316,
            body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/OC ${entry}/Filter/ASCIIHexDecode`, 'ff>'),
          },
        ]) {
          const fixture = withResources(`/ExtGState<</SM${softMask(315)}>>`, [form(315, '/Resources<</XObject<</X 316 0 R>>>>', '/X Do'), drawn]);
          expect(() => filterPage('/SM gs 0 0 1 1 re f', 'keep', {}, fixture)).toThrow(UnsupportedFeatureError);
          expect(() => filterPage('/SM gs 0 0 1 1 re f', 'keep', {}, fixture)).toThrow(expect.objectContaining({ reason: 'optional-content' }));
        }
      }
    });

    it('accepts a soft-mask group that only removed content uses, or whose optional content marking is written in place', () => {
      const fixture = withResources(`/Properties<</A 10 0 R>>/ExtGState<</SM${softMask(310)}/SI${softMask(319)}>>`, [
        LAYERED_MASK,
        form(319, '/Resources<<>>', '/OC <</Type/OCMD/OCGs[10 0 R]>> BDC 1 g 0 0 64 64 re f EMC'),
      ]);
      const content = 'q /OC /A BDC /SM gs 0 0 1 1 re f EMC Q /SI gs 0 0 1 rg 0 0 8 8 re f';
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect([prunedPage(filtered), filtered.pruned.holders]).toStrictEqual([[['ExtGState', ['SI']]], []]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it('drops from the Resources of a soft-mask group the property lists its content does not name, and keeps every other entry', () => {
      const fixture = withResources(`/ExtGState<</SM${softMask(320)}>>`, [
        form(
          320,
          '/Group<</S/Transparency/CS/DeviceGray>>/Resources<</Properties<</A 10 0 R/Tag<</MCID 1>>>>/ExtGState<</Unused<</CA 1>>>>>>',
          '/Span /Tag BDC 1 g 0 0 32 64 re f EMC',
        ),
      ]);
      const content = '/SM gs 0 0 1 rg 0 0 64 64 re f';
      const filtered = filterPage(content, 'keep', {}, fixture);
      const [holder] = filtered.pruned.holders;
      expect([
        filtered.pruned.holders.map(({ reference }) => reference),
        shape(holder === undefined ? undefined : filtered.pruned.dictionaries.get(holder.resources)),
      ]).toStrictEqual([
        [{ kind: 'reference', objectNumber: 320, generation: 0 }],
        [
          ['Properties', ['Tag']],
          ['ExtGState', ['Unused']],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it("keeps in the page's resources the names a soft-mask group without Resources uses, and reads one that draws itself once", () => {
      const fixture = withResources(`/XObject<</Loop 321 0 R/Spare 20 0 R>>/ExtGState<</SM${softMask(321)}/GZ<</CA 1>>/GU<</CA 1>>>>`, [
        form(321, '/Group<</S/Transparency/CS/DeviceGray>>', '/GZ gs 1 g 0 0 32 64 re f /Loop Do'),
      ]);
      const content = '/SM gs 0 0 1 rg 0 0 64 64 re f';
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect([prunedPage(filtered), filtered.pruned.holders]).toStrictEqual([
        [
          ['XObject', ['Loop']],
          ['ExtGState', ['SM', 'GZ']],
        ],
        [],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it('keeps whole every category but Properties of Resources a soft-mask group shares with a filtered form, and the property lists either names, however often the source reads them', () => {
      const fixture = withResources(`/XObject<</F 330 0 R>>/ExtGState<</SM${softMask(331)}>>`, [
        form(330, '/Resources 332 0 R', '/OC /A BDC 0 0 4 4 re f EMC /Span /Tag BDC 0 0 1 rg 8 8 4 4 re f EMC'),
        form(331, '/Group<</S/Transparency/CS/DeviceGray>>/Resources 332 0 R', '/Span /Note BDC 1 g 0 0 64 64 re f EMC'),
        { number: 332, body: '<</Properties<</A 10 0 R/Tag<</MCID 1>>/Note<</MCID 2>>>>/ExtGState<</Unused<</CA 1>>>>>>' },
      ]);
      const content = '/SM gs /F Do';
      for (const parsedObjectCacheBytes of [0, 8 * 1024 * 1024]) {
        const filtered = filterPage(content, 'keep', {}, fixture, { parsedObjectCacheBytes });
        const shared = variantResources(filtered, 330);
        expect([
          shape(shared === undefined ? undefined : filtered.pruned.dictionaries.get(shared)),
          filtered.pruned.holders.map(({ reference, resources }) => [reference.objectNumber, resources === shared]),
        ]).toStrictEqual([
          [
            ['Properties', ['Tag', 'Note']],
            ['ExtGState', ['Unused']],
          ],
          [[331, true]],
        ]);
        expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
      }
    });

    it('drops the property lists no stream names from the Resources two soft-mask groups share when either names a resource absent from them, and keeps every other category whole, whichever is read first', () => {
      const fixture = withResources(`/ExtGState<</S1${softMask(333)}/S2${softMask(334)}>>`, [
        form(333, '/Group<</S/Transparency/CS/DeviceGray>>/Resources 335 0 R', '/Missing gs 1 g 0 0 64 64 re f'),
        form(334, '/Group<</S/Transparency/CS/DeviceGray>>/Resources 335 0 R', '/Span /Tag BDC 1 g 0 0 32 64 re f EMC'),
        { number: 335, body: '<</Properties<</A 10 0 R/Tag<</MCID 1>>>>/ExtGState<</Unused<</CA 1>>>>>>' },
      ]);
      for (const content of ['/S1 gs /S2 gs 0 0 1 rg 0 0 8 8 re f', '/S2 gs /S1 gs 0 0 1 rg 0 0 8 8 re f']) {
        const filtered = filterPage(content, 'keep', {}, fixture);
        const kept = [...filtered.pruned.dictionaries].filter(([resources]) => resources !== filtered.resources);
        expect([
          kept.map(([resources, copy]) => [shape(resources), shape(copy)]),
          filtered.pruned.holders
            .toSorted((left, right) => left.reference.objectNumber - right.reference.objectNumber)
            .map(({ reference, resources }) => [reference.objectNumber, resources === kept[0]?.[0]]),
        ]).toStrictEqual([
          [
            [
              [
                ['Properties', ['A', 'Tag']],
                ['ExtGState', ['Unused']],
              ],
              [
                ['Properties', ['Tag']],
                ['ExtGState', ['Unused']],
              ],
            ],
          ],
          [
            [333, true],
            [334, true],
          ],
        ]);
        expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
      }
    });

    it("asks the operation's stop check after 256 operations, the page's and those of a stream copied unfiltered together, and not after 255", () => {
      const [under, at] = [stoppedUnfiltered(254), stoppedUnfiltered(255)];
      expect(under).toStrictEqual({ asks: 0, result: [['ExtGState', ['SM']]] });
      expect(at.asks).toBe(1);
      expect(at.result).toBeInstanceOf(ResourceLimitError);
      expect(at.result).toStrictEqual(expect.objectContaining({ reason: 'stopped' }));
    });

    const DIRECT = type3Font(342, '<</Properties<</A 10 0 R/Tag<</MCID 1>>>>/ExtGState<</Unused<</CA 1>>>>>>');
    const TAGGED_GLYPH = { number: 342, body: streamBody('', '1000 0 d0 /Span /Tag BDC 0 0 600 800 re f EMC') };
    const DIRECT_USES: ReadonlyArray<readonly [string, string, string, Fixture['objects'], ReadonlyArray<string | number>]> = [
      ['a direct Font category, selected by Tf', `/Font<</T3 ${DIRECT}>>`, 'BT /T3 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET', [], ['Font', 'T3']],
      [
        'a Font category of its own, selected by Tf',
        '/Font 343 0 R',
        'BT /T3 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET',
        [{ number: 343, body: `<</T3 ${DIRECT}>>` }],
        ['Font', 'T3'],
      ],
      [
        "a direct graphics state's Font array",
        `/ExtGState<</S3<</Font[${DIRECT} 8]>>>>`,
        '/S3 gs BT 0 0 1 rg 10 10 Td (A) Tj ET',
        [],
        ['ExtGState', 'S3', 'Font', 0],
      ],
      [
        'the Font array of a graphics state of its own',
        '/ExtGState<</S3 344 0 R>>',
        '/S3 gs BT 0 0 1 rg 10 10 Td (A) Tj ET',
        [{ number: 344, body: `<</Font[${DIRECT} 8]>>` }],
        ['ExtGState', 'S3', 'Font', 0],
      ],
      [
        "a shading pattern's graphics state",
        `/Pattern<</SP<</PatternType 2/Shading 22 0 R/ExtGState<</Font[${DIRECT} 8]>>>>>>`,
        '/Pattern cs /SP scn 0 0 4 4 re f',
        [],
        ['Pattern', 'SP', 'ExtGState', 'Font', 0],
      ],
    ];

    it.each(DIRECT_USES)(
      'writes a Type 3 font written directly in %s with its Resources dropping the property lists its procedures do not name',
      (_, resources, content, objects, path) => {
        const fixture = withResources(resources, [TAGGED_GLYPH, ...objects]);
        const filtered = filterPage(content, 'keep', {}, fixture);
        const applied = applyPlan(filtered);
        expect([shape(writtenAt(applied, [...path, 'Resources'])), filtered.pruned.holders]).toStrictEqual([
          [
            ['Properties', ['Tag']],
            ['ExtGState', ['Unused']],
          ],
          [],
        ]);
        expect(renderPage(applied, 0, { optionalContent: 'ignore', size: { kind: 'fit', width: 64, height: 64 } }).rgba).toStrictEqual(
          render(content, 'default', fixture),
        );
      },
    );

    it('writes a Type 3 font written directly in the Resources of one written directly with the Resources of both copied', () => {
      const outer = type3Font(350, `<</Font<</Inner ${DIRECT}>>>>`);
      const fixture = withResources(`/Font<</Outer ${outer}>>`, [TAGGED_GLYPH, { number: 350, body: streamBody('', '1000 0 d0 BT /Inner 1000 Tf (A) Tj ET') }]);
      const content = 'BT /Outer 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET';
      const filtered = filterPage(content, 'keep', {}, fixture);
      const applied = applyPlan(filtered);
      expect([shape(writtenAt(applied, ['Font', 'Outer', 'Resources', 'Font', 'Inner', 'Resources'])), filtered.pruned.holders]).toStrictEqual([
        [
          ['Properties', ['Tag']],
          ['ExtGState', ['Unused']],
        ],
        [],
      ]);
      expect(renderPage(applied, 0, { optionalContent: 'ignore', size: { kind: 'fit', width: 64, height: 64 } }).rgba).toStrictEqual(
        render(content, 'default', fixture),
      );
    });

    it('places a chain of Type 3 fonts written directly whose copy nests exactly maxNesting deep, and its output loads under that maxNesting', () => {
      expect(placedChain(fontChain(9), 31)).toStrictEqual([...Array.from({ length: 9 }, () => ['Font']), ['ColorSpace']]);
    });

    it('throws ResourceLimitError max-nesting for a chain of Type 3 fonts written directly whose copy would nest one level past maxNesting', () => {
      expect(placeChain(fontChain(9), { maxNesting: 30 })).toThrow(ResourceLimitError);
      expect(placeChain(fontChain(9), { maxNesting: 30 })).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    });

    // S holds the Resources of the last link at the page, where their copy is written 5 levels deep and its colour space array 7; the chain writes them again 29 deep, and the array 31.
    it.each(['BT /S 8 Tf (A) Tj /F0 8 Tf (A) Tj ET', 'BT /F0 8 Tf (A) Tj /S 8 Tf (A) Tj ET'])(
      'checks the copy of Resources reached again deeper than where it was first copied, showing %s',
      content => {
        const bytes = fontChain(9, `/S ${type3Font(999, '1008 0 R')}`, content);
        expect(placedChain(bytes, 31)).toStrictEqual([...Array.from({ length: 9 }, () => ['Font']), ['ColorSpace']]);
        expect(placeChain(bytes, { maxNesting: 30 })).toThrow(ResourceLimitError);
        expect(placeChain(bytes, { maxNesting: 30 })).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
      },
    );

    // The copy reaches maxNesting before it reaches the loop, which would refuse with optional-content.
    it('throws ResourceLimitError max-nesting before copying further a chain of Type 3 fonts written directly that loops back past maxNesting', () => {
      expect(placeChain(loopChain(9), { maxNesting: 30 })).toThrow(ResourceLimitError);
      expect(placeChain(loopChain(9), { maxNesting: 30 })).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    });

    // Discovered from the page down, the chain lists its outermost holder first, so the copy of each holder is known to differ only once the one below it is.
    it('writes the pruned Resources into every font of a chain of Type 3 fonts written directly of which only the deepest Resources are pruned', () => {
      expect(placedChain(fontChain(6, '', CHAIN_TEXT, 'deepest'), 100)).toStrictEqual([...Array.from({ length: 6 }, () => ['Font']), ['ColorSpace']]);
    });

    // The page holds F0, which leads down the chain to the pruned Resources, and S, whose Resources are those pruned Resources.
    it.each(['BT /S 8 Tf (A) Tj /F0 8 Tf (A) Tj ET', 'BT /F0 8 Tf (A) Tj /S 8 Tf (A) Tj ET'])(
      'writes the pruned Resources into a holder reached through two fonts written directly in it, showing %s',
      content => {
        const bytes = fontChain(6, `/S ${type3Font(999, '1005 0 R')}`, content, 'deepest');
        expect([placedChain(bytes, 100), placedChain(bytes, 100, 'S')]).toStrictEqual([
          [...Array.from({ length: 6 }, () => ['Font']), ['ColorSpace']],
          [['Font'], ['ColorSpace']],
        ]);
      },
    );

    // The pattern, drawn first, holds T, whose Resources are the pruned ones, as does object 1000 through F0; object 1000 differs only because it holds them, so a map keeping one holder for them would leave its copy unpruned.
    it('writes the pruned Resources into each holder of them when one holder is a font Resources and another a pattern Resources', () => {
      const fixture = withResources(`/Font<</F0 ${chainFont(0)}>>/Pattern<</P 2020 0 R>>`, [
        { number: 999, body: streamBody('', '1000 0 d0 BT /F0 1 Tf ET') },
        { number: 1000, body: `<</Font<</F0 ${chainFont(5)}>>>>` },
        { number: 1005, body: '<</ColorSpace<</CS[/Indexed/DeviceRGB 0<000000>]>>/Properties<</X<<>>>>>>' },
        {
          number: 2020,
          body: streamBody(
            `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 4 4]/XStep 4/YStep 4/Resources<</Font<</T ${chainFont(5)}>>>>`,
            'BT /T 1 Tf (A) Tj ET',
          ),
        },
      ]);
      const bytes = textPdfBytes({
        pages: [{ content: `/Pattern cs /P scn 0 0 8 8 re f ${CHAIN_TEXT}`, resources: fixture.resources, mediaBox: '0 0 64 64' }],
        objects: fixture.objects,
        catalog: fixture.catalog,
      });
      expect(placedChain(bytes, 100)).toStrictEqual([['Font', 'Pattern'], ['Font'], ['ColorSpace']]);
    });

    // A walk that read every font written directly again until nothing more changed would read the 84 entries of the chain once for each of its 84 links.
    it('charges each font written directly once and each holder once while it finds the copies that differ, under a budget of exactly the placement', () => {
      expect(() => {
        placeDeepChain(FONT_CHAIN_CHARGE);
      }).not.toThrow();
      expect(() => {
        placeDeepChain(FONT_CHAIN_CHARGE - 1);
      }).toThrow(ResourceLimitError);
      expect(() => {
        placeDeepChain(FONT_CHAIN_CHARGE - 1);
      }).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });

    it('throws ResourceLimitError max-nesting, not RangeError, for a chain of 10,000 Type 3 fonts written directly at default options', () => {
      const place = placeChain(fontChain(10_000));
      expect(place).toThrow(ResourceLimitError);
      expect(place).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    });

    it('refuses a glyph procedure that names an optional content property list of one of two fonts sharing it, whichever font is read first', () => {
      const fixture = withResources('/Font<</Plain 347 0 R/Layered 348 0 R>>', [
        { number: 347, body: type3Font(349, '<<>>') },
        { number: 348, body: type3Font(349, '<</Properties<</A 10 0 R>>>>') },
        { number: 349, body: streamBody('', '1000 0 d0 /OC /A BDC 0 0 600 800 re f EMC') },
      ]);
      for (const content of ['BT /Plain 8 Tf (A) Tj /Layered 8 Tf (A) Tj ET', 'BT /Layered 8 Tf (A) Tj /Plain 8 Tf (A) Tj ET']) {
        expect(() => filterPage(content, 'keep', {}, fixture)).toThrow(UnsupportedFeatureError);
        expect(() => filterPage(content, 'keep', {}, fixture)).toThrow(expect.objectContaining({ reason: 'optional-content' }));
      }
    });

    it('writes the pruned Resources into each of two fonts held by reference that share a glyph procedure and their Resources, whichever font is read first', () => {
      const fixture = withResources('/Font<</P1 347 0 R/P2 348 0 R>>', [
        { number: 347, body: type3Font(349, '362 0 R') },
        { number: 348, body: type3Font(349, '362 0 R') },
        { number: 362, body: '<</Properties<</A 10 0 R/Tag<</MCID 1>>>>>>' },
        { number: 349, body: streamBody('', '1000 0 d0 /Span /Tag BDC 0 0 600 800 re f EMC') },
      ]);
      for (const content of ['BT /P1 8 Tf 0 0 1 rg 10 10 Td (A) Tj /P2 8 Tf (A) Tj ET', 'BT /P2 8 Tf 0 0 1 rg 10 10 Td (A) Tj /P1 8 Tf (A) Tj ET']) {
        const filtered = filterPage(content, 'keep', {}, fixture);
        const applied = applyPlan(filtered);
        expect([
          filtered.pruned.holders.map(({ reference }) => reference.objectNumber).toSorted((left, right) => left - right),
          shape(writtenAt(applied, ['Font', 'P1', 'Resources'])),
          shape(writtenAt(applied, ['Font', 'P2', 'Resources'])),
        ]).toStrictEqual([[347, 348], [['Properties', ['Tag']]], [['Properties', ['Tag']]]]);
        expect(renderPage(applied, 0, { optionalContent: 'ignore', size: { kind: 'fit', width: 64, height: 64 } }).rgba).toStrictEqual(
          render(content, 'default', fixture),
        );
      }
    });

    it('reads a glyph procedure of a font written directly in a Font category of its own that its Resources name once, however often the source reads the category, and refuses the font when its Resources change', () => {
      const content = 'BT /T3 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET';
      // The page's 7 operations and the procedure's 6, read once.
      for (const parsedObjectCacheBytes of [0, 8 * 1024 * 1024]) {
        const filtered = filterPage(content, 'keep', { maxOperations: 7 + 6 }, selfShowingFont(''), { parsedObjectCacheBytes });
        expect([prunedPage(filtered), filtered.pruned.holders]).toStrictEqual([[['Font', 'reference']], []]);
        const changed = (): FilteredPage =>
          filterPage(content, 'keep', { maxOperations: 7 + 6 }, selfShowingFont('/Properties<</A 10 0 R>>'), { parsedObjectCacheBytes });
        expect(changed).toThrow(UnsupportedFeatureError);
        expect(changed).toThrow(expect.objectContaining({ reason: 'optional-content' }));
      }
    });

    it('refuses a Type 3 font written directly whose Resources are the dictionary it is written in when they change, and accepts it when they do not', () => {
      expect(() => filterPage('/F Do', 'keep', {}, cyclicFont('/Properties<</A 10 0 R>>'))).toThrow(UnsupportedFeatureError);
      expect(() => filterPage('/F Do', 'keep', {}, cyclicFont('/Properties<</A 10 0 R>>'))).toThrow(expect.objectContaining({ reason: 'optional-content' }));
      const filtered = filterPage('/F Do', 'keep', {}, cyclicFont(''));
      const own = variantResources(filtered, 345);
      expect([own === undefined ? undefined : filtered.pruned.dictionaries.get(own) === own, filtered.pruned.holders]).toStrictEqual([true, []]);
      expect(renderPlaced(filtered)).toStrictEqual(render('/F Do', 'default', cyclicFont('')));
    });

    it('counts the operations and content bytes of a stream copied unfiltered against the budget', () => {
      const fixture = withResources(`/ExtGState<</SM${softMask(322)}>>`, [form(322, '/Resources<<>>', '0 0 1 1 re f')]);
      // The page's 3 operations and 19 bytes, and the group's 2 and 12.
      const [operations, bytes] = [3 + 2, 19 + 12];
      const pruned = (limits: Limits) => prunedPage(filterPage('/SM gs 0 0 1 1 re f', 'keep', limits, fixture));
      expect(pruned({ maxOperations: operations, maxContentBytes: bytes })).toStrictEqual([['ExtGState', ['SM']]]);
      expect(() => pruned({ maxOperations: operations - 1 })).toThrow(ResourceLimitError);
      expect(() => pruned({ maxOperations: operations - 1 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => pruned({ maxContentBytes: bytes - 1 })).toThrow(ResourceLimitError);
      expect(() => pruned({ maxContentBytes: bytes - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });
  });
});
