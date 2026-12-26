import type { ContentBuilder } from './contentBuilder.ts';
import type { PdfForm } from './formRecord.ts';
import type { PdfGroup } from './group.ts';
import type { LoadedDocument } from './loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { listOptionalContent } from '../inspect/optionalContent/listOptionalContent.ts';
import { pt } from '../length/length.ts';
import { dictionaryOf } from '../object/objectValues.ts';
import { pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { placePage } from '../place/placePage.ts';
import { renderPage } from '../render/renderPage.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { rgb } from './color.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { objectText } from './testing/inspectSaved.ts';

const mediaBox = rect(pt(0), pt(0), pt(30), pt(20));

// A page, and after its objects those `objects` gives with the catalog's `optionalContent` entry; the groups 10 to 12 are A, B and C.
const layered = (optionalContent: string, objects: ReadonlyArray<{ readonly number: number; readonly body: string }> = []): LoadedDocument => {
  const { bytes } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${optionalContent}>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 30 20]/Resources<<>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', 'q Q') },
        ...(optionalContent === '' ? [] : ['A', 'B', 'C'].map((name, index) => ({ number: 10 + index, body: `<</Type/OCG/Name(${name})>>` }))),
        ...objects,
      ],
    },
  ]);
  // The header declares PDF 1.4, below the version optional content needs.
  bytes[7] = 0x34;
  return loadDocument(bytes);
};

const reopened = (document: LoadedDocument): LoadedDocument => loadDocument(document.save().toBytes());

const properties = (document: LoadedDocument): string => {
  const entries = dictionaryOf(document.catalog().get(pdfName('OCProperties').bytes));
  return entries === undefined ? 'none' : objectText(pdfDictionary(entries));
};

const layerNames = (document: LoadedDocument): ReadonlyArray<string> => listOptionalContent(document).groups.map(group => group.name?.text ?? '');

// The default Order as names: a group, `[label, ...]` for a collection and `[group, [...]]` for a group with children.
type Named = string | ReadonlyArray<Named>;
const orderNames = (document: LoadedDocument): ReadonlyArray<Named> => {
  const { groups, order } = listOptionalContent(document);
  const read = (nodes: NonNullable<typeof order>): ReadonlyArray<Named> =>
    nodes.flatMap((node): ReadonlyArray<Named> => {
      if (node.kind === 'collection') {
        return [[`(${node.label?.text ?? ''})`, ...read(node.children)]];
      }
      const { reference } = node;
      const name = groups.find(group => group.reference.objectNumber === reference.objectNumber)?.name?.text ?? '?';
      return node.children.length === 0 ? [name] : [name, read(node.children)];
    });
  return read(order ?? []);
};

// A red block over ten of the page's thirty columns, from `x`.
const block =
  (x: number) =>
  (content: ContentBuilder): void => {
    content.fillColor(rgb(1, 0, 0));
    content.path(path => path.rect(x, 0, 10, 20));
    content.fill('nonzero');
  };

// Whether the pixel in the middle of each ten-column block of the page is painted.
const painted = (document: LoadedDocument): ReadonlyArray<boolean> => {
  const { rgba, width, height } = renderPage(document, 0);
  return [5, 15, 25].map(x => rgba[(Math.floor(height / 2) * width + Math.floor((x * width) / 30)) * 4 + 1] === 0);
};

const CONFIGURED = '/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D 20 0 R/Configs[<</Name(Other)/Order[12 0 R]>>]>>';

describe('layers of a loaded document', () => {
  it('writes a configuration into a file without one, and draws the groups in their states', () => {
    const document = layered('');
    const [shown, hidden] = [document.optionalContentGroup('Shown'), document.optionalContentGroup('Hidden', { visible: false, locked: true })];
    document.page(0).appendContent(content => {
      content.optionalContent(shown, block(0));
      content.optionalContent(hidden, block(10));
    });
    const saved = reopened(document);
    expect(listOptionalContent(saved).groups.map(group => [group.name?.text, group.defaultState, group.locked])).toStrictEqual([
      ['Shown', 'on', false],
      ['Hidden', 'off', true],
    ]);
    expect([orderNames(saved), painted(saved)]).toStrictEqual([
      ['Shown', 'Hidden'],
      [true, false, false],
    ]);
    // ISO 32000-1:2008, Table 101: Locked is PDF 1.6.
    expect(saved.catalog().get(pdfName('Version').bytes)).toStrictEqual(pdfName('1.6'));
  });

  it('adds to every configuration of the file and keeps what they hold', () => {
    const document = layered(CONFIGURED, [{ number: 20, body: '<</Name(File)/BaseState/ON/OFF[11 0 R]/Order[[(Set) 12 0 R 10 0 R]]>>' }]);
    document.optionalContentGroup('New', { visible: false });
    const saved = reopened(document);
    const written = properties(saved);
    expect(listOptionalContent(saved).groups.map(group => [group.name?.text, group.defaultState])).toStrictEqual([
      ['A', 'on'],
      ['B', 'off'],
      ['C', 'on'],
      ['New', 'off'],
    ]);
    expect(orderNames(saved)).toStrictEqual([['(Set)', 'C', 'A'], 'New']);
    expect([written.includes('/Name(File)'), /\/Order\[12 0 R (\d+) 0 R\]/u.test(written)]).toStrictEqual([true, true]);
  });

  it('exists in the file when nothing draws in it', () => {
    const document = layered('');
    document.optionalContentGroup('Empty');
    expect(layerNames(reopened(document))).toStrictEqual(['Empty']);
  });

  it('accepts an equal name in another state, each group keeping its own', () => {
    const document = layered('');
    const [first, second] = [document.optionalContentGroup('Same'), document.optionalContentGroup('Same', { visible: false })];
    document.page(0).appendContent(content => {
      content.optionalContent(first, block(0));
      content.optionalContent(second, block(20));
    });
    const saved = reopened(document);
    const [one, two] = listOptionalContent(saved).groups.map(group => objectText(saved.get(group.reference)));
    expect(one).not.toBe(two);
    expect(painted(saved)).toStrictEqual([true, false, false]);
  });

  it.each(['/OFF[13 0 R]', '/Locked[13 0 R]', '/Order[[(Set) 13 0 R]]'])('refuses a configuration that names the new number already in %s', entry => {
    // The objects end at 12, so the number 13 is free and reads as null.
    const document = layered('/OCProperties<</OCGs[10 0 R]/D<<' + entry + '>>>>');
    const before = properties(document);
    const create = (): void => {
      document.optionalContentGroup('New');
    };
    expect(create).toThrow(UnsupportedFeatureError);
    expect(create).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
    expect(properties(document)).toBe(before);
  });

  it('lists its state before a member of the array that some readers stop at', () => {
    const document = layered(CONFIGURED, [{ number: 20, body: '<</OFF[null 11 0 R]>>' }]);
    document.optionalContentGroup('New', { visible: false });
    expect(properties(document)).toMatch(/\/OFF\[\d+ 0 R null 11 0 R\]/u);
  });

  it('sets apart a group whose equal is written with a hexadecimal name', () => {
    const document = layered('/OCProperties<</OCGs[21 0 R]/D<</OFF[21 0 R]>>>>', [{ number: 21, body: '<</Type/OCG/Name<58>>>' }]);
    document.optionalContentGroup('X');
    const texts = listOptionalContent(document).groups.map(group => objectText(document.get(group.reference)).includes('/Usage'));
    expect(texts).toStrictEqual([false, true]);
  });

  // ISO 32000-1:2008, 7.3.7: a key written twice has no one value to extend.
  it('refuses a catalog that writes OCProperties twice', () => {
    const document = layered(`${CONFIGURED}/OCProperties<</OCGs[10 0 R]/D<<>>>>`, [{ number: 20, body: '<<>>' }]);
    const create = (): void => {
      document.optionalContentGroup('New');
    };
    expect(create).toThrow(UnsupportedFeatureError);
    expect(create).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
  });

  it('refuses a configuration for another intent and leaves the file as it was', () => {
    const document = layered(CONFIGURED, [{ number: 20, body: '<</Intent/Design/Order[10 0 R]>>' }]);
    const before = properties(document);
    const create = (): void => {
      document.optionalContentGroup('New');
    };
    expect(create).toThrow(UnsupportedFeatureError);
    expect(create).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
    expect(properties(document)).toBe(before);
  });

  it('forgets a group created by content that throws', () => {
    const document = layered('');
    const created: Array<ReturnType<LoadedDocument['optionalContentGroup']>> = [];
    const page = document.page(0);
    expect(() => {
      page.appendContent(() => {
        created.push(document.optionalContentGroup('Lost'));
        throw new RangeError('stop');
      });
    }).toThrow(RangeError);
    expect(properties(document)).toBe('none');
    const draw = (): void => {
      page.appendContent(content => {
        for (const group of created) {
          content.optionalContent(group, block(0));
        }
      });
    };
    expect(draw).toThrow(ValidationError);
    expect(draw).toThrow(expect.objectContaining({ reason: 'foreign-optional-content-group' }));
    document.optionalContentGroup('Kept');
    document.optionalContentOrder([]);
    expect(orderNames(document)).toStrictEqual(['Kept']);
  });
});

describe('groups created by content that throws', () => {
  // A group drawn in a layer the failed content created would name an object the document undid.
  it.each([
    { name: 'one drawn in a layer created with it', withLayer: true, outcome: 'refused' },
    { name: 'one that names nothing undone', withLayer: false, outcome: 'drawn' },
  ])('leaves $name $outcome', ({ withLayer, outcome }) => {
    const document = layered('');
    const page = document.page(0);
    const groups: Array<PdfGroup> = [];
    expect(() => {
      page.appendContent(() => {
        const layer = withLayer ? document.optionalContentGroup('Lost') : undefined;
        groups.push(
          document.group({ bbox: mediaBox }, content => {
            if (layer === undefined) {
              block(0)(content);
            } else {
              content.optionalContent(layer, block(0));
            }
          }),
        );
        throw new RangeError('stop');
      });
    }).toThrow(RangeError);
    const draw = (): string => {
      try {
        page.appendContent(content => {
          for (const group of groups) {
            content.group(group, [1, 0, 0, 1, 0, 0]);
          }
        });
        return painted(reopened(document))[0] === true ? 'drawn' : 'blank';
      } catch (error: unknown) {
        return error instanceof ValidationError ? 'refused' : 'other';
      }
    };
    expect(draw()).toBe(outcome);
  });
});

it('refuses to finish a group that names a layer an append inside its callback undid', () => {
  const document = layered('');
  const page = document.page(0);
  const create = (): void => {
    document.group({ bbox: mediaBox }, outer => {
      expect(() => {
        page.appendContent(() => {
          outer.optionalContent(document.optionalContentGroup('Lost'), block(0));
          throw new RangeError('stop');
        });
      }).toThrow(RangeError);
    });
  };
  expect(create).toThrow(ValidationError);
  // A callback that catches the failure and draws nothing undone finishes.
  const group = document.group({ bbox: mediaBox }, outer => {
    expect(() => {
      page.appendContent(() => {
        document.optionalContentGroup('Lost');
        throw new RangeError('stop');
      });
    }).toThrow(RangeError);
    block(10)(outer);
  });
  page.appendContent(content => {
    content.group(group, [1, 0, 0, 1, 0, 0]);
  });
  expect(painted(reopened(document))).toStrictEqual([false, true, false]);
});

// The document, its own group, and the form and group of a page placed into it from a file with one layer.
const placing = () => {
  const source = createDocument();
  const layer = source.optionalContentGroup('Placed');
  source.addPage({ mediaBox }).draw(content => {
    content.optionalContent(layer, block(0));
  });
  const document = layered('');
  const own = document.optionalContentGroup('Own');
  const form = placePage(document, loadDocument(source.save().toBytes()), 0);
  return { document, own, form, placed: form.placement.optionalContent.groups.map(group => group.target) };
};

describe('layer order of a loaded document', () => {
  it('writes the same order again for the same call, a placed group it stopped naming included', () => {
    const { document, own, form, placed } = placing();
    document.page(0).appendContent(content => {
      content.form(form, [1, 0, 0, 1, 0, 0]);
    });
    const orders = [[...placed, own], [own], [own], [...placed, own]].map(order => {
      document.optionalContentOrder(order);
      return orderNames(document);
    });
    expect(orders).toStrictEqual([
      ['Placed', 'Own'],
      ['Own', 'Placed'],
      ['Own', 'Placed'],
      ['Placed', 'Own'],
    ]);
  });

  it('keeps the tree after a placement drawn later that it does not name, as setting it again would', () => {
    const { document, own, form } = placing();
    const order = [{ label: 'Set', children: [own] }];
    document.optionalContentOrder(order);
    document.page(0).appendContent(content => {
      content.form(form, [1, 0, 0, 1, 0, 0]);
    });
    const drawn = orderNames(document);
    document.optionalContentOrder(order);
    expect([drawn, orderNames(document)]).toStrictEqual([
      ['Placed', ['(Set)', 'Own']],
      ['Placed', ['(Set)', 'Own']],
    ]);
  });

  it('reports a created layer by its own handle when the document places its page into itself, and forgets the form with an undone one', () => {
    const document = layered('');
    const page = document.page(0);
    const layer = document.optionalContentGroup('Own');
    page.appendContent(content => {
      content.optionalContent(layer, block(0));
    });
    const form = placePage(document, document, 0);
    expect(form.placement.optionalContent.groups.map(group => group.target === layer)).toStrictEqual([true]);
    const lost: Array<PdfForm> = [];
    expect(() => {
      page.appendContent(() => {
        const gone = document.optionalContentGroup('Gone');
        page.appendContent(content => {
          content.optionalContent(gone, block(10));
        });
        lost.push(placePage(document, document, 0));
        throw new RangeError('stop');
      });
    }).toThrow(RangeError);
    // Takes the number of the undone layer.
    document.optionalContentGroup('Other', { visible: false });
    expect(lost).toHaveLength(1);
    const draw = (forms: ReadonlyArray<PdfForm>) => (): void => {
      page.appendContent(content => {
        for (const placed of forms) {
          content.form(placed, [1, 0, 0, 1, 0, 0]);
        }
      });
    };
    expect(draw(lost)).toThrow(ValidationError);
    expect(draw([form])).not.toThrow();
  });

  it("moves a group of the file out of the file's own nested items, leaving the rest as written", () => {
    // The label and the arrays are indirect, and the page draws under group 10.
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D<</Order[11 0 R 21 0 R[(Bare)]12 0 R]>>>>>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 30 20]/Resources<</Properties<</L 10 0 R>>>>/Contents 4 0 R>>' },
            { number: 4, body: streamBody('', '/OC /L BDC 0 0 5 5 re f EMC') },
            ...['A', 'B', 'C'].map((name, index) => ({ number: 10 + index, body: `<</Type/OCG/Name(${name})>>` })),
            { number: 21, body: '[22 0 R 10 0 R[12 0 R]]' },
            { number: 22, body: '(Set)' },
          ],
        },
      ]).bytes,
    );
    const [target] = placePage(document, document, 0).placement.optionalContent.groups.map(group => group.target);
    document.optionalContentOrder(target === undefined ? [] : [target]);
    expect(orderNames(reopened(document))).toStrictEqual(['B', ['(Set)', 'C'], ['(Bare)'], 'C', 'A']);
  });

  it('applies an order set in the append that first draws a placed group it names', () => {
    const { document, own, form, placed } = placing();
    document.page(0).appendContent(content => {
      content.form(form, [1, 0, 0, 1, 0, 0]);
      document.optionalContentOrder([...placed, own]);
    });
    expect(orderNames(reopened(document))).toStrictEqual(['Placed', 'Own']);
  });

  it.each(['', '/Order null', '/Order 30 0 R'])('leaves a configuration with "%s" without an Order until one is set', order => {
    const document = layered(CONFIGURED, [
      { number: 20, body: `<<${order}>>` },
      { number: 30, body: 'null' },
    ]);
    document.optionalContentGroup('X');
    expect(listOptionalContent(reopened(document)).order).toBeUndefined();
  });

  it("follows the file's own items with the tree and the created groups it does not name", () => {
    const document = layered(CONFIGURED, [{ number: 20, body: '<</Order[10 0 R[11 0 R][(Set) 12 0 R][(Bare)]]>>' }]);
    const [x, y, z] = [document.optionalContentGroup('X'), document.optionalContentGroup('Y'), document.optionalContentGroup('Z')];
    document.optionalContentOrder([{ label: 'New', children: [z, { group: x, children: [] }] }]);
    expect(orderNames(reopened(document))).toStrictEqual(['A', ['B'], ['(Set)', 'C'], ['(Bare)'], ['(New)', 'Z', 'X'], 'Y']);
    // The second order replaces the first, its label included, and the file's items stay.
    document.optionalContentOrder([{ group: y, children: [x] }]);
    expect(orderNames(reopened(document))).toStrictEqual(['A', ['B'], ['(Set)', 'C'], ['(Bare)'], 'Y', ['X'], 'Z']);
    document.optionalContentGroup('Last');
    expect(orderNames(reopened(document))).toStrictEqual(['A', ['B'], ['(Set)', 'C'], ['(Bare)'], 'Y', ['X'], 'Z', 'Last']);
  });

  it("lists the file's groups first when its configuration has no Order", () => {
    const document = layered(CONFIGURED, [{ number: 20, body: '<</BaseState/ON>>' }]);
    const group = document.optionalContentGroup('X');
    expect(listOptionalContent(document).order).toBeUndefined();
    document.optionalContentOrder([group]);
    expect(orderNames(reopened(document))).toStrictEqual(['A', 'B', 'C', 'X']);
  });

  it('writes nothing into a file without groups', () => {
    const document = layered('');
    document.optionalContentOrder([]);
    expect(properties(document)).toBe('none');
  });

  it('puts a placed group in its place in the tree once content draws it', () => {
    const source = createDocument();
    const layer = source.optionalContentGroup('Placed');
    source.addPage({ mediaBox }).draw(content => {
      content.optionalContent(layer, block(0));
    });
    const document = layered('');
    const own = document.optionalContentGroup('Own');
    const form = placePage(document, loadDocument(source.save().toBytes()), 0);
    const children = form.placement.optionalContent.groups.map(group => group.target);
    document.optionalContentOrder([{ label: 'Set', children: [...children, own] }]);
    expect(orderNames(document)).toStrictEqual([['(Set)', 'Own']]);
    document.page(0).appendContent(content => {
      content.form(form, [1, 0, 0, 1, 0, 0]);
    });
    expect(orderNames(reopened(document))).toStrictEqual([['(Set)', 'Placed', 'Own']]);
    // An order that names it no longer lists it after the rest.
    document.optionalContentOrder([own]);
    expect(orderNames(reopened(document))).toStrictEqual(['Own', 'Placed']);
  });

  it('refuses a group of another document and keeps the earlier order', () => {
    const document = layered('');
    const [first, second] = [document.optionalContentGroup('First'), document.optionalContentGroup('Second')];
    document.optionalContentOrder([second, first]);
    const foreign = layered('').optionalContentGroup('Foreign');
    const order = (): void => {
      document.optionalContentOrder([first, foreign]);
    };
    expect(order).toThrow(ValidationError);
    expect(order).toThrow(expect.objectContaining({ reason: 'foreign-optional-content-group' }));
    expect(orderNames(document)).toStrictEqual(['Second', 'First']);
  });
});
