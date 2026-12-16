import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { InterpretOptions } from './interpreter.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { withOperation } from '../document/operation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';

// The bytes held at each paint, and after the interpretation, with a draw handler, without which the line style a renderer alone needs is not read; `onPaint` runs after each paint is noted, with the document and the number of paints so far.
const heldAtPaints = (
  page: { readonly content: string; readonly resources: string; readonly objects: ReadonlyArray<TestObject> },
  options: Pick<InterpretOptions, 'maxKeptGraphicsStates'> = {},
  onPaint?: (document: LoadedDocument, paints: number) => void,
): ReadonlyArray<number> => {
  const document = loadDocument(textPdfBytes({ pages: [{ content: page.content, resources: page.resources }], objects: page.objects }));
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  let current = 0;
  const seen: Array<number> = [];
  withOperation([document], parts, () =>
    interpretPage(parts, 0, {
      ...options,
      held: {
        reserve: bytes => {
          current += bytes;
        },
        release: bytes => {
          current -= bytes;
        },
      },
      paint: () => {
        seen.push(current);
        onPaint?.(document, seen.length);
        return undefined;
      },
      draw: () => undefined,
    }),
  );
  return [...seen, current];
};

// A page drawing form F, object 110, whose content is `form`.
const page = (content: string, form: string) => ({
  content,
  resources: '/XObject<</F 110 0 R>>',
  objects: [{ number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', form) }],
});

describe('what the interpretation holds', () => {
  it('holds the operands before a Do while its form runs, beside the form operator’s own', () => {
    expect([heldAtPaints(page('[[] []] /F Do', '0 0 1 1 re 7 f')), heldAtPaints(page('[[] []] [[] [] []] /F Do', '0 0 1 1 re 7 8 f'))]).toStrictEqual([
      [1249, 0],
      [2433, 0],
    ]);
  });
});
