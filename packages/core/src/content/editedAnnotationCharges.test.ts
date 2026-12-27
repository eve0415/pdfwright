import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderedPage } from '../render/renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { renderPage } from '../render/renderPage.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

const SIZE = { kind: 'fit', width: 10, height: 10 } as const;

// A Square annotation printed and shown, with no appearance, whose OC entry names missing object 9000 + index, so that the optional content reader keeps a membership with its warning for it.
const annotationText = (index: number): string => `<</Type/Annot/Subtype/Square/F 4/Rect[0 0 5 5]/OC ${String(9000 + index)} 0 R>>`;

const annotation = (index: number): ReturnType<typeof pdfDictionary> =>
  pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('Type').bytes, pdfName('Annot')],
      [pdfName('Subtype').bytes, pdfName('Square')],
      [pdfName('F').bytes, pdfInteger(4)],
      [pdfName('Rect').bytes, pdfArray([pdfInteger(0), pdfInteger(0), pdfReal(5), pdfReal(5)])],
      [pdfName('OC').bytes, pdfReference(9000 + index, 0)],
    ]),
  );

const CATALOG = '/OCProperties<</OCGs[100 0 R]/D<<>>>>';

// One page with a fill under optional content enabled by group 100, its Annots array written in the file holding `count` annotations.
const fileRead = (count: number): LoadedDocument =>
  loadDocument(
    textPdfBytes({
      pages: [
        { content: '0 0 5 5 re f', mediaBox: '0 0 10 10', entries: `/Annots[${Array.from({ length: count }, (_, index) => annotationText(index)).join('')}]` },
      ],
      objects: [{ number: 100, body: '<</Type/OCG/Name(G)>>' }],
      catalog: CATALOG,
    }),
  );

// The same page with no Annots in the file, then set by an edit to a copy whose Annots array, written in the page dictionary, holds `count` annotations.
const editedPage = (count: number): LoadedDocument => {
  const document = fileRead(0);
  const page = document.get(pdfReference(3, 0));
  if (page.kind !== 'dictionary') {
    throw new Error('object 3 must be the page');
  }
  page.entries.set(pdfName('Annots').bytes, pdfArray(Array.from({ length: count }, (_, index) => annotation(index))));
  document.set(pdfReference(3, 0), page);
  return document;
};

// The same page whose Annots entry is a reference to an object added by an edit, an array holding `count` annotations.
const editedArray = (count: number): LoadedDocument => {
  const document = fileRead(0);
  const page = document.get(pdfReference(3, 0));
  if (page.kind !== 'dictionary') {
    throw new Error('object 3 must be the page');
  }
  page.entries.set(pdfName('Annots').bytes, document.object(pdfArray(Array.from({ length: count }, (_, index) => annotation(index)))));
  document.set(pdfReference(3, 0), page);
  return document;
};

// The same page whose Annots entry is a reference to object 50, an array written in the file holding `count` annotations.
const fileArray = (count: number): LoadedDocument =>
  loadDocument(
    textPdfBytes({
      pages: [{ content: '0 0 5 5 re f', mediaBox: '0 0 10 10', entries: '/Annots 50 0 R' }],
      objects: [
        { number: 50, body: `[${Array.from({ length: count }, (_, index) => annotationText(index)).join('')}]` },
        { number: 100, body: '<</Type/OCG/Name(G)>>' },
      ],
      catalog: CATALOG,
    }),
  );

// The page of `fileArray` left as read, with object 50 set by an edit to an array holding `count` annotations.
const arrayOnly = (count: number): LoadedDocument => {
  const document = fileArray(0);
  document.set(pdfReference(50, 0), pdfArray(Array.from({ length: count }, (_, index) => annotation(index))));
  return document;
};

// The page of `fileArray`, its object 50 holding `count` annotations as read, set by an edit that adds an unrelated entry.
const pageOnly = (count: number): LoadedDocument => {
  const document = fileArray(count);
  const page = document.get(pdfReference(3, 0));
  if (page.kind !== 'dictionary') {
    throw new Error('object 3 must be the page');
  }
  page.entries.set(pdfName('Rotate').bytes, pdfInteger(0));
  document.set(pdfReference(3, 0), page);
  return document;
};

const charged = (document: LoadedDocument, call: (document: LoadedDocument) => void): number => {
  const budget = createBudget([document]);
  budget.run(() => {
    call(document);
    return undefined;
  });
  return budget.processedBytes.spent;
};

const rendered = (document: LoadedDocument): void => {
  renderPage(document, 0, { size: SIZE });
};

const walked = (document: LoadedDocument): void => {
  walkPaints(document, 0, () => undefined, { annotations: 'all' });
};

// What `call` charges on the page `open` makes with 5 annotations, less what it charges with 2.
const delta = (open: (count: number) => LoadedDocument, call: (document: LoadedDocument) => void): number => charged(open(5), call) - charged(open(2), call);

const renderedUnder = (count: number, maxProcessedBytes: number): RenderedPage => renderPage(editedPage(count), 0, { size: SIZE, maxProcessedBytes });

describe('the annotations of an Annots array an edit set', () => {
  it('charges a render, a walk, text extraction and the colorant and font listings 1,024 processed bytes for each annotation of an array that an edit set, in the page dictionary or as an object of its own, and nothing more for annotations written in the file', () => {
    expect({
      renderEditedPage: delta(editedPage, rendered),
      renderEditedArray: delta(editedArray, rendered),
      walkEditedPage: delta(editedPage, walked),
      extractEditedPage: delta(editedPage, document => extractText(document, 0, { annotations: 'all' })),
      listColorantsEditedPage: delta(editedPage, document => listColorants(document)),
      listFontsEditedPage: delta(editedPage, document => listFonts(document)),
      renderFileRead: delta(fileRead, rendered),
      walkFileRead: delta(fileRead, walked),
    }).toStrictEqual({
      renderEditedPage: 3 * 1024,
      renderEditedArray: 3 * 1024,
      walkEditedPage: 3 * 1024,
      extractEditedPage: 3 * 1024,
      // The walk of the page's resources reads each annotation too, at 128.
      listColorantsEditedPage: 3 * (1024 + 128),
      listFontsEditedPage: 3 * (1024 + 128),
      renderFileRead: 0,
      // What the walk charged before annotations an edit set were charged, a byte for each byte of the annotations' syntax, which this leaves alone.
      walkFileRead: 3 * annotationText(2).length,
    });
  });

  it('charges a render for the annotations of an array an edit set that a page left as read names, and nothing for those of an array read from the file that an edited page names', () => {
    expect({
      arrayOnly: delta(arrayOnly, rendered),
      pageOnly: delta(pageOnly, rendered),
    }).toStrictEqual({
      arrayOnly: 3 * 1024,
      pageOnly: delta(fileArray, rendered),
    });
  });

  it('renders at a maxProcessedBytes of what the render charges and refuses one byte under it, which the same page with fewer annotations fits', () => {
    const total = charged(editedPage(5), rendered);
    expect(() => renderedUnder(5, total)).not.toThrow();
    expect(() => renderedUnder(4, total - 1)).not.toThrow();
    expect(() => renderedUnder(5, total - 1)).toThrow(ResourceLimitError);
    expect(() => renderedUnder(5, total - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});
