import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { InheritedCache } from '../../document/loadedPage.ts';
import type { PageEntry } from '../../document/pageTree.ts';
import type { PdfDirectObject } from '../../object/pdfObject.ts';
import type { FontVisit } from '../../resourceGraph/walkResources.ts';

import { internalsOf, withDocumentOperation } from '../../document/documentInternals.ts';
import { createInheritedCache, inherited } from '../../document/loadedPage.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { unreadable } from '../../error/unreadable.ts';
import { subsetTagOf } from '../../font/embed/fontNames.ts';
import { dictionaryOf, nameEquals } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { walkAcroFormResources, walkResources } from '../../resourceGraph/walkResources.ts';

const RESOURCES = pdfName('Resources').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const BASE_FONT = pdfName('BaseFont').bytes;
const FONT_DESCRIPTOR = pdfName('FontDescriptor').bytes;
const FONT_NAME = pdfName('FontName').bytes;

// What `read` gives, or undefined when an object it needs cannot be read.
const readable = <Value>(read: () => Value): Value | undefined => {
  try {
    return read();
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    return undefined;
  }
};

// The tag of the name `listFonts` reports for a font: its BaseFont, or for a Type 3 font the FontName of its descriptor when it has one.
const tagOf = ({ objects }: DocumentInternals, { dictionary }: FontVisit): string | undefined => {
  if (nameEquals(objects.deref(dictionary.get(SUBTYPE)), 'Type3')) {
    const descriptor = dictionaryOf(readable(() => objects.deref(dictionary.get(FONT_DESCRIPTOR))));
    const name = readable(() => objects.deref(descriptor?.get(FONT_NAME)));
    if (name?.kind === 'name') {
      return subsetTagOf(name);
    }
  }
  return subsetTagOf(objects.deref(dictionary.get(BASE_FONT)));
};

const resourcesOf = ({ objects }: DocumentInternals, page: PageEntry, cache: InheritedCache): PdfDirectObject | undefined =>
  readable(() => inherited(objects, page, { key: RESOURCES, cache })?.value);

/**
 * The subset tags of the fonts `listFonts` lists without reading content, which a font written into the document must not take (ISO 32000-1:2008, 9.6.4: "different subsets in the same PDF file shall have different tags").
 * It is one operation on the document. It reads the names of the fonts alone and keeps nothing else of them, so `LoadOptions.maxHeldBytes` does not bound it; a font whose name cannot be read has no tag.
 */
export const listSubsetTags = (document: LoadedDocument): ReadonlySet<string> =>
  withDocumentOperation(document, () => {
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new InvalidArgumentError('the document was not loaded by loadDocument');
    }
    const tags = new Set<string>();
    const font = (visit: FontVisit): void => {
      const tag = readable(() => tagOf(parts, visit));
      if (tag !== undefined) {
        tags.add(tag);
      }
    };
    const cache = createInheritedCache();
    for (const page of parts.pages) {
      walkResources(parts, page, { resources: resourcesOf(parts, page, cache), font });
    }
    walkAcroFormResources(parts, { resources: undefined, font });
    return tags;
  });
