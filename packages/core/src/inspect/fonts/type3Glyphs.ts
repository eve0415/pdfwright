import type { ContentOperation } from '../../content/contentOperations.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { Type3Parts } from '../../font/fontModel.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { MemoryStreamBytes } from '../../object/streamBytes.ts';

import { readMeteredContent } from '../../content/contentOperations.ts';
import { inlineSpaceComponents } from '../../content/defaultColorSpace.ts';
import { forEachNameUse } from '../../content/nameUses.ts';
import { TakenCount } from '../../error/heldCount.ts';
import { unreadable } from '../../error/unreadable.ts';
import { decodedBytes } from '../../filter/readStream.ts';
import { dictionaryOf, latin1 } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';

const XOBJECT = pdfName('XObject').bytes;
const SUBTYPE = pdfName('Subtype').bytes;

/** What a Type 3 font's glyph procedures paint: only vector shapes, only images, both, or `unreadable` when a procedure cannot be read. */
export type Type3Glyphs = 'vector' | 'image' | 'mixed' | 'unreadable';

/** Classifies Type 3 glyph procedures by vector or image painting, counts procedures and d0 coloured glyphs under ISO 32000-1:2008, 9.6.5. */
export interface Type3Summary {
  readonly glyphs: Type3Glyphs;
  /** The entries of CharProcs. */
  readonly procedures: number;
  /** The procedures that begin with d0 and so set their own colours (ISO 32000-1:2008, 9.6.5). */
  readonly coloured: number;
}

/** A Type 3 font's glyph classification, and whether its procedures name resources at all. */
export interface Type3Reading extends Type3Summary {
  readonly namesResources: boolean;
  /** Whether the font has no resource dictionary, so that its names are looked up in the page's. */
  readonly inheritsPageResources: boolean;
}

interface Procedure {
  readonly kind: 'vector' | 'image' | 'unreadable';
  readonly coloured: boolean;
  readonly namesResources: boolean;
}

const UNREADABLE: Procedure = { kind: 'unreadable', coloured: false, namesResources: false };

// 8.9.5 and 8.9.7: an image XObject drawn by Do, or an inline image, paints an image.
const paintsImage = (document: DocumentInternals, operation: ContentOperation<MemoryStreamBytes>, resources: PdfDictionaryEntries | undefined): boolean => {
  if (operation.operator === 'BI') {
    return true;
  }
  const [name] = operation.operands;
  if (operation.operator !== 'Do' || name?.kind !== 'name') {
    return false;
  }
  const xObjects = dictionaryOf(document.objects.deref(resources?.get(XOBJECT)));
  const xObject = document.objects.deref(xObjects?.get(name.bytes));
  const subtype = xObject?.kind === 'stream' ? document.objects.deref(xObject.dictionary.get(SUBTYPE)) : undefined;
  return subtype?.kind === 'name' && latin1(subtype.bytes) === 'Image';
};

const readProcedure = (
  document: DocumentInternals,
  value: PdfDirectObject,
  resources: PdfDictionaryEntries | undefined,
  held: HeldCount | undefined,
): Procedure => {
  const stream = document.objects.deref(value);
  if (stream?.kind !== 'stream') {
    return UNREADABLE;
  }
  const data = decodedBytes(document, stream, currentMeter(), held);
  if (typeof data === 'string') {
    return UNREADABLE;
  }
  let image = false;
  let coloured = false;
  let names = 0;
  const countName = (): void => {
    names++;
  };
  let first = true;
  const components = inlineSpaceComponents(
    space => document.objects.deref(space),
    () => resources,
  );
  for (const operation of readMeteredContent(data, document.maxNesting, currentMeter(), held, components)) {
    // 9.6.5: a glyph description begins with d0, which sets its own colours, or d1.
    if (first) {
      coloured = operation.operator === 'd0';
    }
    first = false;
    image ||= paintsImage(document, operation, resources);
    forEachNameUse(operation.operator, operation.operands, operation.inlineImage, countName);
  }
  return { kind: image ? 'image' : 'vector', coloured, namesResources: names > 0 };
};

/**
 * Reads each glyph procedure of a Type 3 font (ISO 32000-1:2008, 9.6.5): a procedure that draws an image XObject or an inline image paints an image, any other paints vector shapes.
 * `held`, where given, takes the decoded data of each procedure, each buffer before it is allocated, and what reading it holds, its operands and the tables that find the ends of its inline images, until the procedure is read.
 * Names are looked up in the font's Resources, or in `pageResources` when the font has none, as Table 112 says: "the names shall be looked up in the resource dictionary of the page on which the font is used".
 */
export const readType3Glyphs = (
  document: DocumentInternals,
  type3: Type3Parts,
  pageResources: PdfDictionaryEntries | undefined,
  held?: HeldCount,
): Type3Reading => {
  let own: PdfObject | undefined;
  try {
    own = document.objects.deref(type3.resources);
  } catch (error: unknown) {
    // A Resources entry that cannot be read is no resource dictionary; content interpretation then takes the page's, and so does this reading.
    if (!unreadable(error)) {
      throw error;
    }
  }
  // 7.3.7: a null value is an absent entry; a value that is not a dictionary gives no resources either, and content interpretation takes the page's.
  const inheritsPageResources = dictionaryOf(own) === undefined;
  const resources = inheritsPageResources ? pageResources : dictionaryOf(own);
  const kinds = new Set<Procedure['kind']>();
  let procedures = 0;
  let coloured = 0;
  let namesResources = false;
  for (const [, value] of type3.charProcs?.entries() ?? []) {
    procedures++;
    let procedure = UNREADABLE;
    const taken = held === undefined ? undefined : new TakenCount(held);
    try {
      procedure = readProcedure(document, value, resources, taken);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
    } finally {
      taken?.release(taken.bytes);
    }
    kinds.add(procedure.kind);
    if (procedure.coloured) {
      coloured++;
    }
    namesResources ||= procedure.namesResources;
  }
  let glyphs: Type3Glyphs = 'vector';
  if (kinds.has('unreadable')) {
    glyphs = 'unreadable';
  } else if (kinds.has('image')) {
    glyphs = kinds.has('vector') ? 'mixed' : 'image';
  }
  return { glyphs, procedures, coloured, namesResources, inheritsPageResources };
};
