import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { ParseError } from '../error/parseError.ts';
import { nameIs } from '../object/nameBytes.ts';
import { pdfName } from '../object/pdfObject.ts';

const ROOT = pdfName('Root').bytes;
const ACRO_FORM = pdfName('AcroForm').bytes;
const SIG_FLAGS = pdfName('SigFlags').bytes;
const PERMS = pdfName('Perms').bytes;
const FIELDS = pdfName('Fields').bytes;
const KIDS = pdfName('Kids').bytes;
const FT = pdfName('FT').bytes;
const V = pdfName('V').bytes;

/** Why a full rewrite could invalidate signatures in a document. */
export type SignatureProtection = 'signatures-exist' | 'append-only' | 'permissions' | 'unreadable-flags';

const readOrUndefined = (read: () => PdfObject | undefined): PdfObject | undefined => {
  try {
    return read();
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return undefined;
    }
    throw error;
  }
};

// 12.7.2: the SigFlags value "is an unsigned 32-bit integer containing flags".
const MAX_FLAG_WORD = 0xff_ff_ff_ff;

type Dereference = (value: PdfDirectObject | undefined) => PdfObject | undefined;

// Table 218, SigFlags: "(Optional; PDF 1.3) A set of flags specifying various document-level characteristics related to signature fields"; an integral real is read as its integer, and any other value, one outside the unsigned 32-bit range, or one that cannot be parsed, as unknown.
const sigFlags = (deref: Dereference, acroForm: PdfDirectObject | undefined): number | 'unknown' | undefined => {
  try {
    const form = deref(acroForm);
    const flags = form?.kind === 'dictionary' ? deref(form.entries.get(SIG_FLAGS)) : undefined;
    if (flags === undefined || flags.kind === 'null') {
      return undefined;
    }
    const value = flags.kind === 'integer' || flags.kind === 'real' ? flags.value : undefined;
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_FLAG_WORD ? value : 'unknown';
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return 'unknown';
    }
    throw error;
  }
};

const populatedSignatureField = (deref: Dereference, acroForm: PdfDirectObject | undefined): boolean => {
  // ISO 32000-1:2008, 12.7.3.1, Table 220 makes FT and V inheritable. 12.7.4.5 gives a signature field FT Sig and its V the signature dictionary.
  try {
    const form = deref(acroForm);
    const fields = form?.kind === 'dictionary' ? deref(form.entries.get(FIELDS)) : undefined;
    if (fields?.kind !== 'array') {
      return false;
    }
    const pending: Array<{ value: PdfDirectObject; signature: boolean; inheritedValue: PdfObject | undefined }> = fields.items.map(value => ({
      value,
      signature: false,
      inheritedValue: undefined,
    }));
    const visited = new Set<number>();
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (next.value.kind === 'reference') {
        if (visited.has(next.value.objectNumber)) {
          continue;
        }
        visited.add(next.value.objectNumber);
      }
      const field = deref(next.value);
      if (field?.kind !== 'dictionary') {
        continue;
      }
      const type = deref(field.entries.get(FT));
      const signature = type?.kind === 'name' ? nameIs(type.bytes, 'Sig') : next.signature;
      const value = deref(field.entries.get(V)) ?? next.inheritedValue;
      if (signature && value !== undefined && value.kind !== 'null') {
        return true;
      }
      const kids = deref(field.entries.get(KIDS));
      if (kids?.kind === 'array') {
        for (const child of kids.items) {
          pending.push({ value: child, signature, inheritedValue: value });
        }
      }
    }
    return false;
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return true;
    }
    throw error;
  }
};

export const signatureEntries = (catalog: PdfDictionaryEntries): readonly [PdfDirectObject | undefined, PdfDirectObject | undefined] => [
  catalog.get(ACRO_FORM),
  catalog.get(PERMS),
];

/**
 * Whether signatures in the document could be invalidated by writing it in full rather than as an update: 'append-only' when the interactive form sets SigFlags bit 2, 'signatures-exist' when it sets bit 1 or has a populated signature field, 'unreadable-flags' when SigFlags is not an unsigned 32-bit integer (ISO 32000-1:2008, 12.7.2), negative values included, 'permissions' when the catalog has a permissions dictionary, else undefined.
 * ISO 32000-1:2008, Table 219, AppendOnly: "If set, the document contains signatures that may be invalidated if the file is saved (written) in a way that alters its previous contents, as opposed to an incremental update."
 * SignaturesExist: "If set, the document contains at least one signature field"; a full rewrite moves the bytes each signature covers, which the ByteRange entry of Table 252 (12.8.1) gives as "the exact byte range for the digest calculation", so that flag alone is protection too.
 * Table 28, Perms: "A permissions dictionary that shall specify user access permissions for the document"; its signatures (12.8.4) are treated the same way.
 * Flags that cannot be read fail safe, as protection.
 */
export const readSignatureProtection = (deref: Dereference, [acroForm, permissions]: ReturnType<typeof signatureEntries>): SignatureProtection | undefined => {
  const flags = sigFlags(deref, acroForm);
  if (flags === 'unknown') {
    return 'unreadable-flags';
  }
  // Table 219 numbers bits from 1 for the low-order bit, so AppendOnly is the value 2 and SignaturesExist the value 1.
  if (flags !== undefined && Math.floor(flags / 2) % 2 === 1) {
    return 'append-only';
  }
  if (flags !== undefined && flags % 2 === 1) {
    return 'signatures-exist';
  }
  if (readOrUndefined(() => deref(permissions))?.kind === 'dictionary') {
    return 'permissions';
  }
  return populatedSignatureField(deref, acroForm) ? 'signatures-exist' : undefined;
};

export const signatureProtection = ({ objects, structure }: Pick<DocumentInternals, 'objects' | 'structure'>): SignatureProtection | undefined => {
  const catalog = readOrUndefined(() => objects.deref(structure.trailer.get(ROOT)));
  return catalog?.kind === 'dictionary' ? readSignatureProtection(value => objects.deref(value), signatureEntries(catalog.entries)) : undefined;
};
