import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { FontIdentity } from './pdfDifference.ts';
import type { StoredBytes } from './valueGraph.ts';

import { hexText } from '../bytes/hexText.ts';
import { createMd5 } from '../hash/md5.ts';
import { streamMd5 } from '../hash/streamMd5.ts';
import { dictionaryOf, nameOf, numberOf, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems, operationMemo } from '../operation/itemWork.ts';

import { decodeForComparison } from './decodedStream.ts';
import { followReferences } from './followReferences.ts';
import { untilEdited } from './untilEdited.ts';

const SUBTYPE = pdfName('Subtype').bytes;
const BASE_FONT = pdfName('BaseFont').bytes;
const ENCODING = pdfName('Encoding').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;
const DESCRIPTOR = pdfName('FontDescriptor').bytes;
const DESCENDANTS = pdfName('DescendantFonts').bytes;
const PROGRAMS = [pdfName('FontFile').bytes, pdfName('FontFile2').bytes, pdfName('FontFile3').bytes];

const ascii = new TextEncoder();

// The digest of each encoding dictionary, which many fonts can share.
const encodingDigests = operationMemo<string>(digest => digest.length * 2);

/**
 * The fonts of one document, with each font's identity worked out once however many pages use it, until the document is edited.
 */
export class DocumentFonts {
  readonly document: DocumentInternals;
  private readonly storedBytes: StoredBytes;
  private readonly identities: () => Map<string, FontIdentity>;

  constructor(document: DocumentInternals, storedBytes: StoredBytes) {
    this.document = document;
    this.storedBytes = storedBytes;
    this.identities = untilEdited([document.objects], () => new Map<string, FontIdentity>());
  }

  private resolve(value: PdfDirectObject | undefined): PdfObject | undefined {
    return followReferences(this.document.objects, value);
  }

  // The embedded program's decoded bytes identify it; a program that cannot be decoded is identified by its raw bytes (ISO 32000-1:2008, 9.9, Table 126).
  private program(font: PdfDictionaryEntries): string {
    const descendant = this.resolve(font.get(DESCENDANTS));
    const first = descendant?.kind === 'array' ? dictionaryOf(this.resolve(descendant.items[0])) : undefined;
    const descriptor = dictionaryOf(this.resolve((first ?? font).get(DESCRIPTOR)));
    for (const key of PROGRAMS) {
      const stream = this.resolve(descriptor?.get(key));
      if (stream?.kind !== 'stream') {
        continue;
      }
      const decoded = decodeForComparison(this.document, stream);
      return hexText(streamMd5(decoded.ok ? decoded.bytes : stream.data));
    }
    return '';
  }

  // The digest of an encoding dictionary's BaseEncoding and Differences, the entries that say which glyph a character code selects (ISO 32000-1:2008, 9.6.6.1, Table 114), with the references to them and to the items of Differences followed. A value of a kind the table does not allow counts by its kind alone.
  private encodingDictionary(dictionary: PdfDictionaryEntries): string {
    const hash = createMd5();
    const add = (value: PdfObject | undefined): void => {
      const number = numberOf(value);
      if (number !== undefined) {
        hash.update(ascii.encode(`n${String(number)} `));
      } else if (value?.kind === 'name') {
        // Any number of items can refer to one long name.
        this.storedBytes.read(value.bytes.length);
        hash.update(ascii.encode(`/${String(value.bytes.length)} `)).update(value.bytes);
      } else {
        hash.update(ascii.encode(`${value?.kind ?? 'null'} `));
      }
    };
    add(this.resolve(dictionary.get(BASE_ENCODING)));
    const differences = this.resolve(dictionary.get(DIFFERENCES));
    if (differences?.kind === 'array') {
      chargeItems(differences.items.length);
      hash.update(ascii.encode('['));
      for (const item of differences.items) {
        add(this.resolve(item));
      }
    } else {
      add(differences);
    }
    return hexText(hash.digest());
  }

  // A predefined encoding or CMap by name; an encoding dictionary by what it maps, so that key order and object numbers do not matter; an embedded CMap by its decoded bytes (9.6.6, 9.7.5).
  private encoding(font: PdfDictionaryEntries): string {
    const encoding = this.resolve(font.get(ENCODING));
    if (encoding?.kind === 'stream') {
      const decoded = decodeForComparison(this.document, encoding);
      return hexText(streamMd5(decoded.ok ? decoded.bytes : encoding.data));
    }
    if (encoding?.kind === 'dictionary') {
      return encodingDigests(encoding, this.document.objects, () => this.encodingDictionary(encoding.entries));
    }
    return nameOf(encoding) ?? '';
  }

  /**
   * What gives the identity of each font read after this call.
   * An identity is kept with those given before the call, since an edit made after it may have come after the font was read.
   */
  reader(): (font: PdfDictionaryEntries, value: PdfDirectObject) => FontIdentity {
    const before = this.identities();
    return (font, value) => {
      const key = value.kind === 'reference' ? referenceKey(value) : undefined;
      const known = key === undefined ? undefined : this.identities().get(key);
      if (known !== undefined) {
        return known;
      }
      const identity: FontIdentity = {
        subtype: nameOf(this.resolve(font.get(SUBTYPE))) ?? '',
        baseFont: nameOf(this.resolve(font.get(BASE_FONT))) ?? '',
        encoding: this.encoding(font),
        program: this.program(font),
      };
      if (key !== undefined) {
        before.set(key, identity);
      }
      return identity;
    };
  }
}
