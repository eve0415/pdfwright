import type { FontModel } from './fontModel.ts';

import { describe, expect, it } from 'vitest';

import { interpretPage } from '../content/interpreter.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { FontCache } from './loadFont.ts';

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

// A FontCache that keeps a weak reference to each model it returns, in the order it returns them.
class WatchedFontCache extends FontCache {
  readonly models: Array<WeakRef<FontModel>> = [];

  override font(...args: Parameters<FontCache['font']>): FontModel {
    const model = super.font(...args);
    this.models.push(new WeakRef(model));
    return model;
  }
}

const FORMS = 3150;
const FONTS_PER_FORM = 10;
const GROUP = 20;

// The XObject subdictionary and the content of a form or page that draws `kids`.
interface Calls {
  readonly names: string;
  readonly content: string;
}

const calls = (kids: ReadonlyArray<number>): Calls => ({
  names: kids.map((kid, index) => `/${index.toString(36)} ${String(kid)} 0 R`).join(''),
  content: kids.map((_, index) => `/${index.toString(36)} Do`).join(' '),
});

// A page drawing FORMS forms through levels of forms of at most GROUP forms each; each form's Font subdictionary, an indirect object, holds FONTS_PER_FORM direct simple fonts with no program, and its content selects each once with Tf, so the page selects FORMS × FONTS_PER_FORM distinct fonts.
const manyFontsPage = (): Uint8Array => {
  const objects: Array<{ number: number; body: string }> = [];
  const names = Array.from({ length: FONTS_PER_FORM }, (_, index) => index.toString(36));
  let level: Array<number> = [];
  for (let form = 0; form < FORMS; form++) {
    const number = 1000 + form * 2;
    objects.push(
      { number: number + 1, body: `<<${names.map(name => `/${name}<</Subtype/Type1/BaseFont/Helvetica>>`).join('')}>>` },
      {
        number,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</Font ${String(number + 1)} 0 R>>`, names.map(name => `/${name} 1 Tf`).join(' ')),
      },
    );
    level.push(number);
  }
  let next = 20_000;
  while (level.length > GROUP) {
    const up: Array<number> = [];
    for (let start = 0; start < level.length; start += GROUP) {
      const { names: kids, content } = calls(level.slice(start, start + GROUP));
      objects.push({ number: next, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</XObject<<${kids}>>>>`, content) });
      up.push(next++);
    }
    level = up;
  }
  const page = calls(level);
  return textPdfBytes({ pages: [{ content: page.content, resources: `/XObject<<${page.names}>>`, mediaBox: '0 0 10 10' }], objects });
};

describe('the fonts the content interpreter keeps', () => {
  it('keeps the fonts of a page that selects many only up to the counted bytes of its cache, the most recently selected', async () => {
    const source = internalsOf(loadDocument(manyFontsPage(), { parsedObjectCacheBytes: 0 }));
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const fonts = new WatchedFontCache(source, undefined);
    const complete = inOperation(() => interpretPage(source, 0, { fonts }).complete);
    await collect();
    const live = fonts.models.map(model => model.deref() !== undefined);
    const kept = live.lastIndexOf(false) + 1;
    // Each font counts 4,703 bytes, 4,096 for a simple font and 607 for its dictionary of two names, so MAX_FONT_CACHE_BYTES keeps the last 3,567 of them.
    expect([complete, live.length, live.length - kept, live.slice(kept).every(Boolean)]).toStrictEqual([true, FORMS * FONTS_PER_FORM, 3567, true]);
  });
});
