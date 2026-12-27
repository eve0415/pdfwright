import type { LoadedDocument, PdfReference } from '@pdfwright/core';
import type { PaintTransparencyGroup } from '@pdfwright/core/inspect';

import { ParseError, UnsupportedFeatureError, pdfName } from '@pdfwright/core';

import { itemsOf, nameOf, numberOf, referenceKey, resolve } from './pageImages.ts';

const GROUP = pdfName('Group').bytes;
const SUBTYPE = pdfName('S').bytes;
const COLOR_SPACE = pdfName('CS').bytes;
const COMPONENT_COUNT = pdfName('N').bytes;

// Whether the transparency group of the page or the form `reference` gives a colour space to composite in other than DeviceCMYK and an ICCBased one of four components: CS of its Group dictionary (ISO 32000-1:2008, 11.6.6, Table 147).
const convertsCmyk = (document: LoadedDocument, reference: PdfReference): boolean => {
  const holder = document.read(reference, { streamData: 'omit' });
  const group = resolve(document, (holder.kind === 'stream' ? holder.dictionary : holder.kind === 'dictionary' ? holder.entries : undefined)?.get(GROUP));
  if (group?.kind !== 'dictionary' || nameOf(resolve(document, group.entries.get(SUBTYPE))) !== 'Transparency') {
    return false;
  }
  const space = resolve(document, group.entries.get(COLOR_SPACE));
  if (space === undefined || space.kind === 'null') {
    return false;
  }
  // ISO 32000-1:2008, 8.6.3: a space without parameters is its family's name, or an array of that name alone.
  const [first, stream] = itemsOf(document, space);
  const family = nameOf(space) ?? nameOf(first);
  return (
    family !== 'DeviceCMYK' &&
    !(family === 'ICCBased' && stream?.kind === 'stream' && numberOf(resolve(document, stream.dictionary.get(COMPONENT_COUNT))) === 4)
  );
};

/** The colour spaces the transparency groups of a page composite in, each read once. */
export class BlendingSpaces {
  private readonly document: LoadedDocument;
  private readonly page: PdfReference;
  private readonly spaces = new Map<string, boolean>();
  private readonly known = new WeakMap<ReadonlyArray<PaintTransparencyGroup>, boolean>();

  constructor(document: LoadedDocument, pageIndex: number) {
    this.document = document;
    this.page = document.page(pageIndex).reference;
  }

  private converts(reference: PdfReference): boolean {
    const key = referenceKey(reference);
    let converts = this.spaces.get(key);
    if (converts === undefined) {
      try {
        converts = convertsCmyk(this.document, reference);
      } catch (error: unknown) {
        if (!(error instanceof ParseError || error instanceof UnsupportedFeatureError)) {
          throw error;
        }
        // A space that cannot be read is none a reader is known to composite in.
        converts = true;
      }
      this.spaces.set(key, converts);
    }
    return converts;
  }

  /**
   * Whether process colours in these transparency groups are converted to a colour space other than CMYK as they are composited: into an isolated group that gives one, or into the page's group (ISO 32000-1:2008, 11.4.7), whatever the groups between give.
   * A group that is not isolated composites on its parent's backdrop, in its parent's space, whatever CS it gives, as Ghostscript 10.05.1 draws it.
   */
  convertsIn(groups: ReadonlyArray<PaintTransparencyGroup>): boolean {
    let converts = this.known.get(groups);
    if (converts === undefined) {
      converts = this.converts(this.page) || groups.some(({ isolated, reference }) => isolated && reference !== undefined && this.converts(reference));
      this.known.set(groups, converts);
    }
    return converts;
  }
}
