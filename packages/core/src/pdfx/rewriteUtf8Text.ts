import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';

import { isUnreadableObject } from '../document/unreadableObject.ts';
import { utf16FromUtf8, utf8Marked } from '../metadata/documentInfo.ts';
import { cloneDirect, cloneObject } from '../object/cloneObject.ts';
import { latin1 } from '../object/objectValues.ts';
import { pdfName, pdfString } from '../object/pdfObject.ts';

const INFO = pdfName('Info').bytes;

// The entries whose string, or whose array's strings, ISO 32000-1:2008 and ISO 32000-2:2020 make text strings in every dictionary that has one: any other string that starts with the bytes 239, 187 and 191 may be bytes, such as the lookup table of an Indexed space or a key of a name tree, and stays as it is.
const TEXT_KEYS: ReadonlySet<string> = new Set(
  [
    // Outline items, article threads and optional content configurations.
    ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer'],
    // Annotations and form fields.
    ['Contents', 'Subj', 'RC', 'CA', 'AC', 'OverlayText', 'T', 'TU', 'TM', 'V', 'DV', 'Opt', 'JS'],
    // Optional content groups and the labels of their order, page labels, file specifications and signatures.
    ['Name', 'Order', 'P', 'UF', 'Desc', 'Reason', 'Location', 'ContactInfo'],
    // The catalog and structure elements.
    ['Lang', 'Alt', 'ActualText', 'E'],
    // Output intents.
    ['OutputCondition', 'OutputConditionIdentifier', 'RegistryName', 'Info'],
  ].flat(),
);

type Visit = (value: PdfDirectObject, replace: (replacement: PdfDirectObject) => void) => void;

// Visits each value that stands where a text string does inside `root`, without following references. In a document information dictionary that is each of its entries (ISO 32000-1:2008, 14.3.3).
const visitText = (root: PdfObject, isInfo: boolean, visit: Visit): void => {
  // Whether the values directly inside the container are text.
  const work: Array<{ readonly value: PdfObject; readonly text: boolean }> = [{ value: root, text: isInfo }];
  for (let next = work.pop(); next !== undefined; next = work.pop()) {
    const { value, text } = next;
    if (value.kind === 'array') {
      for (const [index, item] of value.items.entries()) {
        if (text) {
          visit(item, replacement => {
            value.items[index] = replacement;
          });
        }
        work.push({ value: item, text: text && item.kind === 'array' });
      }
    } else if (value.kind === 'dictionary' || value.kind === 'stream') {
      const entries = value.kind === 'dictionary' ? value.entries : value.dictionary;
      for (const [name, item] of entries.entries()) {
        const isText = text || TEXT_KEYS.has(latin1(name));
        if (isText) {
          visit(item, replacement => {
            entries.set(name, replacement);
          });
        }
        work.push({ value: item, text: isText && item.kind === 'array' });
      }
    }
  }
};

/**
 * Writes as UTF-16BE each text string of the reachable objects that is stored as UTF-8, which only PDF 2.0 has (ISO 32000-2:2020, 7.9.2.2), so that a file whose version becomes an earlier one still reads the same text there: each string of the document information dictionary, and those of the entries `TEXT_KEYS` lists in any other dictionary.
 * Text in the property lists of content streams, and strings of any other entry, stay as they are.
 */
export const rewriteUtf8Text = (internals: DocumentInternals, reachable: ReadonlyMap<number, number>): void => {
  const { objects, structure } = internals;
  // Each object that is itself a UTF-8 string, by number, with the new object that text entries name in its place: the string may also be named where it stands for bytes.
  const indirect = new Map<number, PdfReference | undefined>();
  const converted = (value: PdfDirectObject): PdfDirectObject | undefined => {
    if (value.kind === 'string' && utf8Marked(value.bytes)) {
      return pdfString(utf16FromUtf8(value.bytes), 'hex');
    }
    if (value.kind !== 'reference' || !indirect.has(value.objectNumber) || reachable.get(value.objectNumber) !== value.generation) {
      return undefined;
    }
    let reference = indirect.get(value.objectNumber);
    if (reference === undefined) {
      const string = objects.resolve(value.objectNumber, value.generation);
      if (string.kind !== 'string') {
        return undefined;
      }
      reference = objects.add(pdfString(utf16FromUtf8(string.bytes), 'hex'));
      indirect.set(value.objectNumber, reference);
    }
    return reference;
  };
  const needsRewrite = (value: PdfObject, isInfo: boolean): boolean => {
    let found = false;
    visitText(value, isInfo, item => {
      found ||= (item.kind === 'string' && utf8Marked(item.bytes)) || (item.kind === 'reference' && indirect.has(item.objectNumber));
    });
    return found;
  };
  const rewrite: Visit = (value, replace) => {
    const replacement = converted(value);
    if (replacement !== undefined) {
      replace(replacement);
    }
  };
  const info = objects.trailer(structure.trailer).get(INFO);
  const pass = (): void => {
    for (const [objectNumber, generation] of reachable) {
      let value: PdfObject;
      try {
        value = objects.resolve(objectNumber, generation);
      } catch (error: unknown) {
        if (!isUnreadableObject(error)) {
          throw error;
        }
        continue;
      }
      if (value.kind === 'string' && utf8Marked(value.bytes) && !indirect.has(objectNumber)) {
        indirect.set(objectNumber, undefined);
      }
      const isInfo = info?.kind === 'reference' && info.objectNumber === objectNumber;
      if (needsRewrite(value, isInfo)) {
        const copy = cloneObject(value);
        visitText(copy, isInfo, rewrite);
        const reference: PdfReference = { kind: 'reference', objectNumber, generation };
        // Setting an image that is generated at the save would drop what generates it.
        const produce = objects.producedStreams.get(objectNumber);
        if (produce !== undefined && copy.kind === 'stream') {
          objects.setProduced(reference, copy.dictionary, produce);
        } else {
          objects.set(reference, copy);
        }
      }
    }
  };
  pass();
  if (indirect.size > 0) {
    // The first pass rewrote an object that names one of them only if it met the string before that object.
    pass();
  }
  // ISO 32000-1:2008, Table 15, Info: "shall be an indirect reference"; a direct one is part of no object.
  if (info?.kind === 'dictionary' && needsRewrite(info, true)) {
    const copy = cloneDirect(info);
    visitText(copy, true, rewrite);
    objects.setTrailerEntry(INFO, copy);
  }
};
