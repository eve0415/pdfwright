import type { LoadedDocument, PdfReference, ReadonlyPdfDictionary } from '@pdfwright/core';
import type { PaintTransparencyGroup } from '@pdfwright/core/inspect';

import { ParseError, UnsupportedFeatureError, pdfName } from '@pdfwright/core';

import { nameOf, plainFamily, referenceKey, resolve } from './pageImages.ts';

const GROUP = pdfName('Group').bytes;
const SUBTYPE = pdfName('S').bytes;
const COLOR_SPACE = pdfName('CS').bytes;
const ISOLATED = pdfName('I').bytes;
const KNOCKOUT = pdfName('K').bytes;

// The entries of the transparency group dictionary of the page or the form `reference`, undefined where it has none (ISO 32000-1:2008, 11.6.6, Table 147).
const groupEntries = (document: LoadedDocument, reference: PdfReference): ReadonlyPdfDictionary | undefined => {
  const holder = document.read(reference, { streamData: 'omit' });
  const group = resolve(document, (holder.kind === 'stream' ? holder.dictionary : holder.kind === 'dictionary' ? holder.entries : undefined)?.get(GROUP));
  return group?.kind === 'dictionary' && nameOf(resolve(document, group.entries.get(SUBTYPE))) === 'Transparency' ? group.entries : undefined;
};

/** The page's own transparency group (ISO 32000-1:2008, 11.4.7) as the group around every paint of the page, isolated and knockout only where its Group dictionary says so: a page placed as artwork is drawn with those attributes. */
export const pageGroupOf = (document: LoadedDocument, pageIndex: number): PaintTransparencyGroup => {
  const { reference } = document.page(pageIndex);
  const attribute = (entries: ReadonlyPdfDictionary | undefined, key: Uint8Array): boolean => {
    const value = resolve(document, entries?.get(key));
    return value?.kind === 'boolean' && value.value;
  };
  const group = { reference, alpha: 1, blendMode: 'Normal', clip: undefined };
  try {
    const entries = groupEntries(document, reference);
    return { ...group, isolated: attribute(entries, ISOLATED), knockout: attribute(entries, KNOCKOUT) };
  } catch (error: unknown) {
    if (!(error instanceof ParseError || error instanceof UnsupportedFeatureError)) {
      throw error;
    }
    return { ...group, isolated: false, knockout: false };
  }
};

// Whether the transparency group of the page or the form `reference` gives a colour space to composite in other than DeviceCMYK: CS of its Group dictionary (ISO 32000-1:2008, 11.6.6, Table 147).
// An ICCBased space of four components is another one too: its profile converts the group's colours to the press's (11.7.5.3) unless a reader matches it to the press's own (8.6.5.7), which its component count does not tell.
const convertsCmyk = (document: LoadedDocument, reference: PdfReference): boolean => {
  const entries = groupEntries(document, reference);
  if (entries === undefined) {
    return false;
  }
  const space = resolve(document, entries.get(COLOR_SPACE));
  if (space === undefined || space.kind === 'null') {
    return false;
  }
  return plainFamily(document, space) !== 'DeviceCMYK';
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
   * Whether process colours in these transparency groups are converted to a colour space other than DeviceCMYK as they are composited: into an isolated group that gives one, or into the page's group (ISO 32000-1:2008, 11.4.7), whatever the groups between give.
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
