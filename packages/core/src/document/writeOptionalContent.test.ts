import type { PdfReference } from '../object/pdfObject.ts';
import type { ContentBuilder } from './contentBuilder.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PdfOptionalContentGroup } from './writeOptionalContent.ts';

import fc from 'fast-check';
import { assert, describe, expect, it } from 'vitest';

import { interpretPage } from '../content/interpreter.ts';
import { OptionalContent, readOptionalContentConfiguration } from '../content/optionalContent.ts';
import { ValidationError } from '../error/validationError.ts';
import { dictionaryOf, nameOf } from '../font/fontValues.ts';
import { pt } from '../length/length.ts';
import { decodeTextString } from '../metadata/documentInfo.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';

import { internalsOf } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { placePage } from './place/placePage.ts';
import { rect } from './rect.ts';
import { optionalContentGroupObject } from './writeOptionalContent.ts';

const key = (name: string): Uint8Array => pdfName(name).bytes;
const mediaBox = rect(pt(0), pt(0), pt(40), pt(50));
const paint = (content: ContentBuilder): void => {
  content.path(path => path.rect(1, 2, 3, 4));
  content.fill('nonzero');
};

const groupRefs = (document: LoadedDocument): Array<PdfReference> => {
  const groups = dictionaryOf(document.catalog().get(key('OCProperties')))?.get(key('OCGs'));
  if (groups?.kind !== 'array') {
    throw new Error('missing optional content groups');
  }
  return groups.items.map(group => {
    if (group.kind !== 'reference') {
      throw new Error('optional content group is not indirect');
    }
    return group;
  });
};

const groupName = (document: LoadedDocument, group: PdfReference): string => {
  const entries = dictionaryOf(document.get(group));
  const name = entries?.get(key('Name'));
  expect(nameOf(entries?.get(key('Type')))).toBe('OCG');
  if (name?.kind !== 'string') {
    throw new Error('optional content group has no text-string name');
  }
  return decodeTextString(name.bytes, 17).text;
};

const visibility = (document: LoadedDocument) =>
  inOperation(() => {
    const parts = internalsOf(document);
    assert.isDefined(parts);
    const paints: Array<{ hidden: boolean; scopes: ReadonlyArray<string | undefined> }> = [];
    const result = interpretPage(parts, 0, {
      optionalContent: new OptionalContent(parts),
      paint: event => {
        paints.push({ hidden: event.hidden, scopes: event.markedContent.map(scope => scope.optionalContent) });
      },
    });
    expect([result.complete, result.warnings]).toStrictEqual([true, []]);
    return paints;
  });

describe('optional content group names', () => {
  it.each([
    ['Art (front)', '417274202866726f6e7429', 'literal'],
    ['Café • € ˙', '436166e9208020a0201b', 'literal'],
    ['白 😀', 'feff767d0020d83dde00', 'hex'],
    ['þÿ', 'feff00fe00ff', 'hex'],
    ['ÿþAB', 'feff00ff00fe00410042', 'hex'],
    ['ï»¿X', 'feff00ef00bb00bf0058', 'hex'],
    ['\u00a0', 'feff00a0', 'hex'],
  ])('encodes %j as a PDF text string', (name, bytes, encoding) => {
    const text = dictionaryOf(optionalContentGroupObject(name))?.get(key('Name'));
    expect(text?.kind === 'string' ? [text.bytes.toHex(), text.encoding] : text).toStrictEqual([bytes, encoding]);
  });

  it.each(['', 'layer\u001B', 'layer\ud800', '\udc00layer'])('rejects the name %j before allocating an object', name => {
    const document = createDocument();
    expect(() => document.optionalContentGroup(name)).toThrow(ValidationError);
    expect(() => document.optionalContentGroup(name)).toThrow(expect.objectContaining({ reason: 'optional-content-name' }));
    expect(document.save().toBytes()).toStrictEqual(createDocument().save().toBytes());
  });
});

describe('writing optional content', () => {
  it('uses creation order in the catalog and first-use names on each page and form', () => {
    const document = createDocument();
    const outer = document.optionalContentGroup('Zinc');
    const inner = document.optionalContentGroup('白ベタ');
    document.optionalContentGroup('Zinc');
    const form = document.group({ bbox: mediaBox }, content => {
      content.optionalContent(outer, paint);
    });
    const page = document.addPage({ mediaBox });
    page.draw(content => {
      content.optionalContent(inner, paint);
      content.optionalContent(outer, drawing => {
        drawing.optionalContent(inner, paint);
        drawing.group(form, [1, 0, 0, 1, 0, 0]);
      });
      paint(content);
    });
    const loaded = loadDocument(document.save({ objectStreams: 'generate' }).toBytes());
    const refs = groupRefs(loaded);
    expect(refs.map(group => groupName(loaded, group))).toStrictEqual(['Zinc', '白ベタ', 'Zinc']);
    const catalog = loaded.catalog();
    const properties = catalog.get(key('OCProperties'));
    const defaults = dictionaryOf(dictionaryOf(properties)?.get(key('D')));
    expect(defaults?.get(key('ON'))).toStrictEqual(pdfArray(refs));
    expect(defaults?.get(key('Order'))).toStrictEqual(pdfArray(refs));
    expect(defaults?.get(key('RBGroups'))).toStrictEqual(pdfArray([]));
    const resources = loaded.page(0).resources();
    expect([...(dictionaryOf(resources.get(key('Properties')))?.entries() ?? [])]).toStrictEqual([
      [key('MC0'), refs[1]],
      [key('MC1'), refs[0]],
    ]);
    const formRef = dictionaryOf(resources.get(key('XObject')))?.get(key('Fm1'));
    const stream = formRef?.kind === 'reference' ? loaded.get(formRef) : undefined;
    expect(
      dictionaryOf(dictionaryOf(stream?.kind === 'stream' ? stream.dictionary.get(key('Resources')) : undefined)?.get(key('Properties')))?.get(key('MC0')),
    ).toStrictEqual(refs[0]);
    const parts = internalsOf(loaded);
    assert.isDefined(parts);
    const config = inOperation(() => readOptionalContentConfiguration(parts.objects, properties));
    expect([config?.complete, config?.warnings, [...(config?.states.values() ?? [])]]).toStrictEqual([true, [], ['on', 'on', 'on']]);
    expect(visibility(loaded)).toStrictEqual([
      { hidden: false, scopes: ['visible'] },
      { hidden: false, scopes: ['visible', 'visible'] },
      { hidden: false, scopes: ['visible', 'visible'] },
      { hidden: false, scopes: [] },
    ]);
    const outerRef = refs[0];
    if (outerRef === undefined || defaults === undefined) {
      throw new Error('missing outer group or default configuration');
    }
    defaults.set(key('OFF'), pdfArray([outerRef]));
    loaded.set(pdfReference(1, 0), pdfDictionary(catalog));
    expect(visibility(loaded)).toStrictEqual([
      { hidden: false, scopes: ['visible'] },
      { hidden: true, scopes: ['hidden', 'visible'] },
      { hidden: true, scopes: ['hidden', 'hidden'] },
      { hidden: false, scopes: [] },
    ]);
  });

  it('merges groups from a placed PDF after the groups written by the target', () => {
    const source = createDocument();
    const imported = source.optionalContentGroup('Imported');
    source.addPage({ mediaBox }).draw(content => {
      content.optionalContent(imported, paint);
    });
    const target = createDocument();
    const local = target.optionalContentGroup('Local');
    const form = placePage(target, loadDocument(source.save().toBytes()), 0);
    target.addPage({ mediaBox }).draw(content => {
      content.optionalContent(local, drawing => {
        drawing.form(form, [1, 0, 0, 1, 0, 0]);
      });
    });
    const loaded = loadDocument(target.save().toBytes());
    expect(groupRefs(loaded).map(group => groupName(loaded, group))).toStrictEqual(['Local', 'Imported']);
    expect(visibility(loaded)).toStrictEqual([{ hidden: false, scopes: ['visible', 'visible'] }]);
  });

  it('omits OCProperties when no group was created', () => {
    const document = createDocument();
    document.addPage({ mediaBox }).draw(paint);
    const loaded = loadDocument(document.save().toBytes());
    expect(loaded.catalog().get(key('OCProperties'))).toBeUndefined();
    expect(loaded.page(0).resources().get(key('Properties'))).toBeUndefined();
  });

  it('rejects foreign and fabricated handles before drawing', () => {
    const document = createDocument();
    const page = document.addPage({ mediaBox });
    for (const group of [createDocument().optionalContentGroup('Other'), { kind: 'PdfOptionalContentGroup' } as const]) {
      const draw = (): void => {
        page.draw(content => {
          content.optionalContent(group, () => {
            throw new Error('the callback should not be called');
          });
        });
      };
      expect(draw).toThrow(ValidationError);
      expect(draw).toThrow(expect.objectContaining({ reason: 'foreign-optional-content-group' }));
    }
  });

  it.each([
    {
      scope: 'starts in a path',
      reason: 'optional-content-scope',
      run: (content, group) => {
        content.path(path => path.rect(0, 0, 1, 1));
        content.optionalContent(group, paint);
      },
    },
    {
      scope: 'starts in a text object',
      reason: 'text-object',
      run: (content, group) => {
        content.text(() => {
          content.optionalContent(group, paint);
        });
      },
    },
    {
      scope: 'ends in a path',
      reason: 'optional-content-scope',
      run: (content, group) => {
        content.optionalContent(group, drawing => {
          drawing.path(path => path.rect(0, 0, 1, 1));
        });
      },
    },
    {
      scope: 'leaves a save open',
      reason: 'optional-content-scope',
      run: (content, group) => {
        content.optionalContent(group, drawing => {
          drawing.save();
        });
      },
    },
    {
      scope: 'restores an outer save',
      reason: 'optional-content-scope',
      run: (content, group) => {
        content.save();
        content.optionalContent(group, drawing => {
          drawing.restore();
        });
      },
    },
  ] satisfies Array<{ scope: string; reason: string; run: (content: ContentBuilder, group: PdfOptionalContentGroup) => void }>)(
    'rejects optional content that $scope',
    ({ reason, run }) => {
      const document = createDocument();
      const group = document.optionalContentGroup('Art');
      const page = document.addPage({ mediaBox });
      const draw = (): void => {
        page.draw(content => {
          run(content, group);
        });
      };
      expect(draw).toThrow(ValidationError);
      expect(draw).toThrow(expect.objectContaining({ reason }));
    },
  );

  it('restores the enclosing scope save depth when a nested scope ends', () => {
    const document = createDocument();
    const outer = document.optionalContentGroup('Outer');
    const inner = document.optionalContentGroup('Inner');
    const page = document.addPage({ mediaBox });
    page.draw(content => {
      content.optionalContent(outer, drawing => {
        drawing.save();
        drawing.optionalContent(inner, nested => {
          nested.save();
          paint(nested);
          nested.restore();
        });
        drawing.restore();
      });
      content.save();
      content.restore();
    });
    const unmatched = (): void => {
      page.draw(content => {
        content.optionalContent(outer, paint);
        content.restore();
      });
    };
    expect(unmatched).toThrow(ValidationError);
    expect(unmatched).toThrow(expect.objectContaining({ reason: undefined }));
  });

  it('propagates a callback error and refuses to finish a draw that caught it', () => {
    const document = createDocument();
    const group = document.optionalContentGroup('Art');
    const page = document.addPage({ mediaBox });
    const failure = new Error('drawing failed');
    const caught: Array<unknown> = [];
    const draw = (): void => {
      page.draw(content => {
        try {
          content.optionalContent(group, drawing => {
            paint(drawing);
            throw failure;
          });
        } catch (error: unknown) {
          caught.push(error);
        }
      });
    };
    expect(draw).toThrow(ValidationError);
    expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-scope' }));
    expect(caught).toStrictEqual([failure, failure]);
    expect(loadDocument(document.save().toBytes()).page(0).resources().has(key('Properties'))).toBe(false);
    page.draw(content => {
      content.optionalContent(group, paint);
    });
    expect(visibility(loadDocument(document.save().toBytes()))).toStrictEqual([{ hidden: false, scopes: ['visible'] }]);
  });
});

describe('properties', () => {
  it('round-trips generated layer names in creation order', () => {
    const name = fc.string({ unit: 'binary', minLength: 1, maxLength: 24 }).filter(value => !value.includes('\u001B'));
    fc.assert(
      fc.property(fc.array(name, { minLength: 1, maxLength: 6 }), names => {
        const document = createDocument();
        for (const value of names) {
          document.optionalContentGroup(value);
        }
        const loaded = loadDocument(document.save().toBytes());
        expect(groupRefs(loaded).map(group => groupName(loaded, group))).toStrictEqual(names);
      }),
    );
  });
});
