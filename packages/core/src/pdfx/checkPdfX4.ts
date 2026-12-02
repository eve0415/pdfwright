import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { DocumentMetadata } from '../metadata/readMetadata.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { PdfX4RuleId, RuleAuthority } from './pdfX4Rules.ts';

import { readContentByteSpans } from '../content/contentOperations.ts';
import { pageContent } from '../content/pageContent.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { documentVersion } from '../document/documentVersion.ts';
import { mustPropagate } from '../document/operation.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { PdfwrightError } from '../error/pdfwrightError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { decodedBytes, decodedData } from '../font/fontValues.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { readTextString } from '../metadata/documentInfo.ts';
import { PDFX_ID_NAMESPACE, PDF_NAMESPACE, XMP_MM_NAMESPACE } from '../metadata/mapping.ts';
import { readMetadata } from '../metadata/readMetadata.ts';
import { pdfName } from '../object/pdfObject.ts';
import { reachableObjects } from '../resourceGraph/reachableObjects.ts';

import { pdfX4Rules } from './pdfX4Rules.ts';
import { registeredPrintingConditions } from './printingConditions.ts';

export { pdfX4Rules } from './pdfX4Rules.ts';
export type { PdfX4Rule, PdfX4RuleId, RuleAuthority } from './pdfX4Rules.ts';

/** One PDF/X-4 structural check with its rule, authority, source, status, and location; unchecked requirements remain `not-checked` under ISO 15930-7:2010, clause 6. */
export interface PdfX4Finding {
  readonly rule: PdfX4RuleId;
  readonly authority: RuleAuthority;
  readonly source: string;
  readonly status: 'violation' | 'passed' | 'not-checked';
  readonly location?: string | undefined;
  readonly detail: string;
}

/** Structural PDF/X-4 findings and a summary of violations found by those checks; it does not assert full conformance under ISO 15930-7:2010, clause 6. */
export interface PdfX4Report {
  readonly findings: ReadonlyArray<PdfX4Finding>;
  readonly summary: 'no-violation-found-by-these-rules' | 'violations-found';
}

type Outcome = Pick<PdfX4Finding, 'status' | 'detail' | 'location'>;
type Check = (context: Context) => Outcome;

interface Context {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly catalog: PdfDictionaryEntries;
  readonly metadata: DocumentMetadata;
  readonly reachable: ReadonlyMap<number, number>;
  readonly unreadable: number;
  /** The PDF version the document conforms to, which decides how its text strings are decoded. */
  readonly version: number;
}

const key = (name: string): Uint8Array => pdfName(name).bytes;
const nameOf = (value: PdfObject | undefined): string | undefined => (value?.kind === 'name' ? new TextDecoder('latin1').decode(value.bytes) : undefined);
const textOf = (value: PdfObject | undefined, version: number): string | undefined =>
  value?.kind === 'string' ? readTextString(value.bytes, version).text : undefined;
const passed = (detail: string): Outcome => ({ status: 'passed', detail });
const violation = (detail: string, location?: string): Outcome => ({ status: 'violation', detail, location });
const unchecked = (detail: string): Outcome => ({ status: 'not-checked', detail });
const needsClause = (clause: string): Outcome => unchecked(`ISO 15930-7:2010, ${clause} sets this requirement, and this rule does not check it`);

const xmpText = (metadata: DocumentMetadata, namespace: string, localName: string): string | undefined => {
  const { xmp } = metadata;
  if (xmp === undefined || !('packet' in xmp)) {
    return undefined;
  }
  const matches = xmp.packet.properties.filter(property => property.namespace === namespace && property.localName === localName);
  const value = matches.length === 1 ? matches[0]?.value : undefined;
  return value?.kind === 'text' ? value.text : undefined;
};

const entriesOf = (context: Context, value: PdfDirectObject | undefined): PdfDictionaryEntries | undefined => {
  const resolved = context.internals.objects.deref(value);
  if (resolved?.kind === 'dictionary') {
    return resolved.entries;
  }
  return resolved?.kind === 'stream' ? resolved.dictionary : undefined;
};
// ISO 32000-1:2008, 7.3.10: an indirect reference may stand wherever a direct object may appear.
const resolvedName = (context: Context, value: PdfDirectObject | undefined): string | undefined => nameOf(context.internals.objects.deref(value));
const resolvedText = (context: Context, entries: PdfDictionaryEntries, name: string): string | undefined => {
  const stored = entries.get(key(name));
  return textOf(context.internals.objects.deref(stored), context.version);
};

const outputIntent = (context: Context): PdfDictionaryEntries | undefined => {
  const value = context.internals.objects.deref(context.catalog.get(key('OutputIntents')));
  if (value?.kind !== 'array') {
    return undefined;
  }
  for (const item of value.items) {
    const entries = entriesOf(context, item);
    const subtype = context.internals.objects.deref(entries?.get(key('S')));
    if (nameOf(subtype) === 'GTS_PDFX') {
      return entries;
    }
  }
  return undefined;
};

const checkIntentEntries: Check = context => {
  const intent = outputIntent(context);
  if (intent === undefined) {
    return unchecked('ISO 15930-7:2010 sets output-intent requirements, and this rule cannot check them because no GTS_PDFX intent is present');
  }
  const identifier = resolvedText(context, intent, 'OutputConditionIdentifier');
  if (identifier === undefined || identifier.length === 0) {
    return violation('OutputConditionIdentifier is missing or not a text string');
  }
  const registered = registeredPrintingConditions.some(condition => condition.identifier === identifier);
  const info = resolvedText(context, intent, 'Info');
  if (!registered && (info === undefined || info.length === 0)) {
    return violation('an unregistered output condition needs Info');
  }
  const registry = resolvedText(context, intent, 'RegistryName');
  if (registered && registry === undefined) {
    return passed('required entries are present; CGATS Application Notes (2006), 3.3 recommends RegistryName for this registered identifier');
  }
  return passed('required output intent entries are present');
};

const checkProfile: Check = context => {
  const intent = outputIntent(context);
  if (intent === undefined) {
    return unchecked('ISO 15930-7:2010 sets output-intent requirements, and this rule cannot check them because no GTS_PDFX intent is present');
  }
  let bytes: Uint8Array | string;
  try {
    const value = context.internals.objects.deref(intent.get(key('DestOutputProfile')));
    if (value?.kind !== 'stream') {
      return violation('DestOutputProfile is not an embedded ICC stream');
    }
    bytes = decodedData(context.internals, value);
  } catch (error: unknown) {
    if (!isUnreadableObject(error)) {
      throw error;
    }
    return unchecked('DestOutputProfile could not be read');
  }
  if (typeof bytes === 'string') {
    return violation(`DestOutputProfile could not be decoded: ${bytes}`);
  }
  try {
    const profile = parseIccProfile(bytes);
    const space = profile.header.colorSpace;
    if (space !== 'Gray' && space !== 'RGB' && space !== 'CMYK') {
      const label = typeof space === 'string' ? space : `${String(space.colorants)}-colorant`;
      return violation(`output profile colour space ${label} was not expected`);
    }
    if (profile.pcsToDevice[0] === undefined && profile.pcsToDevice[1] === undefined && profile.pcsToDevice[2] === undefined) {
      return violation('output profile has no BToA transform');
    }
    const identifier = resolvedText(context, intent, 'OutputConditionIdentifier');
    const registered = registeredPrintingConditions.some(condition => condition.identifier === identifier);
    if (!registered && profile.deviceToPcs[1] === undefined) {
      return unchecked(
        'CGATS 3.3 calls for AtoB1 on unregistered conditions in PDF/X-1a; ISO 15930-7:2010, 6.4 sets the PDF/X-4 requirement, and this rule does not check it',
      );
    }
    if (profile.header.profileClass !== 'output') {
      return unchecked('the profile is not output class; ISO 15930-7:2010, 6.4 sets the applicable profile-class requirement, and this rule does not check it');
    }
    return passed('an embedded ICC profile with an output transform was parsed');
  } catch (error: unknown) {
    // The operation's budget running out ends the check rather than leaving one rule unchecked.
    if (mustPropagate(error)) {
      throw error;
    }
    if (error instanceof ResourceLimitError) {
      return unchecked(
        `ISO 15930-7:2010 sets output-profile requirements, and this rule cannot check them because the profile exceeds the 24 MiB parsing limit: ${error.message}`,
      );
    }
    if (error instanceof PdfwrightError) {
      return violation(`output ICC profile is invalid or unsupported: ${error.message}`);
    }
    throw error;
  }
};

const within = (inner: ReadonlyArray<number>, outer: ReadonlyArray<number>): boolean =>
  (inner[0] ?? 0) >= (outer[0] ?? 0) && (inner[1] ?? 0) >= (outer[1] ?? 0) && (inner[2] ?? 0) <= (outer[2] ?? 0) && (inner[3] ?? 0) <= (outer[3] ?? 0);

const checkBoxes: Check = context => {
  for (let index = 0; index < context.document.pageCount; index++) {
    const boxes = context.document.page(index).boxes();
    const print = boxes.TrimBox.explicit ? boxes.TrimBox : boxes.ArtBox;
    if (boxes.TrimBox.explicit === boxes.ArtBox.explicit) {
      return violation('page needs either TrimBox or ArtBox, but not both', `page ${String(index)}`);
    }
    if (!within(print.rect, boxes.MediaBox.rect)) {
      return violation('print-area box extends beyond MediaBox', `page ${String(index)}`);
    }
    if (boxes.BleedBox.explicit && !within(print.rect, boxes.BleedBox.rect)) {
      return violation('print-area box extends beyond BleedBox', `page ${String(index)}`);
    }
    if (boxes.CropBox.explicit && !within(print.rect, boxes.CropBox.rect)) {
      return violation('print-area box extends beyond CropBox', `page ${String(index)}`);
    }
  }
  return passed('each page has one print-area box inside its media, bleed and crop boxes');
};

const visitAll = (context: Context, predicate: (value: PdfObject) => boolean): boolean => {
  const work: Array<PdfObject> = [];
  for (const [number, generation] of context.reachable) {
    work.push(context.internals.objects.resolve(number, generation));
  }
  for (let value = work.pop(); value !== undefined; value = work.pop()) {
    if (predicate(value)) {
      return true;
    }
    if (value.kind === 'array') {
      for (const item of value.items) {
        work.push(item);
      }
    } else if (value.kind === 'dictionary' || value.kind === 'stream') {
      const entries = value.kind === 'dictionary' ? value.entries : value.dictionary;
      for (const [, child] of entries.entries()) {
        work.push(child);
      }
    }
  }
  return false;
};

// Reads a name that may be an indirect reference; a reference the loader refuses reads as undefined, and the caller learns it was unresolved.
type NameReader = (value: PdfDirectObject | undefined) => string | undefined;

const globalCheck = (context: Context, forbidden: (value: PdfObject, name: NameReader) => boolean, what: string): Outcome => {
  if (context.unreadable > 0) {
    return unchecked(
      `PDF/X-4 restricts ${what}, and this rule cannot check every occurrence because ${String(context.unreadable)} reachable objects could not be read`,
    );
  }
  // A reference the loader refuses, such as one naming another generation, leaves its value unknown; a forbidden value found elsewhere, in the same dictionary too, is still reported.
  const unresolved: Array<string> = [];
  const guarded = <T>(read: () => T, otherwise: T): T => {
    try {
      return read();
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      unresolved.push(error.message);
      return otherwise;
    }
  };
  const name: NameReader = value => guarded(() => resolvedName(context, value), undefined);
  const found = visitAll(context, value => guarded(() => forbidden(value, name), false));
  if (found) {
    return violation(`${what} was found`);
  }
  if (unresolved.length > 0) {
    return unchecked(
      `PDF/X-4 restricts ${what}, and this rule cannot check every occurrence because ${String(unresolved.length)} references could not be resolved`,
    );
  }
  return passed(`no ${what} was found in reachable objects`);
};

const hasName = (context: Context, value: PdfDirectObject | undefined, expected: string, name: NameReader = item => resolvedName(context, item)): boolean => {
  const resolved = context.internals.objects.deref(value);
  if (resolved?.kind === 'array') {
    // Each item is read by itself, so that one the loader refuses does not hide the expected name after it.
    return resolved.items.some(item => name(item) === expected);
  }
  return nameOf(resolved) === expected;
};

const inlineLzw = (context: Context, bytes: StreamBytes | ReadonlyArray<StreamBytes>): boolean => {
  for (const operation of readContentByteSpans(bytes, context.internals.maxNesting)) {
    if (operation.inlineImage === undefined) {
      continue;
    }
    const { parameters } = operation.inlineImage;
    for (let index = 0; index + 1 < parameters.length; index += 2) {
      const parameter = parameters[index];
      const value = parameters[index + 1];
      if (parameter?.kind !== 'name' || value?.kind === 'stray-delimiter') {
        continue;
      }
      const name = nameOf(parameter);
      if (name !== 'F' && name !== 'Filter') {
        continue;
      }
      if (hasName(context, value, 'LZW') || hasName(context, value, 'LZWDecode')) {
        return true;
      }
    }
  }
  return false;
};

// ISO 32000-1:2008, 7.8.2 and 8.9.7: inline images occur in content streams, which are page contents, form XObjects, tiling patterns, annotation appearance streams and Type 3 glyph descriptions.
// Glyph descriptions are found through the CharProcs of a Type 3 font (9.6.5, Table 112), and appearance streams through an annotation's AP entry (12.5.5, Table 168), whether or not their own dictionary carries a Subtype.
const contentStreams = (context: Context): Set<Extract<PdfObject, { kind: 'stream' }>> => {
  const { objects } = context.internals;
  const streams = new Set<Extract<PdfObject, { kind: 'stream' }>>();
  const add = (value: PdfDirectObject | undefined): void => {
    const resolved = objects.deref(value);
    if (resolved?.kind === 'stream') {
      streams.add(resolved);
    }
  };
  const subtypeKey = key('Subtype');
  const subtypeOf = (entries: PdfDictionaryEntries): string | undefined => nameOf(objects.deref(entries.get(subtypeKey)));
  for (const [number, generation] of context.reachable) {
    const object = objects.resolve(number, generation);
    if (object.kind !== 'stream') {
      continue;
    }
    const patternType = objects.deref(object.dictionary.get(key('PatternType')));
    if (subtypeOf(object.dictionary) === 'Form' || (patternType?.kind === 'integer' && patternType.value === 1)) {
      streams.add(object);
    }
  }
  visitAll(context, value => {
    if (value.kind !== 'dictionary') {
      return false;
    }
    const glyphs = subtypeOf(value.entries) === 'Type3' ? entriesOf(context, value.entries.get(key('CharProcs'))) : undefined;
    for (const [, glyph] of glyphs?.entries() ?? []) {
      add(glyph);
    }
    const appearances = entriesOf(context, value.entries.get(key('AP')));
    for (const name of ['N', 'R', 'D']) {
      const appearance = appearances?.get(key(name));
      const resolved = objects.deref(appearance);
      // Table 168: each appearance is a stream, or a subdictionary of streams keyed by appearance state.
      if (resolved?.kind === 'dictionary') {
        for (const [, state] of resolved.entries.entries()) {
          add(state);
        }
      } else {
        add(appearance);
      }
    }
    return false;
  });
  return streams;
};

const lzw: Check = context => {
  const streams = globalCheck(
    context,
    (value, name) => value.kind === 'stream' && hasName(context, value.dictionary.get(key('Filter')), 'LZWDecode', name),
    'LZWDecode filter',
  );
  if (streams.status !== 'passed') {
    return streams;
  }
  try {
    for (const page of context.internals.pages) {
      const content = pageContent(context.internals, page);
      if (content.problems.length > 0) {
        return unchecked('PDF/X-4 prohibits LZW, and this rule cannot check inline images because page content could not be read');
      }
      if (inlineLzw(context, content.streams)) {
        return violation('LZW filter was found in an inline image');
      }
    }
    for (const object of contentStreams(context)) {
      const bytes = decodedBytes(context.internals, object);
      if (typeof bytes === 'string') {
        return unchecked(
          'PDF/X-4 prohibits LZW, and this rule cannot check inline images because form, pattern, glyph or appearance content could not be read',
        );
      }
      if (inlineLzw(context, bytes)) {
        return violation('LZW filter was found in an inline image');
      }
    }
  } catch (error: unknown) {
    if (error instanceof PdfwrightError && !mustPropagate(error)) {
      return unchecked(`PDF/X-4 prohibits LZW, and this rule cannot check inline images because content could not be parsed: ${error.message}`);
    }
    throw error;
  }
  return passed('no LZW filter was found in reachable stream or inline-image dictionaries');
};

const javascript: Check = context => {
  const names = entriesOf(context, context.catalog.get(key('Names')));
  if (names?.has(key('JavaScript')) === true) {
    return violation('the JavaScript name tree is present');
  }
  const script = globalCheck(context, (value, name) => value.kind === 'dictionary' && name(value.entries.get(key('S'))) === 'JavaScript', 'JavaScript action');
  if (script.status !== 'passed') {
    return script;
  }
  const additional = visitAll(context, value => value.kind === 'dictionary' && value.entries.has(key('AA')));
  return additional ? unchecked('ISO 15930-7:2010, 6.18 sets restrictions on non-JavaScript additional actions, and this rule does not check them') : script;
};

const forms: Check = context => {
  const form = entriesOf(context, context.catalog.get(key('AcroForm')));
  if (form === undefined) {
    return passed('no AcroForm is present');
  }
  if (form.has(key('XFA'))) {
    return violation('an XFA form is present');
  }
  const fields = context.internals.objects.deref(form.get(key('Fields')));
  if (fields?.kind !== 'array') {
    return unchecked('PDF/X-4 restricts form fields, and this rule cannot check them because AcroForm Fields is not a readable array');
  }
  return fields.items.length === 0 ? passed('AcroForm has no fields') : violation('AcroForm has fields');
};

const trapped: Check = context => {
  const info = context.metadata.info?.values.get('Trapped');
  const infoName = info?.kind === 'name' ? info.name : undefined;
  if (infoName !== 'True' && infoName !== 'False') {
    return violation('Info Trapped must be the name True or False');
  }
  return passed('Info Trapped is True or False');
};

const trappedXmp: Check = context => {
  const info = context.metadata.info?.values.get('Trapped');
  const infoName = info?.kind === 'name' ? info.name : undefined;
  const xmp = xmpText(context.metadata, PDF_NAMESPACE, 'Trapped');
  return infoName === xmp && (xmp === 'True' || xmp === 'False')
    ? passed('Info and XMP Trapped agree on True or False')
    : violation('XMP pdf:Trapped is absent or disagrees with Info Trapped');
};

const xmpVersion: Check = context =>
  xmpText(context.metadata, PDFX_ID_NAMESPACE, 'GTS_PDFXVersion') === 'PDF/X-4'
    ? passed('XMP identifies PDF/X-4')
    : violation('XMP lacks a single pdfxid:GTS_PDFXVersion value of PDF/X-4');

const xmpMm: Check = context => {
  const missing: Array<string> = [];
  for (const name of ['DocumentID', 'VersionID', 'RenditionClass']) {
    if (xmpText(context.metadata, XMP_MM_NAMESPACE, name) === undefined) {
      missing.push(`xmpMM:${name}`);
    }
  }
  const presence = missing.length === 0 ? 'xmpMM:DocumentID, xmpMM:VersionID and xmpMM:RenditionClass are present' : `${missing.join(', ')} absent`;
  return unchecked(`${presence}; ISO 15930-7:2010, 6.10 sets the identification requirements, and this rule does not check them`);
};

const checks: Readonly<Record<PdfX4RuleId, Check>> = {
  'X4-VERSION': context =>
    unchecked(`ISO 15930-7:2010, 6.1 sets the version requirement, and this rule does not check it; the header is ${context.document.structure.headerVersion}`),
  'X4-PDF17-KEYS': () => unchecked('ISO 15930-7:2010, 6.1 and 6.25 set the requirements for PDF 1.7-only keys, and this rule does not check them'),
  'X4-ENCRYPT': context => (context.document.structure.trailer.has(key('Encrypt')) ? violation('Encrypt is present') : passed('no Encrypt entry')),
  'X4-OI-PRESENT': context =>
    outputIntent(context) === undefined ? violation('no GTS_PDFX output intent is present') : passed('GTS_PDFX output intent is present'),
  'X4-OI-ENTRIES': checkIntentEntries,
  'X4-OI-PROFILE': checkProfile,
  'X4-OI-PROFILE-VERSION': () => needsClause('6.4 (permitted ICC profile versions)'),
  'X4-XMP-VERSION': xmpVersion,
  'X4-XMP-MM': xmpMm,
  'X4-TRAPPED': trapped,
  'X4-TRAPPED-XMP': trappedXmp,
  'X4-BOXES': checkBoxes,
  'X4-JS': javascript,
  'X4-FORMS': forms,
  'X4-ANNOTS': () => needsClause('6.17 (print area and PrinterMark annotation placement)'),
  'X4-TRANSFER': () => needsClause('6.13 (whether TR2 /Default is permitted)'),
  'X4-LZW': lzw,
  'X4-EMBEDDED': context =>
    globalCheck(
      context,
      (value, name) => {
        if (value.kind !== 'dictionary' && value.kind !== 'stream') {
          return false;
        }
        const entries = value.kind === 'dictionary' ? value.entries : value.dictionary;
        return (
          entries.has(key('EmbeddedFiles')) ||
          entries.has(key('EF')) ||
          name(entries.get(key('Subtype'))) === 'FileAttachment' ||
          name(entries.get(key('Type'))) === 'EmbeddedFile'
        );
      },
      'embedded file or FileAttachment annotation',
    ),
  'X4-EXTERNAL': context =>
    globalCheck(
      context,
      value => value.kind === 'stream' && (value.dictionary.has(key('Ref')) || value.dictionary.has(key('Alternates')) || value.dictionary.has(key('OPI'))),
      'reference XObject, alternate image or OPI entry',
    ),
  'X4-FONTS': () => needsClause('6.5 (font embedding exemptions, including invisible text)'),
  'X4-SPOT-ALTERNATE': () => needsClause('6.4 (what counts as the same spot alternate)'),
  'X4-PS': () => needsClause('6.14 (PostScript XObjects)'),
  'X4-BXEX': () => needsClause('6.19 (BX/EX operators)'),
  'X4-INTENTS': () => needsClause('6.23 (rendering intents)'),
  'X4-LIMITS': () => needsClause('6.25 (architectural limits)'),
  'X4-TRANSPARENCY': () => unchecked('ISO 15930-7:2010, 6.20 sets transparency requirements, and this rule does not check them'),
  'X4-OC': () => needsClause('6.24 (optional-content configurations)'),
};

/** Runs each rule of `pdfX4Rules` and reports it as `violation`, `passed` or `not-checked` with its source and authority; `summary` is `violations-found` when any rule reports a violation, else `no-violation-found-by-these-rules`, which is not a claim of PDF/X-4 conformance. */
export const checkPdfX4 = (document: LoadedDocument): PdfX4Report =>
  withDocumentOperation(document, () => {
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new TypeError('checkPdfX4 needs a document from loadDocument');
    }
    const reachable = reachableObjects(internals);
    const context: Context = {
      document,
      internals,
      catalog: document.catalog(),
      metadata: readMetadata(document),
      reachable: reachable.objects,
      unreadable: reachable.unreadable.length,
      version: documentVersion(internals),
    };
    const findings: Array<PdfX4Finding> = pdfX4Rules.map(rule => {
      const outcome = checks[rule.id](context);
      return { rule: rule.id, source: rule.source, authority: rule.authority, status: outcome.status, detail: outcome.detail, location: outcome.location };
    });
    return { findings, summary: findings.some(finding => finding.status === 'violation') ? 'violations-found' : 'no-violation-found-by-these-rules' };
  });
