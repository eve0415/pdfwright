import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';

import { isUnreadableObject } from '../document/unreadableObject.ts';
import { decodedData } from '../filter/readStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { utf16FromUtf8, utf8Marked } from '../metadata/documentInfo.ts';
import { cloneDirect, cloneDictionary, cloneObject } from '../object/cloneObject.ts';
import { latin1 } from '../object/objectValues.ts';
import { pdfName, pdfString } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

const key = (name: string): Uint8Array => pdfName(name).bytes;
const INFO = key('Info');
const F = key('F');
const N = key('N');
const R = key('R');
const V = key('V');
const FILTER = key('Filter');
const DECODE_PARMS = key('DecodeParms');
const DL = key('DL');

// The entries whose strings, those of an array included, ISO 32000-1:2008 and ISO 32000-2:2020 make text strings in every dictionary where they may start with the bytes 239, 187 and 191: any other string that does may be bytes, such as the lookup table of an Indexed space or a key of a name tree, and stays as it is. The Script of a requirement handler is a text string too, but stays because it names a key of a name tree.
const TEXT_KEYS: ReadonlySet<string> = new Set(
  [
    // Outline items, article threads and optional content configurations.
    ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer'],
    // Annotations, the targets that name them, and form fields.
    ['Contents', 'NM', 'A', 'M', 'Subj', 'State', 'StateModel', 'DS', 'CA', 'AC', 'OverlayText', 'MarkStyle', 'T', 'TU', 'TM', 'Opt', 'Fields'],
    // Optional content groups and the labels of their order, file specifications, signatures and what they require, and usage rights.
    ['Name', 'Order', 'UF', 'Desc', 'Reason', 'Location', 'ContactInfo', 'Reasons', 'LegalAttestation', 'Attestation', 'AppearanceFilter', 'Msg'],
    // The catalog, structure elements, their namespaces and their attributes.
    ['Lang', 'Alt', 'ActualText', 'E', 'Phoneme', 'NS', 'Summary', 'Short'],
    // Output intents and OPI dictionaries.
    ['OutputCondition', 'OutputConditionIdentifier', 'RegistryName', 'Info', 'ProfileName', 'Comments'],
    // Measure dictionaries and number formats.
    ['R', 'U', 'RT', 'RD', 'PS', 'SS'],
    // Media players, 3D artwork with its views and measurements, and rich media.
    ['TT', '3DA', '3DV', 'XN', 'IN', 'U3DPath', 'N1', 'N2', 'TRL', 'UT', 'S', 'Settings'],
  ].flat(),
);

// The entries that hold a text string or a text stream (ISO 32000-1:2008, 7.9.3).
const TEXT_STREAM_KEYS: ReadonlySet<string> = new Set(['JS', 'RC', 'RV', 'V', 'DV', 'FlashVars']);

// The entries that hold dictionaries of keys the file chooses, every string in which is text: collection items (ISO 32000-1:2008, 7.11.6), the subject names of signing certificates (12.7.4.5) and the metadata of document parts (ISO 32000-2:2020, 14.12.4).
const ALL_TEXT_KEYS: ReadonlySet<string> = new Set(['CI', 'SubjectDN', 'DPM']);

// What a place makes of the string, array or stream that stands there, or that a reference there names; each role is text wherever a lower one is.
const NOT_TEXT = 0;
// A string, or the strings of an array and of the arrays in it.
const TEXT = 1;
// The same, or the data of a stream.
const TEXT_OR_STREAM = 2;
// Strings, and every string of arrays and dictionaries.
const ALL_TEXT = 3;
type Role = typeof NOT_TEXT | typeof TEXT | typeof TEXT_OR_STREAM | typeof ALL_TEXT;

const entryRole = (name: string, entries: PdfDictionaryEntries): Role => {
  if (TEXT_KEYS.has(name)) {
    return TEXT;
  }
  if (TEXT_STREAM_KEYS.has(name)) {
    return TEXT_OR_STREAM;
  }
  if (ALL_TEXT_KEYS.has(name)) {
    return ALL_TEXT;
  }
  switch (name) {
    // The prefix of a page label is text; the destination of a target, which has R, and the parameters of a Windows launch, which has F, are byte strings (ISO 32000-1:2008, 12.4.2, 12.6.4.4 and 12.6.4.5).
    case 'P': {
      return entries.has(R) || entries.has(F) ? NOT_TEXT : TEXT;
    }
    // The name of a collection field, a user property, a rendition, a media clip or a 3D node is text; the embedded file of a target, which has R, is a byte string (12.3.5, 14.7.5.4, 13.2.3, 13.2.4, 13.6.4 and 12.6.4.4).
    case 'N': {
      return entries.has(R) ? NOT_TEXT : TEXT;
    }
    // The formatted value of a user property, which has N and V, is text; the file of a file specification is a byte string (14.7.5.4 and 7.11.2).
    case 'F': {
      return entries.has(N) && entries.has(V) ? TEXT : NOT_TEXT;
    }
    default: {
      return NOT_TEXT;
    }
  }
};

const higher = (a: Role, b: Role): Role => (a > b ? a : b);

type TextItem = Extract<PdfDirectObject, { kind: 'string' | 'reference' }>;
type Visit = (value: TextItem, role: Role, replace: (replacement: PdfDirectObject) => void) => void;

// Visits each string and reference that stands where text does inside `root`, without following references. `role` is what the strings directly inside `root` are, whatever entry they stand in.
const visitText = (root: PdfObject, role: Role, visit: Visit): void => {
  const work: Array<{ readonly value: PdfObject; readonly role: Role }> = [{ value: root, role }];
  const place = (item: PdfDirectObject, itemRole: Role, replace: (replacement: PdfDirectObject) => void): void => {
    if (item.kind === 'array') {
      work.push({ value: item, role: itemRole });
    } else if (item.kind === 'dictionary') {
      work.push({ value: item, role: itemRole === ALL_TEXT ? ALL_TEXT : NOT_TEXT });
    } else if (itemRole !== NOT_TEXT && (item.kind === 'string' || item.kind === 'reference')) {
      visit(item, itemRole, replace);
    }
  };
  for (let next = work.pop(); next !== undefined; next = work.pop()) {
    const { value, role: inside } = next;
    if (value.kind === 'array') {
      for (const [index, item] of value.items.entries()) {
        place(item, inside, replacement => {
          value.items[index] = replacement;
        });
      }
    } else if (value.kind === 'dictionary' || value.kind === 'stream') {
      const entries = value.kind === 'dictionary' ? value.entries : value.dictionary;
      for (const [name, item] of entries.entries()) {
        place(item, higher(inside, entryRole(latin1(name), entries)), replacement => {
          entries.set(name, replacement);
        });
      }
    }
  }
};

const utf16String = (bytes: Uint8Array): PdfDirectObject => pdfString(utf16FromUtf8(bytes), 'hex');

// The text stream `stream` in UTF-16BE, or undefined when it holds other text, its data is in another file or it cannot be decoded.
const utf16Stream = (internals: DocumentInternals, stream: Extract<PdfObject, { kind: 'stream' }>): PdfObject | undefined => {
  const data = stream.dictionary.has(F) ? '' : decodedData(internals, stream);
  if (typeof data === 'string' || !utf8Marked(data)) {
    return undefined;
  }
  // UTF-16BE takes at most twice the bytes, which are charged before they are allocated.
  currentMeter().charge(2 * data.length);
  const dictionary = cloneDictionary(stream.dictionary);
  dictionary.delete(DECODE_PARMS);
  dictionary.delete(DL);
  dictionary.set(FILTER, pdfName('FlateDecode'));
  return { kind: 'stream', dictionary, data: deflateZlib(utf16FromUtf8(data)) };
};

/**
 * Writes as UTF-16BE each text string and text stream of the reachable objects that is stored as UTF-8, which only PDF 2.0 has (ISO 32000-2:2020, 7.9.2.2), so that a file whose version becomes an earlier one still reads the same text there: each string of the document information dictionary, and in any other dictionary those of the entries that PDF defines as text, in the entry, in an array there or in an object that either names.
 * Text in the property lists of content streams, strings of any other entry, and text streams that cannot be decoded stay as they are.
 */
export const rewriteUtf8Text = (internals: DocumentInternals, reachable: ReadonlyMap<number, number>): void => {
  const { objects, structure } = internals;
  const info = objects.trailer(structure.trailer).get(INFO);
  // ISO 32000-1:2008, 14.3.3: each entry of the document information dictionary is text.
  const ownRole = (objectNumber: number): Role => (info?.kind === 'reference' && info.objectNumber === objectNumber ? TEXT : NOT_TEXT);
  const read = (objectNumber: number): PdfObject | undefined => {
    const generation = reachable.get(objectNumber);
    try {
      return generation === undefined ? undefined : objects.resolve(objectNumber, generation);
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      return undefined;
    }
  };
  // The highest role in which text places name each object.
  const named = new Map<number, Role>();
  // Whether the text places of `value` hold a UTF-8 string, and the objects that they name.
  const scan = (value: PdfObject, role: Role): { readonly marked: boolean; readonly names: ReadonlyArray<number> } => {
    let marked = false;
    const names: Array<number> = [];
    visitText(value, role, (item, itemRole) => {
      if (item.kind === 'string') {
        marked ||= utf8Marked(item.bytes);
      } else if (reachable.get(item.objectNumber) === item.generation) {
        named.set(item.objectNumber, higher(named.get(item.objectNumber) ?? NOT_TEXT, itemRole));
        names.push(item.objectNumber);
      }
    });
    return { marked, names };
  };
  // The objects with text places that hold a UTF-8 string, true, or only references, false.
  const holders = new Map<number, boolean>();
  // The arrays and UTF-8 strings that are objects of their own.
  const indirect = new Set<number>();
  for (const objectNumber of reachable.keys()) {
    const value = read(objectNumber);
    if (value !== undefined) {
      if (value.kind === 'array' || (value.kind === 'string' && utf8Marked(value.bytes))) {
        indirect.add(objectNumber);
      }
      const { marked, names } = scan(value, ownRole(objectNumber));
      if (marked || names.length > 0) {
        holders.set(objectNumber, marked);
      }
    }
  }
  // ISO 32000-1:2008, Table 15, Info: "shall be an indirect reference"; a direct one is part of no object.
  const directInfo = info?.kind === 'dictionary' ? info : undefined;
  if (directInfo !== undefined) {
    scan(directInfo, TEXT);
  }

  // The new object that text places name in place of each object that holds UTF-8 text: the object may also be named where its strings are bytes.
  const replacements = new Map<number, PdfReference>();
  // The arrays and dictionaries that hold such text or name an object that does, and those that name each object.
  const containers = new Set<number>();
  const namedBy = new Map<number, Array<number>>();
  const visited = new Map<number, Role>();
  const work = [...named.keys()];
  for (let objectNumber = work.pop(); objectNumber !== undefined; objectNumber = work.pop()) {
    const role = named.get(objectNumber) ?? NOT_TEXT;
    if (visited.get(objectNumber) === role || (role === TEXT && !indirect.has(objectNumber))) {
      continue;
    }
    visited.set(objectNumber, role);
    const value = read(objectNumber);
    if (value?.kind === 'array' || (value?.kind === 'dictionary' && role === ALL_TEXT)) {
      const { marked, names } = scan(value, role);
      for (const name of names) {
        work.push(name);
        const holding = namedBy.get(name);
        if (holding === undefined) {
          namedBy.set(name, [objectNumber]);
        } else {
          holding.push(objectNumber);
        }
      }
      if (marked) {
        containers.add(objectNumber);
      }
    } else if (!replacements.has(objectNumber)) {
      let text: PdfObject | undefined;
      if (value?.kind === 'string' && utf8Marked(value.bytes)) {
        text = utf16String(value.bytes);
      } else if (value?.kind === 'stream' && role === TEXT_OR_STREAM) {
        text = utf16Stream(internals, value);
      }
      if (text !== undefined) {
        replacements.set(objectNumber, objects.add(text));
      }
    }
  }
  const changed = [...replacements.keys(), ...containers];
  for (let objectNumber = changed.pop(); objectNumber !== undefined; objectNumber = changed.pop()) {
    for (const container of namedBy.get(objectNumber) ?? []) {
      if (!containers.has(container)) {
        containers.add(container);
        changed.push(container);
      }
    }
  }
  // Containers can name each other, so each has its new object before any is filled.
  for (const objectNumber of containers) {
    replacements.set(objectNumber, objects.add({ kind: 'null' }));
  }

  const replacementOf = (item: TextItem): PdfReference | undefined =>
    item.kind === 'reference' && reachable.get(item.objectNumber) === item.generation ? replacements.get(item.objectNumber) : undefined;
  const needsRewrite = (value: PdfObject, role: Role): boolean => {
    let found = false;
    visitText(value, role, item => {
      found ||= (item.kind === 'string' && utf8Marked(item.bytes)) || replacementOf(item) !== undefined;
    });
    return found;
  };
  const rewrite: Visit = (item, _role, replace) => {
    const replacement = item.kind === 'string' && utf8Marked(item.bytes) ? utf16String(item.bytes) : replacementOf(item);
    if (replacement !== undefined) {
      replace(replacement);
    }
  };
  for (const objectNumber of containers) {
    const value = read(objectNumber);
    const reference = replacements.get(objectNumber);
    if (value !== undefined && reference !== undefined) {
      const copy = cloneObject(value);
      visitText(copy, visited.get(objectNumber) ?? NOT_TEXT, rewrite);
      objects.set(reference, copy);
    }
  }
  for (const [objectNumber, marked] of holders) {
    const value = marked || replacements.size > 0 ? read(objectNumber) : undefined;
    const generation = reachable.get(objectNumber);
    if (value === undefined || generation === undefined || !needsRewrite(value, ownRole(objectNumber))) {
      continue;
    }
    const copy = cloneObject(value);
    visitText(copy, ownRole(objectNumber), rewrite);
    const reference: PdfReference = { kind: 'reference', objectNumber, generation };
    // Setting an image that is generated at the save would drop what generates it.
    const produce = objects.producedStreams.get(objectNumber);
    if (produce !== undefined && copy.kind === 'stream') {
      objects.setProduced(reference, copy.dictionary, produce);
    } else {
      objects.set(reference, copy);
    }
  }
  if (directInfo !== undefined && needsRewrite(directInfo, TEXT)) {
    const copy = cloneDirect(directInfo);
    visitText(copy, TEXT, rewrite);
    objects.setTrailerEntry(INFO, copy);
  }
};
