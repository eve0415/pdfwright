import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SourceSpace, SpaceCache } from './sourceSpace.ts';

import { hexText } from '../bytes/hexText.ts';
import { inlineSpaceComponents } from '../content/defaultColorSpace.ts';
import { dictionaryOf, latin1, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { mustPropagate } from '../operation/operation.ts';

import { resolveSourceSpace, spaceKey } from './sourceSpace.ts';
import { drawnKind, type3Font } from './type3Glyphs.ts';

type LookUp = (value: PdfDirectObject | undefined) => PdfObject | undefined;

/** A name that conversion looks up in resources, by what it reads of the entry: a colour space that content selects, one that an inline image names, the number of components of that one, the DefaultRGB that DeviceRGB takes, a graphics state, whether an XObject is an image mask, which Type 3 font a font is, and what an XObject is that a shape draws. */
export type NameRead =
  | { readonly kind: 'space' | 'image-space' | 'image-size' | 'state' | 'image-mask' | 'type3-font' | 'drawn'; readonly name: Uint8Array }
  | { readonly kind: 'default-rgb' };

/** What tells `read` from every other read. */
export const readKey = (read: NameRead): string => (read.kind === 'default-rgb' ? read.kind : `${read.kind} ${hexText(read.name)}`);

/** What a read takes in one resource dictionary: values are equal only when conversion that takes either goes on alike. */
type NameValue = string | number | PdfDictionaryEntries;

/** The resources of the page that content is painted on. Conversion that depends on what a name means there asks `valueOf` for it, so that a result can be kept for every page that gives the same values. */
export interface PageNames {
  readonly entries: PdfDictionaryEntries;
  readonly valueOf: (read: NameRead) => NameValue;
}

/** Reads with the values that a page gave them, by a key that tells each read from the others, in the order in which they were asked for. */
export type NotedReads<Read = NameRead> = Map<string, { readonly read: Read; readonly value: NameValue }>;

/** The names of `page`, noting each read with its value the first time it is asked for. */
export class NotedNames implements PageNames {
  readonly noted: NotedReads = new Map();
  readonly entries: PdfDictionaryEntries;
  private readonly page: PageNames;

  constructor(page: PageNames) {
    this.page = page;
    this.entries = page.entries;
  }

  readonly valueOf = (read: NameRead): NameValue => {
    const key = readKey(read);
    const known = this.noted.get(key);
    if (known !== undefined) {
      return known.value;
    }
    const value = this.page.valueOf(read);
    this.noted.set(key, { read, value });
    return value;
  };
}

type Step<Result, Read> = { readonly kind: 'result'; readonly result: Result } | ReadStep<Result, Read>;

interface ReadStep<Result, Read> {
  readonly kind: 'read';
  readonly key: string;
  readonly read: Read;
  readonly next: Map<NameValue, Step<Result, Read>>;
}

/**
 * The results of one computation on pages that give what it reads of them, their names or what is found from those, different values.
 * What it reads next depends only on the values it read before, so the results are kept in a tree, whose steps ask a page for one read after another, and a page takes a result that was found on another only where every read behind it has the same value.
 */
export class PageMemo<Result, Read = NameRead> {
  /** The first step, under a value of its own. */
  private readonly start = new Map<NameValue, Step<Result, Read>>();

  find(valueOf: (read: Read) => NameValue): Result | undefined {
    let step = this.start.get('');
    while (step?.kind === 'read') {
      step = step.next.get(valueOf(step.read));
    }
    return step?.result;
  }

  /** Keeps `result`, found on a page that gave the values of `noted`. */
  keep(noted: NotedReads<Read>, result: Result): void {
    let steps = this.start;
    let taken: NameValue = '';
    for (const [key, { read, value }] of noted) {
      const known = steps.get(taken);
      const step: ReadStep<Result, Read> = known?.kind === 'read' && known.key === key ? known : { kind: 'read', key, read, next: new Map() };
      steps.set(taken, step);
      steps = step.next;
      taken = value;
    }
    steps.set(taken, { kind: 'result', result });
  }
}

const XOBJECT = pdfName('XObject').bytes;
const FONT = pdfName('Font').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const DEVICE_RGB = pdfName('DeviceRGB').bytes;
/** The entries of a graphics state that conversion reads beside its font (ISO 32000-1:2008, 8.4.5, Table 58). */
const STATE_ENTRIES = ['RI', 'op', 'OP', 'OPM'];

// ISO 32000-1:2008, 8.6.8, Table 74, and 8.9.7, Table 94: the names that are no ColorSpace resource, in an operand of cs and CS and in an inline image, besides those of DeviceRGB, which reads DefaultRGB.
const OPERAND_SPACES: ReadonlySet<string> = new Set(['DeviceGray', 'DeviceCMYK', 'Pattern']);
const INLINE_SPACES: ReadonlySet<string> = new Set([...OPERAND_SPACES, 'G', 'CMYK']);

/** The reads of `value`, the operand of cs or CS, or without `operand` the colour space of an inline image. */
export const spaceReads = (value: PdfDirectObject | undefined, operand: boolean): ReadonlyArray<NameRead> => {
  if (value?.kind === 'array') {
    return value.items.flatMap(item => spaceReads(item, operand));
  }
  if (value?.kind !== 'name') {
    return [];
  }
  const text = latin1(value.bytes);
  const reads: Array<NameRead> = [];
  // RGB names DeviceRGB in an operand where no resource defines it, and in an inline image always.
  const rgb = text === 'DeviceRGB' || text === 'RGB';
  if (rgb) {
    reads.push({ kind: 'default-rgb' });
  }
  if (operand ? text !== 'DeviceRGB' && !OPERAND_SPACES.has(text) : !rgb && !INLINE_SPACES.has(text)) {
    reads.push({ kind: operand ? 'space' : 'image-space', name: value.bytes });
  }
  return reads;
};

/** The object that `name` names in category `key` of `resources`. */
const entryOf = (lookUp: LookUp, resources: PdfDictionaryEntries, { key, name }: { readonly key: Uint8Array; readonly name: Uint8Array }) =>
  dictionaryOf(lookUp(resources.get(key)))?.get(name);

/** The `referenceKey` of the font that graphics state `state` selects, which text after gs shows: its Font entry is an array whose first element is an indirect reference to one (ISO 32000-1:2008, 8.4.5, Table 58). */
export const stateFont = (lookUp: LookUp, state: PdfDictionaryEntries | undefined): string | undefined => {
  const font = lookUp(state?.get(FONT));
  const [selected] = font?.kind === 'array' ? font.items : [];
  return selected?.kind === 'reference' ? referenceKey(selected) : undefined;
};

/** One step for each colour space that `space` holds and one for each byte of its colorant names and lookup data, which is what resolving it and keying it read. */
export const spaceSteps = (space: SourceSpace): number => {
  if (space.kind === 'separation' || space.kind === 'deviceN') {
    const colorants = (space.colorants ?? []).reduce((steps, colorant) => steps + colorant.name.length + spaceSteps(colorant.space), 0);
    return 1 + space.names.reduce((bytes, name) => bytes + name.length, 0) + spaceSteps(space.alternate) + colorants;
  }
  if (space.kind === 'indexed') {
    return 1 + space.lookup.length + spaceSteps(space.base);
  }
  if (space.kind === 'pattern') {
    return 1 + (space.underlying === undefined ? 0 : spaceSteps(space.underlying));
  }
  return 1;
};

/** What reading names in a resource dictionary takes. */
interface ReadPlace {
  readonly resources: PdfDictionaryEntries;
  readonly lookUp: LookUp;
  /** The space that `operand` of cs selects. */
  readonly spaceOf: (operand: PdfDirectObject) => SourceSpace;
  readonly cache: SpaceCache | undefined;
  /** Whether only the rendering intent and the font of a graphics state are read. */
  readonly intentsOnly?: boolean;
}

interface FoundValue {
  readonly value: string | PdfDictionaryEntries;
  readonly steps: number;
  /** The colour space, for a read of one, of which `value` does not tell the tint transform, as converting colours in it does not read that. */
  readonly space?: SourceSpace;
}

/** The value `read` takes in a resource dictionary, a Type 3 font held directly by its entries, and the steps of finding it: one for each colour space and each byte of the colorant names and lookup data they hold, or one and the bytes of the intent name of a graphics state. */
export const readValue = (read: NameRead, place: ReadPlace): FoundValue => {
  const { resources, lookUp, spaceOf, cache } = place;
  if (read.kind === 'space' || read.kind === 'image-space' || read.kind === 'default-rgb') {
    try {
      // An inline image gives a read only a name that abbreviates nothing, which resolves alike in either.
      const space = spaceOf({ kind: 'name', bytes: read.kind === 'default-rgb' ? DEVICE_RGB : read.name });
      return { value: spaceKey(space, cache), steps: spaceSteps(space), space };
    } catch (error) {
      // Converting the content raises the same error when it reaches this name, so the error tells the resources that raise it apart.
      if (error instanceof Error && !mustPropagate(error)) {
        return { value: `!${error.name} ${error.message}`, steps: 1 };
      }
      throw error;
    }
  }
  if (read.kind === 'image-size') {
    const components = inlineSpaceComponents(lookUp, () => resources);
    return { value: String(components({ kind: 'name', bytes: read.name })), steps: 1 };
  }
  if (read.kind === 'state') {
    const state = dictionaryOf(lookUp(entryOf(lookUp, resources, { key: EXT_G_STATE, name: read.name })));
    if (state === undefined) {
      return { value: '-', steps: 1 };
    }
    let steps = 1;
    const parts = (place.intentsOnly === true ? ['RI'] : STATE_ENTRIES).map(key => {
      const found = lookUp(state.get(pdfName(key).bytes));
      if (found?.kind === 'name') {
        steps += found.bytes.length;
        return `/${hexText(found.bytes)}`;
      }
      return found?.kind === 'boolean' || found?.kind === 'integer' ? String(found.value) : '-';
    });
    return { value: [...parts, stateFont(lookUp, state) ?? '-'].join(','), steps };
  }
  if (read.kind === 'type3-font') {
    const font = entryOf(lookUp, resources, { key: FONT, name: read.name });
    const type3 = type3Font(lookUp, font);
    return { value: type3 === undefined ? '-' : font?.kind === 'reference' ? referenceKey(font) : type3.entries, steps: 1 };
  }
  const object = entryOf(lookUp, resources, { key: XOBJECT, name: read.name });
  const kind = drawnKind(lookUp, lookUp(object));
  if (read.kind === 'image-mask') {
    return { value: String(kind === 'mask'), steps: 1 };
  }
  return { value: kind === 'form' && object?.kind === 'reference' ? `form ${referenceKey(object)}` : kind, steps: 1 };
};

/** The names of a page with the resources `entries`, each read once. */
export const pageNames = (
  document: LoadedDocument,
  {
    entries,
    options,
    lookUp,
    cache,
  }: { readonly entries: PdfDictionaryEntries; readonly options: RewriteColorOptions; readonly lookUp: LookUp; readonly cache: SpaceCache | undefined },
): PageNames => {
  const found = new Map<string, NameValue>();
  const spaceOf = (operand: PdfDirectObject): SourceSpace =>
    resolveSourceSpace(document, operand, {
      resources: entries,
      sourceRgbProfile: options.sourceRgbProfile,
      options: { iccGray: options.iccGray ?? 'convert' },
      operand: true,
      cache,
      lookUp,
    });
  return {
    entries,
    valueOf: read => {
      const key = readKey(read);
      let value = found.get(key);
      if (value === undefined) {
        ({ value } = readValue(read, { resources: entries, lookUp, spaceOf, cache }));
        found.set(key, value);
      }
      return value;
    },
  };
};
