import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { NamedInlineImage } from './inlineResources.ts';
import type { PaintPlan, PlannedForm } from './paintScan.ts';
import type { ResourceCopy } from './resourceCopies.ts';
import type { ColorEntryState, FormUse, OverprintNames, RewriteColorOptions } from './rewriteContent.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { pageContent } from '../content/pageContent.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { copiedBytes } from '../error/allocation.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { byteView, writeByteRange } from '../object/spanView.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';

import { combineContentStreams } from './combinedContent.ts';
import { deleteDiscarded } from './discardedObjects.ts';
import { scanPaint } from './paintScan.ts';
import { checkConversionRefusals } from './preflight.ts';
import { referenceKey } from './resourceCarriers.ts';
import { ResourceCopies } from './resourceCopies.ts';
import { rewriteContentColors } from './rewriteContent.ts';

export interface FormConversionReport {
  readonly forms: number;
  readonly clones: number;
}

interface Assignment {
  readonly name: Uint8Array;
  readonly plan: FormPlan;
}

interface Scope {
  readonly resources: PdfDictionaryEntries;
  /** The identity of `resources` in the paint plan. */
  readonly scope: number;
  /** Names that content without Resources of its own looks up in `resources`, which keep the forms they name. */
  readonly kept: ReadonlySet<string>;
  readonly assignments: Map<string, Assignment>;
  /** The decoded content that renaming Do operators edits. */
  readonly source: () => StreamBytes;
  readonly nameEdits: Array<NameEdit>;
  readonly generated: GeneratedNames;
}

// The names this scope gave to copies of forms, by plan, and the index its next name search starts at.
interface GeneratedNames {
  readonly names: Map<FormPlan, Uint8Array>;
  next: number;
}

interface NameEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface PageScope extends Scope {
  readonly reference: PdfReference;
}

interface CarrierScope extends Scope {
  readonly reference: PdfReference;
  readonly stream: PdfStream;
  /** It has no Resources of its own and its conversion adds overprint states or image XObjects, which the carrier pass installs in Resources that this pass gives it. */
  readonly copiesResources: boolean;
}

interface FormPlan extends Scope {
  readonly planned: PlannedForm;
  readonly original: PdfReference;
  readonly stream: PdfStream;
  readonly data: StreamBytes;
  readonly entry: ColorEntryState;
  readonly overprintNames: OverprintNames;
  readonly overprintAdjustments: number;
  readonly newInlineImages: ReadonlyArray<NamedInlineImage>;
  readonly clone: boolean;
  output?: PdfReference;
}

const XOBJECT = pdfName('XObject').bytes;
const RESOURCES = pdfName('Resources').bytes;
const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const LENGTH = pdfName('Length').bytes;
const CONTENTS = pdfName('Contents').bytes;

const bytesKey = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

const outputReference = (plan: FormPlan): PdfReference => {
  if (plan.output === undefined) {
    throw new ValidationError('converted form has no output reference', 'color-operator');
  }
  return plan.output;
};

const assign = (internals: DocumentInternals, scope: Scope, use: FormUse, plan: FormPlan): void => {
  const key = bytesKey(use.name);
  const existing = scope.assignments.get(key);
  // A copy takes a generated name where the name already names another conversion, or where other content looks the name up for the original.
  if ((existing !== undefined && existing.plan !== plan) || (existing === undefined && plan.clone && scope.kept.has(key))) {
    const reused = scope.generated.names.get(plan);
    if (reused !== undefined) {
      scope.nameEdits.push({ start: use.start, end: use.end, text: `/${new TextDecoder('ascii').decode(reused)} Do` });
      return;
    }
    const category = internals.objects.deref(scope.resources.get(XOBJECT));
    const used = category?.kind === 'dictionary' ? category.entries : undefined;
    for (let index = scope.generated.next; ; index++) {
      const name = pdfName(`PWFORM${String(index)}`).bytes;
      const generatedKey = bytesKey(name);
      if (used?.has(name) === true || scope.assignments.has(generatedKey)) {
        continue;
      }
      scope.generated.next = index + 1;
      scope.generated.names.set(plan, name);
      scope.assignments.set(generatedKey, { name, plan });
      scope.nameEdits.push({ start: use.start, end: use.end, text: `/${new TextDecoder('ascii').decode(name)} Do` });
      return;
    }
  }
  scope.assignments.set(key, { name: copiedBytes(use.name, 'the bytes of a name'), plan });
};

const applyNameEdits = (bytes: StreamBytes, edits: ReadonlyArray<NameEdit>): Uint8Array => {
  const writer = new ByteWriter();
  const source = byteView(bytes);
  let offset = 0;
  for (const edit of edits.toSorted((left, right) => left.start - right.start)) {
    if (edit.start < offset) {
      throw new ValidationError('overlapping form calls', 'color-operator');
    }
    writeByteRange(writer, source, offset, edit.start);
    writer.writeAscii(edit.text);
    offset = edit.end;
  }
  writeByteRange(writer, source, offset, source.length);
  return writer.toUint8Array();
};

const NOTHING_KEPT: ReadonlySet<string> = new Set();

const newScope = (planned: { readonly resources: PdfDictionaryEntries; readonly scope: number }, source: () => StreamBytes, plan: PaintPlan): Scope => ({
  resources: planned.resources,
  scope: planned.scope,
  kept: plan.borrowed.get(planned.scope) ?? NOTHING_KEPT,
  assignments: new Map(),
  source,
  nameEdits: [],
  generated: { names: new Map(), next: 0 },
});

/** Writes the converted forms a paint plan chose, and points each page, form and carrier that paints them at its version. */
class FormWriter {
  private readonly plans: Array<FormPlan> = [];
  private readonly pages: Array<PageScope> = [];
  private readonly carriers: Array<CarrierScope> = [];
  private readonly document: LoadedDocument;
  private readonly internals: DocumentInternals;
  private readonly options: RewriteColorOptions;
  private readonly plan: PaintPlan;
  /** The decoded content of each stream that renaming edits, decoded once however many copies of it are renamed. */
  private readonly sources = new Map<PdfStream, StreamBytes>();
  /** The Resources that forms, pages and carriers are given, for those that need new ones. */
  private readonly copies = new Map<Scope, ResourceCopy>();
  private readonly resourceCopies: ResourceCopies;

  constructor(document: LoadedDocument, internals: DocumentInternals, options: RewriteColorOptions, plan: PaintPlan) {
    this.document = document;
    this.internals = internals;
    this.options = options;
    this.plan = plan;
    this.resourceCopies = new ResourceCopies(document, internals);
    const byPlanned = new Map<PlannedForm, FormPlan>();
    for (const planned of plan.forms) {
      const form: FormPlan = {
        ...newScope(planned, () => this.decoded(planned.stream), plan),
        planned,
        original: planned.reference,
        stream: planned.stream,
        data: planned.output.bytes,
        entry: planned.start,
        overprintNames: planned.output.overprintNames,
        overprintAdjustments: planned.output.overprintAdjustments,
        newInlineImages: planned.output.newInlineImages,
        clone: planned.clone,
      };
      byPlanned.set(planned, form);
      this.plans.push(form);
    }
    const planOf = (planned: PlannedForm): FormPlan => {
      const form = byPlanned.get(planned);
      if (form === undefined) {
        throw new ValidationError('converted form is not planned', 'color-operator');
      }
      return form;
    };
    for (const form of this.plans) {
      for (const { use, form: child } of form.planned.dos) {
        assign(internals, form, use, planOf(child));
      }
    }
    for (const page of plan.pages) {
      const scope: PageScope = { ...newScope(page, () => this.pageSource(page.index), plan), reference: page.reference };
      for (const { use, form } of page.dos) {
        assign(internals, scope, use, planOf(form));
      }
      this.pages.push(scope);
    }
    // A glyph names only the original of a form, which the plan keeps for it, so only patterns and appearances name copies.
    // A pattern or appearance without Resources whose conversion adds overprint states or image XObjects is given a copy of the resources it converts in, here, before the Indexed and spot passes, so that they convert that copy as its own and the carrier pass installs what it adds there.
    for (const carrier of plan.carriers) {
      const copiesResources = !carrier.ownResources && (carrier.output.overprintAdjustments > 0 || carrier.output.newInlineImages.length > 0);
      if (carrier.kind === 'glyph' || (carrier.dos.length === 0 && !copiesResources)) {
        continue;
      }
      const scope: CarrierScope = {
        ...newScope(carrier, () => this.decoded(carrier.stream), plan),
        reference: carrier.reference,
        stream: carrier.stream,
        copiesResources,
      };
      for (const { use, form } of carrier.dos) {
        assign(internals, scope, use, planOf(form));
      }
      this.carriers.push(scope);
    }
  }

  private decoded(stream: PdfStream): StreamBytes {
    const known = this.sources.get(stream);
    if (known !== undefined) {
      return known;
    }
    const bytes = decodedBytes(this.internals, stream);
    if (typeof bytes === 'string') {
      throw new ValidationError(`form content cannot be converted: ${bytes}`, 'color-operator');
    }
    this.sources.set(stream, bytes);
    return bytes;
  }

  private pageSource(index: number): StreamBytes {
    const entry = this.internals.pages[index];
    if (entry === undefined) {
      throw new ValidationError('page entry is missing', 'color-operator');
    }
    const content = pageContent(this.internals, entry);
    if (content.problems.length > 0) {
      throw new ValidationError(`page content cannot be read: ${content.problems.map(problem => problem.detail).join('; ')}`, 'color-operator');
    }
    return combineContentStreams(content.streams);
  }

  // The names of the scope's XObject category that must name another form, which are none while each names the form it did.
  private remapped(scope: Scope): ResourceCopy['forms'] {
    const category = this.internals.objects.deref(scope.resources.get(XOBJECT));
    if (category?.kind !== 'dictionary') {
      return [];
    }
    return [...scope.assignments.values()].flatMap(({ name, plan }) => {
      const reference = outputReference(plan);
      const original = category.entries.get(name);
      const kept = original?.kind === 'reference' && original.objectNumber === reference.objectNumber && original.generation === reference.generation;
      return kept ? [] : [[name, reference] as const];
    });
  }

  /** Plans new Resources for `scope` when a name in it must name another form, or when `needed`. */
  private planResources(scope: Scope, needed: boolean, added: Partial<Pick<ResourceCopy, 'overprint' | 'images'>> = {}): void {
    const forms = this.remapped(scope);
    if (forms.length === 0 && !needed) {
      return;
    }
    const copy: ResourceCopy = {
      resources: scope.resources,
      identity: String(scope.scope),
      forms,
      overprint: added.overprint,
      images: added.images ?? [],
    };
    this.copies.set(scope, copy);
    this.resourceCopies.plan(copy);
  }

  private finalFormData(plan: FormPlan): StreamBytes {
    let data = plan.data;
    let images = 0;
    if (plan.nameEdits.length > 0) {
      const rewritten = rewriteContentColors(this.document, applyNameEdits(plan.source(), plan.nameEdits), {
        resources: plan.resources,
        options: this.options,
        initialState: plan.entry,
        overprintNames: plan.overprintNames,
        cache: this.plan.cache,
      });
      data = rewritten.bytes;
      images = rewritten.inlineImageBytes;
    }
    if (data.byteLength > this.internals.maxDecodedBytes) {
      throw new ResourceLimitError('max-decoded-bytes', 'converted form exceeds maxDecodedBytes');
    }
    // A copy that one conversion of a form gives more than one scope repeats that conversion's writing, which costs the content it converts, the samples of the inline images it converts again, and the content it writes.
    if (plan.planned.repeated) {
      this.plan.budget.charge(plan.planned.decodedLength + images + data.byteLength);
    }
    return data;
  }

  private writeForm(plan: FormPlan, data: StreamBytes): PdfReference | undefined {
    const dictionary = new PdfDictionaryEntries(plan.stream.dictionary.entries());
    const copy = this.copies.get(plan);
    let discarded: PdfReference | undefined;
    if (copy !== undefined) {
      const old = dictionary.get(RESOURCES);
      if (old?.kind === 'reference') {
        discarded = old;
      }
      // ISO 32000-1:2008, 7.3.7: an entry whose value is null, as a reference to a missing object is (7.3.10), is treated as absent, so such a form looked its names up in its painter's resources.
      if (this.internals.objects.deref(old)?.kind !== 'dictionary') {
        this.plan.inherited.add(referenceKey(outputReference(plan)));
      }
      dictionary.set(RESOURCES, this.resourceCopies.write(copy));
    }
    dictionary.set(FILTER, pdfName('FlateDecode'));
    dictionary.delete(DECODE_PARMS);
    dictionary.delete(LENGTH);
    this.document.set(outputReference(plan), { kind: 'stream', dictionary, data: deflateStreamBytes(data) });
    return discarded;
  }

  private writePage(scope: PageScope, renamed: Uint8Array | undefined): Array<PdfReference> {
    const copy = this.copies.get(scope);
    if (copy === undefined && renamed === undefined) {
      return [];
    }
    const page = this.document.get(scope.reference);
    if (page.kind !== 'dictionary') {
      throw new ValidationError('page is not a dictionary', 'color-operator');
    }
    const discarded: Array<PdfReference> = [];
    if (copy !== undefined) {
      const oldResources = page.entries.get(RESOURCES);
      if (oldResources?.kind === 'reference') {
        discarded.push(oldResources);
      }
      page.entries.set(RESOURCES, this.resourceCopies.write(copy));
    }
    if (renamed !== undefined) {
      const old = page.entries.get(CONTENTS);
      if (old?.kind === 'reference') {
        discarded.push(old);
      }
      // ISO 32000-1:2008, 7.7.3.3, Table 30: Contents is a stream or an array of streams, and the array may itself be indirect.
      const streams = this.internals.objects.deref(old);
      if (streams?.kind === 'array') {
        for (const item of streams.items) {
          if (item.kind === 'reference') {
            discarded.push(item);
          }
        }
      }
      const stream = this.document.object({
        kind: 'stream',
        dictionary: new PdfDictionaryEntries([[FILTER, pdfName('FlateDecode')]]),
        data: deflateStreamBytes(renamed),
      });
      page.entries.set(CONTENTS, stream);
    }
    this.document.set(scope.reference, page);
    return discarded;
  }

  private writeCarrier(scope: CarrierScope, renamed: Uint8Array | undefined): Array<PdfReference> {
    const copy = this.copies.get(scope);
    if (copy === undefined && renamed === undefined) {
      return [];
    }
    const dictionary = new PdfDictionaryEntries(scope.stream.dictionary.entries());
    const discarded: Array<PdfReference> = [];
    if (copy !== undefined) {
      const old = dictionary.get(RESOURCES);
      if (old?.kind === 'reference') {
        discarded.push(old);
      }
      dictionary.set(RESOURCES, this.resourceCopies.write(copy));
    }
    let { data } = scope.stream;
    if (renamed !== undefined) {
      data = deflateStreamBytes(renamed);
      dictionary.set(FILTER, pdfName('FlateDecode'));
      dictionary.delete(DECODE_PARMS);
      dictionary.delete(LENGTH);
    }
    this.document.set(scope.reference, { kind: 'stream', dictionary, data: memoryStreamBytes(data) });
    return discarded;
  }

  private renamed(scope: Scope, what: string): Uint8Array | undefined {
    if (scope.nameEdits.length === 0) {
      return undefined;
    }
    const data = applyNameEdits(scope.source(), scope.nameEdits);
    if (data.byteLength > this.internals.maxDecodedBytes) {
      throw new ResourceLimitError('max-decoded-bytes', `renamed ${what} content exceeds maxDecodedBytes`);
    }
    return data;
  }

  write(): FormConversionReport {
    // Every refusal of writing is decided before the first write, so a refused conversion leaves the document as it was.
    const formData = new Map(this.plans.map(plan => [plan, this.finalFormData(plan)] as const));
    const pageData = new Map(this.pages.map(page => [page, this.renamed(page, 'page')] as const));
    const carrierData = new Map(this.carriers.map(carrier => [carrier, this.renamed(carrier, 'carrier')] as const));
    for (const plan of this.plans) {
      plan.output = plan.clone ? this.document.object({ kind: 'null' }) : plan.original;
    }
    for (const plan of this.plans) {
      this.planResources(plan, plan.overprintAdjustments > 0 || plan.newInlineImages.length > 0, {
        overprint: plan.overprintAdjustments > 0 ? plan.overprintNames : undefined,
        images: plan.newInlineImages,
      });
    }
    for (const page of this.pages) {
      this.planResources(page, false);
    }
    for (const carrier of this.carriers) {
      this.planResources(carrier, carrier.copiesResources);
    }
    const discarded: Array<PdfReference> = [];
    for (const plan of this.plans) {
      const data = formData.get(plan);
      if (data === undefined) {
        throw new ValidationError('converted form has no content', 'color-operator');
      }
      const oldResources = this.writeForm(plan, data);
      if (oldResources !== undefined) {
        discarded.push(oldResources);
      }
    }
    for (const page of this.pages) {
      for (const reference of this.writePage(page, pageData.get(page))) {
        discarded.push(reference);
      }
    }
    for (const carrier of this.carriers) {
      for (const reference of this.writeCarrier(carrier, carrierData.get(carrier))) {
        discarded.push(reference);
      }
    }
    deleteDiscarded(this.document, this.internals, discarded);
    if (this.plans.length > 0 || this.carriers.some(carrier => carrier.copiesResources)) {
      this.internals.objects.requireFullRewrite('color-conversion');
    }
    return { forms: this.plans.length, clones: this.plans.filter(plan => plan.clone).length };
  }
}

/**
 * Converts each form XObject that pages, annotation appearances, coloured tiling patterns and shown Type 3 glyphs paint, once for each graphics state inherited at Do (ISO 32000-1:2008, 8.10.1) and resource scope that converts it differently, giving a copy to every painter beyond the first, as `scanPaint` plans it, and gives a pattern or appearance without Resources of its own whose conversion adds overprint states or image XObjects Resources made from those it is painted in, so that the later passes convert them as its own.
 * Throws every refusal of the plan before writing anything.
 */
export const convertForms = (document: LoadedDocument, options: RewriteColorOptions, plan?: PaintPlan): FormConversionReport => {
  checkConversionRefusals(document, options.outputProfile);
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  return new FormWriter(document, internals, options, plan ?? scanPaint(document, options)).write();
};
