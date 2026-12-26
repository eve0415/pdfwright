import type { SpaceComponents } from '../../content/inlineImageData.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { Type3Parts } from '../../font/fontModel.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';

import { readMeteredContent } from '../../content/contentOperations.ts';
import { inlineSpaceComponents } from '../../content/defaultColorSpace.ts';
import { forEachNameUse } from '../../content/nameUses.ts';
import { SpaceReadings } from '../../content/spaceReadings.ts';
import { TakenCount } from '../../error/heldCount.ts';
import { unreadable } from '../../error/unreadable.ts';
import { decodedBytes } from '../../filter/readStream.ts';
import { dictionaryOf, latin1, nameEquals } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { chargeItems } from '../../operation/itemWork.ts';
import { currentMeter } from '../../operation/operation.ts';

const XOBJECT = pdfName('XObject').bytes;
const SUBTYPE = pdfName('Subtype').bytes;

/**
 * What a Type 3 font's glyph procedures paint: only vector shapes, only images, both, or `unreadable` when a procedure cannot be read.
 * The procedures of a font without Resources look names up in those of the page that uses it (ISO 32000-1:2008, 9.6.5, Table 112): one paints an image where it does with those of any page that reaches the font, and cannot be read where it can be with none of them.
 */
export type Type3Glyphs = 'vector' | 'image' | 'mixed' | 'unreadable';

/** Classifies Type 3 glyph procedures by vector or image painting, counts procedures and d0 coloured glyphs under ISO 32000-1:2008, 9.6.5. */
export interface Type3Summary {
  readonly glyphs: Type3Glyphs;
  /** The entries of CharProcs. */
  readonly procedures: number;
  /** The procedures that begin with d0 and so set their own colours (ISO 32000-1:2008, 9.6.5). */
  readonly coloured: number;
}

/** What a glyph procedure that can be read holds. */
interface ProcedureContent {
  readonly coloured: boolean;
  readonly inlineImage: boolean;
  /** The names that its Do operators select, by their text. */
  readonly drawn: ReadonlyMap<string, Uint8Array>;
  readonly namesResources: boolean;
}

/** A glyph procedure, and what the resources it was read with so far tell of it. */
interface Procedure {
  readonly value: PdfDirectObject;
  /** Undefined for a reading that failed. */
  readonly readings: SpaceReadings<ProcedureContent | undefined>;
  /** What it holds as the first resources that could read it have it. */
  content: ProcedureContent | undefined;
  /** Whether some reading selects an XObject. */
  draws: boolean;
  /** Whether it paints an image with some resources: an inline image, or an image XObject drawn by Do (8.9.5 and 8.9.7). */
  image: boolean;
}

// What each reading of a procedure that other resources can tell more of counts, and each name it draws beside its text and bytes. Measured on Node 26, a procedure held 675 bytes with one reading that failed and 1,161 with one that draws one name, and about 500 more for each further such reading.
const OPEN_READING_HELD_BYTES = 1024;
const DRAWN_NAME_HELD_BYTES = 192;

const contentOf = (
  document: DocumentInternals,
  value: PdfDirectObject,
  components: SpaceComponents,
  held: HeldCount | undefined,
): ProcedureContent | undefined => {
  const taken = held === undefined ? undefined : new TakenCount(held);
  try {
    const stream = document.objects.deref(value);
    const data = stream?.kind === 'stream' ? decodedBytes(document, stream, currentMeter(), taken) : 'not a stream';
    if (typeof data === 'string') {
      return undefined;
    }
    const drawn = new Map<string, Uint8Array>();
    let inlineImage = false;
    let coloured = false;
    let names = 0;
    const countName = (): void => {
      names++;
    };
    let first = true;
    for (const operation of readMeteredContent(data, document.maxNesting, currentMeter(), taken, components)) {
      const { operator, operands } = operation;
      // 9.6.5: a glyph description begins with d0, which sets its own colours, or d1.
      if (first) {
        coloured = operator === 'd0';
      }
      first = false;
      inlineImage ||= operator === 'BI';
      const [name] = operands;
      if (operator === 'Do' && name?.kind === 'name') {
        drawn.set(latin1(name.bytes), name.bytes);
      }
      forEachNameUse(operator, operands, operation.inlineImage, countName);
    }
    return { coloured, inlineImage, drawn, namesResources: names > 0 };
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    return undefined;
  } finally {
    taken?.release(taken.bytes);
  }
};

// Whether a name that Do selects is that of an image XObject; throws for an object that cannot be read.
const drawsImage = ({ objects }: DocumentInternals, { drawn }: ProcedureContent, resources: PdfDictionaryEntries | undefined): boolean => {
  if (drawn.size === 0) {
    return false;
  }
  chargeItems(drawn.size);
  const xObjects = dictionaryOf(objects.deref(resources?.get(XOBJECT)));
  return Array.from(drawn.values()).some(name => {
    const xObject = objects.deref(xObjects?.get(name));
    return xObject?.kind === 'stream' && nameEquals(objects.deref(xObject.dictionary.get(SUBTYPE)), 'Image');
  });
};

const kindOf = ({ content, image }: Procedure): Exclude<Type3Glyphs, 'mixed'> => {
  if (content === undefined) {
    return 'unreadable';
  }
  return image ? 'image' : 'vector';
};

/** The counts that reading glyph procedures takes what it holds through: `procedures` the decoded data of each, each buffer before it is allocated, and its operands and the tables that find the ends of its inline images, until it is read; and `inventory` what is kept to look at one again. */
interface GlyphsHeld {
  readonly procedures: HeldCount;
  readonly inventory: HeldCount;
}

/**
 * The glyph procedures of a Type 3 font (ISO 32000-1:2008, 9.6.5): one that draws an image XObject or an inline image paints an image, any other paints vector shapes.
 * Names are looked up in the font's Resources, or in those of the page when the font has none, as Table 112 says: "the names shall be looked up in the resource dictionary of the page on which the font is used". The size they give a space decides where the data of an inline image that names it ends (8.9.7), so a procedure of such a font is looked at with the resources of each page that reaches the font for as long as one can tell more of it.
 */
export class Type3Procedures {
  private readonly document: DocumentInternals;
  private readonly held: GlyphsHeld | undefined;
  private readonly counted: { glyphs: Type3Glyphs; procedures: number; coloured: number } = { glyphs: 'vector', procedures: 0, coloured: 0 };
  /** The procedures of the font, or none once no other resources can tell more of any. */
  private procedures: ReadonlyArray<Procedure>;
  /** Whether the font has no resource dictionary, so that its names are looked up in the page's. */
  readonly inheritsPageResources: boolean;
  /** Whether its procedures name resources at all. */
  readonly namesResources: boolean;

  constructor(document: DocumentInternals, type3: Type3Parts, pageResources: PdfDictionaryEntries | undefined, held?: GlyphsHeld) {
    this.document = document;
    this.held = held;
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
    const resources = dictionaryOf(own);
    this.inheritsPageResources = resources === undefined;
    this.procedures = Array.from(type3.charProcs?.entries() ?? [], ([, value]) => {
      const procedure: Procedure = { value, readings: new SpaceReadings(), content: undefined, draws: false, image: false };
      this.look(procedure, resources ?? pageResources);
      return procedure;
    });
    // One that cannot be read with the size that a space it names is given names that space.
    this.namesResources = this.procedures.some(({ content, readings }) => content?.namesResources ?? readings.dependent);
    this.counted.procedures = this.procedures.length;
    this.count();
  }

  /** What the resources looked at so far tell of the procedures; the object changes as more are. */
  get summary(): Type3Summary {
    return this.counted;
  }

  /** Looks at the procedures with the resources of another page that reaches the font, asked for only where they can tell more. */
  lookWith(pageResources: () => PdfDictionaryEntries | undefined): void {
    if (this.procedures.length === 0) {
      return;
    }
    chargeItems(this.procedures.length);
    const resources = pageResources();
    for (const procedure of this.procedures) {
      if (this.isOpen(procedure)) {
        this.look(procedure, resources);
      }
    }
    this.count();
  }

  // Whether other resources can tell more: that the procedure can be read after all, or that what it draws is an image.
  private isOpen({ readings, content, draws, image }: Procedure): boolean {
    return this.inheritsPageResources && (content === undefined || !image) && (readings.dependent || draws);
  }

  private look(procedure: Procedure, resources: PdfDictionaryEntries | undefined): void {
    const { readings, value } = procedure;
    const components = inlineSpaceComponents(
      space => this.document.objects.deref(space),
      () => resources,
    );
    const kept = readings.kept(components);
    const content = kept === undefined ? readings.read(components, each => contentOf(this.document, value, each, this.held?.procedures)) : kept.value;
    if (content !== undefined) {
      procedure.draws ||= content.drawn.size > 0;
      try {
        procedure.image ||= content.inlineImage || drawsImage(this.document, content, resources);
        procedure.content ??= content;
      } catch (error: unknown) {
        // An XObject that cannot be read keeps the procedure from being read with these resources.
        if (!unreadable(error)) {
          throw error;
        }
      }
    }
    if (kept === undefined && this.isOpen(procedure)) {
      const names = Array.from(content?.drawn.keys() ?? []).reduce((sum, name) => sum + DRAWN_NAME_HELD_BYTES + 3 * name.length, 0);
      this.held?.inventory.reserve(OPEN_READING_HELD_BYTES + names);
    }
  }

  private count(): void {
    const kinds = new Set(this.procedures.map(kindOf));
    this.counted.coloured = this.procedures.filter(({ content }) => content?.coloured === true).length;
    if (kinds.has('unreadable')) {
      this.counted.glyphs = 'unreadable';
    } else if (kinds.has('image')) {
      this.counted.glyphs = kinds.has('vector') ? 'mixed' : 'image';
    } else {
      this.counted.glyphs = 'vector';
    }
    if (!this.procedures.some(procedure => this.isOpen(procedure))) {
      this.procedures = [];
    }
  }
}
