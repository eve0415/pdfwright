import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { PaintPlan, PlannedCarrier, PlannedForm, PlannedOutput } from './paintPlan.ts';
import type { ResourceCopy } from './resourceCopies.ts';
import type { FormUse, RewriteColorOptions } from './rewriteContent.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { hexText } from '../bytes/hexText.ts';
import { pageContent } from '../content/pageContent.ts';
import { requireInternals } from '../document/documentInternals.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { setFlateEncoded } from '../object/flateEncoded.ts';
import { latin1, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries, readName } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { byteView, writeByteRange } from '../object/spanView.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';

import { combineContentStreams } from './combinedContent.ts';
import { deleteDiscarded } from './discardedObjects.ts';
import { pageNames } from './nameReads.ts';
import { scanPaint } from './paintScan.ts';
import { replacePageContents } from './replacePageContents.ts';
import { ResourceCopies } from './resourceCopies.ts';
import { keptGlyphs, rewriteContentColors } from './rewriteContent.ts';

/** The form XObjects converted, and the copies made of forms that different content paints with different colours in force. */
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

/** A pattern or appearance. */
interface CarrierScope extends Scope {
  readonly planned: PlannedCarrier;
}

interface FormPlan extends Scope {
  readonly planned: PlannedForm;
  output?: PdfReference;
}

const XOBJECT = pdfName('XObject').bytes;
const RESOURCES = pdfName('Resources').bytes;
const LENGTH = pdfName('Length').bytes;

const outputReference = (plan: FormPlan): PdfReference => {
  if (plan.output === undefined) {
    throw new ValidationError('converted form has no output reference', 'color-operator');
  }
  return plan.output;
};

const assign = (internals: DocumentInternals, scope: Scope, use: FormUse, plan: FormPlan): void => {
  const key = hexText(use.name);
  const existing = scope.assignments.get(key);
  // A copy takes a generated name where the name already names another conversion, or where other content looks the name up for the original.
  if ((existing !== undefined && existing.plan !== plan) || (existing === undefined && plan.planned.clone && scope.kept.has(key))) {
    const reused = scope.generated.names.get(plan);
    if (reused !== undefined) {
      scope.nameEdits.push({ start: use.start, end: use.end, text: `/${latin1(reused)} Do` });
      return;
    }
    const category = internals.objects.deref(scope.resources.get(XOBJECT));
    const used = category?.kind === 'dictionary' ? category.entries : undefined;
    for (let index = scope.generated.next; ; index++) {
      const name = pdfName(`PWFORM${String(index)}`).bytes;
      const generatedKey = hexText(name);
      if (used?.has(name) === true || scope.assignments.has(generatedKey)) {
        continue;
      }
      scope.generated.next = index + 1;
      scope.generated.names.set(plan, name);
      scope.assignments.set(generatedKey, { name, plan });
      scope.nameEdits.push({ start: use.start, end: use.end, text: `/${latin1(name)} Do` });
      return;
    }
  }
  scope.assignments.set(key, { name: readName(use.name), plan });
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
  private readonly glyphs = keptGlyphs();

  constructor(document: LoadedDocument, internals: DocumentInternals, options: RewriteColorOptions, plan: PaintPlan) {
    this.document = document;
    this.internals = internals;
    this.options = options;
    this.plan = plan;
    this.resourceCopies = new ResourceCopies(document, internals, options);
    const byPlanned = new Map<PlannedForm, FormPlan>();
    for (const planned of plan.forms) {
      const form: FormPlan = {
        ...newScope(planned, () => this.decoded(planned.stream), plan),
        planned,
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
    // Their conversions are written here as those of forms are, before the passes over images and colour spaces, which convert the image XObjects and the Resources that they are given, and change the definitions that their conversion took their colours from.
    for (const carrier of plan.carriers) {
      if (carrier.kind === 'glyph' || (carrier.dos.length === 0 && !carrier.output.changed)) {
        continue;
      }
      const scope: CarrierScope = {
        ...newScope(carrier, () => this.decoded(carrier.stream), plan),
        planned: carrier,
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

  /** Plans new Resources for `scope` when a name in it must name another form, or when its conversion `output` adds overprint states or image XObjects to them. */
  private planResources(scope: Scope, output?: PlannedOutput): void {
    const forms = this.remapped(scope);
    const overprint = output !== undefined && output.overprintAdjustments > 0 ? output.overprintNames : undefined;
    const images = output?.newInlineImages ?? [];
    if (forms.length === 0 && overprint === undefined && images.length === 0) {
      return;
    }
    const copy: ResourceCopy = { resources: scope.resources, identity: String(scope.scope), forms, overprint, images };
    this.copies.set(scope, copy);
    this.resourceCopies.plan(copy);
  }

  /** The converted content of `scope` with its Do operators renamed. */
  private finalData(scope: FormPlan | CarrierScope): StreamBytes {
    const { planned, nameEdits } = scope;
    let data = planned.output.bytes;
    let images = 0;
    if (nameEdits.length > 0) {
      const { cache, patternSpace } = this.plan;
      const rewritten = rewriteContentColors(this.document, applyNameEdits(scope.source(), nameEdits), {
        resources: scope.resources,
        page: pageNames(this.document, { entries: planned.page, options: this.options, lookUp: value => this.internals.objects.deref(value), cache }),
        glyphs: this.glyphs,
        options: this.options,
        initialState: planned.start,
        overprintNames: planned.output.overprintNames,
        keptImages: planned.output.keptImages,
        patternSpace,
        cache,
      });
      data = rewritten.bytes;
      images = rewritten.inlineImageBytes;
    }
    const kind = 'kind' in planned ? planned.kind : 'form';
    if (data.byteLength > this.internals.maxDecodedBytes) {
      throw new ResourceLimitError('max-decoded-bytes', `converted ${kind} exceeds maxDecodedBytes`);
    }
    // A copy that one conversion of a form gives more than one scope repeats that conversion's writing, which costs the content it converts, the samples of the inline images it converts again, and the content it writes.
    if ('repeated' in planned && planned.repeated) {
      this.plan.budget.charge(planned.decodedLength + images + data.byteLength);
    }
    return data;
  }

  /** Writes the stream of `scope` as `reference`, with the content `data` unless its own stays, and gives the Resources that it no longer names. */
  private writeStream(scope: FormPlan | CarrierScope, reference: PdfReference, data: StreamBytes | undefined): Array<PdfReference> {
    const { stream } = scope.planned;
    const dictionary = new PdfDictionaryEntries(stream.dictionary.entries());
    const copy = this.copies.get(scope);
    const discarded: Array<PdfReference> = [];
    if (copy !== undefined) {
      const old = dictionary.get(RESOURCES);
      if (old?.kind === 'reference') {
        discarded.push(old);
      }
      // ISO 32000-1:2008, 7.3.7: an entry whose value is null, as a reference to a missing object is (7.3.10), is treated as absent, so such a stream looked its names up in its painter's resources.
      if (this.internals.objects.deref(old)?.kind !== 'dictionary') {
        this.plan.inherited.add(referenceKey(reference));
      }
      dictionary.set(RESOURCES, this.resourceCopies.write(copy));
    }
    if (data === undefined) {
      this.document.set(reference, { kind: 'stream', dictionary, data: memoryStreamBytes(stream.data) });
      return discarded;
    }
    setFlateEncoded(dictionary);
    dictionary.delete(LENGTH);
    this.document.set(reference, { kind: 'stream', dictionary, data: deflateStreamBytes(data) });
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
      for (const reference of replacePageContents(this.document, this.internals, page.entries, deflateStreamBytes(renamed))) {
        discarded.push(reference);
      }
    }
    this.document.set(scope.reference, page);
    return discarded;
  }

  private renamedPage(scope: PageScope): Uint8Array | undefined {
    if (scope.nameEdits.length === 0) {
      return undefined;
    }
    const data = applyNameEdits(scope.source(), scope.nameEdits);
    if (data.byteLength > this.internals.maxDecodedBytes) {
      throw new ResourceLimitError('max-decoded-bytes', 'renamed page content exceeds maxDecodedBytes');
    }
    return data;
  }

  write(): FormConversionReport {
    // Every refusal of writing is decided before the first write, so a refused conversion leaves the document as it was.
    const formData = this.plans.map(plan => ({ plan, data: this.finalData(plan) }));
    const pageData = this.pages.map(page => ({ page, renamed: this.renamedPage(page) }));
    const carrierData = this.carriers.map(carrier => ({
      carrier,
      data: carrier.planned.output.changed || carrier.nameEdits.length > 0 ? this.finalData(carrier) : undefined,
    }));
    for (const plan of this.plans) {
      plan.output = plan.planned.clone ? this.document.object({ kind: 'null' }) : plan.planned.reference;
    }
    for (const plan of this.plans) {
      this.planResources(plan, plan.planned.output);
    }
    for (const page of this.pages) {
      this.planResources(page);
    }
    for (const carrier of this.carriers) {
      this.planResources(carrier, carrier.planned.output);
    }
    const discarded = [
      ...formData.flatMap(({ plan, data }) => this.writeStream(plan, outputReference(plan), data)),
      ...pageData.flatMap(({ page, renamed }) => this.writePage(page, renamed)),
      ...carrierData.flatMap(({ carrier, data }) =>
        data === undefined && !this.copies.has(carrier) ? [] : this.writeStream(carrier, carrier.planned.reference, data),
      ),
    ];
    deleteDiscarded(this.document, this.internals, discarded);
    for (const { planned } of this.carriers) {
      this.plan.written.add(planned);
    }
    if (this.plans.length > 0 || this.carriers.length > 0) {
      this.internals.objects.requireFullRewrite('color-conversion');
    }
    return { forms: this.plans.length, clones: this.plans.filter(({ planned }) => planned.clone).length };
  }
}

/**
 * Converts each form XObject that pages, annotation appearances, coloured tiling patterns and shown Type 3 glyphs paint, once for each graphics state inherited at Do (ISO 32000-1:2008, 8.10.1) and resource scope that converts it differently, giving a copy to every painter beyond the first, as `scanPaint` plans it, and each coloured tiling pattern and appearance once, giving one without Resources of its own whose conversion adds overprint states or image XObjects Resources made from those it is painted in.
 * The passes over images and colour spaces come after it, since they convert the image XObjects that the conversions add and replace the definitions that they were made with.
 * Throws every refusal of the plan before writing anything.
 */
export const convertForms = (document: LoadedDocument, options: RewriteColorOptions, plan?: PaintPlan): FormConversionReport => {
  const internals = requireInternals(document);
  return new FormWriter(document, internals, options, plan ?? scanPaint(document, options)).write();
};
