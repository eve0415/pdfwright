import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfName, PdfReference } from '../object/pdfObject.ts';
import type { CarrierContent } from './carrierContents.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SpaceCache } from './sourceSpace.ts';

import { hexText } from '../bytes/hexText.ts';
import { readContentByteSpans } from '../content/contentOperations.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { dictionaryOf, nameEquals, nameOf, numberOf, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries as Entries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfName } from '../object/pdfObject.ts';

import { walkCarrierContents } from './carrierContents.ts';
import { luminosityScan } from './luminosityMasks.ts';
import { patternSpaceScan } from './patternSpaces.ts';
import { resolveSourceSpace, spaceCache } from './sourceSpace.ts';

export interface GroupConversionReport {
  readonly groups: number;
  readonly blendingSpaceChanges: Readonly<Record<'blendMode' | 'alpha' | 'softMask', number>>;
  readonly keptLuminosityGroups: number;
  readonly approximateLuminosityGroups: number;
}

/** What the pass finds for the passes after it. */
export interface GroupFindings {
  /** A refusal that is the caller's to raise after its later passes. */
  refusal: UnsupportedFeatureError | undefined;
  /** The name under which the pass added a Pattern space over DeviceCMYK to the ColorSpace resources, as `patternSpaceScan` does, for the content that later passes convert; undefined when no Pattern space needs it. */
  patternSpace: PdfName | undefined;
}

interface Compositing {
  readonly blendMode: boolean;
  readonly alpha: boolean;
  readonly softMask: boolean;
}

interface GroupPlan {
  readonly owner: PdfReference;
  readonly groupReference: PdfReference | undefined;
  readonly group: PdfDictionaryEntries;
  readonly flags: Compositing;
}

interface Scan {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly options: RewriteColorOptions;
  /** The RGB groups of the pages and streams visited, by object number. */
  readonly plans: Map<number, GroupPlan>;
  readonly spaces: SpaceCache;
}

const GROUP = pdfName('Group').bytes;
const COLOR_SPACE = pdfName('CS').bytes;
const GROUP_SUBTYPE = pdfName('S').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;

const stateFlags = (scan: Scan, entries: PdfDictionaryEntries): Compositing => {
  const blend = scan.internals.objects.deref(entries.get(pdfName('BM').bytes));
  const modes = blend?.kind === 'array' ? blend.items.map(item => nameOf(scan.internals.objects.deref(item))) : [nameOf(blend)];
  const alpha = numberOf(scan.internals.objects.deref(entries.get(pdfName('ca').bytes)));
  const strokeAlpha = numberOf(scan.internals.objects.deref(entries.get(pdfName('CA').bytes)));
  const mask = scan.internals.objects.deref(entries.get(pdfName('SMask').bytes));
  return {
    blendMode: modes.some(mode => mode !== undefined && mode !== 'Normal' && mode !== 'Compatible'),
    alpha: (alpha !== undefined && alpha < 1) || (strokeAlpha !== undefined && strokeAlpha < 1),
    softMask: mask !== undefined && !nameEquals(mask, 'None'),
  };
};

/** How the graphics states that the content selects composite. */
const compositing = (scan: Scan, { content, resources }: CarrierContent): Compositing => {
  const states = scan.internals.objects.deref(resources.entries.get(EXT_G_STATE));
  const selected = new Set<string>();
  let blendMode = false;
  let alpha = false;
  let softMask = false;
  for (const { operator, operands } of readContentByteSpans(content, scan.internals.maxNesting)) {
    const [operand] = operands;
    if (operator !== 'gs' || operand?.kind !== 'name' || states?.kind !== 'dictionary' || selected.has(hexText(operand.bytes))) {
      continue;
    }
    selected.add(hexText(operand.bytes));
    const state = scan.internals.objects.deref(states.entries.get(operand.bytes));
    if (state?.kind === 'dictionary') {
      const flags = stateFlags(scan, state.entries);
      blendMode ||= flags.blendMode;
      alpha ||= flags.alpha;
      softMask ||= flags.softMask;
    }
  }
  return { blendMode, alpha, softMask };
};

/** Plans the transparency group of a page or stream that blends in RGB. */
const planGroup = (scan: Scan, visited: CarrierContent): void => {
  const { owner, dictionary, resources } = visited;
  const entry = dictionary.get(GROUP);
  const value = scan.internals.objects.deref(entry);
  if (scan.plans.has(owner.objectNumber) || value?.kind !== 'dictionary') {
    return;
  }
  const color = value.entries.get(COLOR_SPACE);
  if (color === undefined || !nameEquals(scan.internals.objects.deref(value.entries.get(GROUP_SUBTYPE)), 'Transparency')) {
    return;
  }
  const source = resolveSourceSpace(scan.document, color, {
    resources: resources.entries,
    sourceRgbProfile: scan.options.sourceRgbProfile,
    cache: scan.spaces,
  });
  if (source.kind === 'rgb') {
    const groupReference = entry?.kind === 'reference' ? entry : undefined;
    scan.plans.set(owner.objectNumber, { owner, groupReference, group: value.entries, flags: compositing(scan, visited) });
  }
};

/** Converts the group of `plan`, in the object that holds it unless `kept` holds the `referenceKey` of that object. */
const applyGroup = (scan: Scan, plan: GroupPlan, kept: ReadonlySet<string>): void => {
  const group = new Entries(plan.group.entries());
  // ISO 32000-1:2008, 11.4.7 and Table 147: an explicit group CS governs blending, so it follows the converted paints.
  group.set(COLOR_SPACE, pdfName('DeviceCMYK'));
  if (plan.groupReference !== undefined && !kept.has(referenceKey(plan.groupReference))) {
    scan.document.set(plan.groupReference, pdfDictionary(group));
    return;
  }
  const owner = scan.document.get(plan.owner);
  if (owner.kind === 'dictionary') {
    owner.entries.set(GROUP, pdfDictionary(group));
    scan.document.set(plan.owner, owner);
  } else if (owner.kind === 'stream') {
    const dictionary = new Entries(owner.dictionary.entries());
    dictionary.set(GROUP, pdfDictionary(group));
    scan.document.set(plan.owner, { kind: 'stream', dictionary, data: owner.data });
  }
};

/** Converts explicit RGB transparency group spaces after checking their compositing effects. Without `findings`, a refusal is thrown here and no Pattern space is added. */
export const convertTransparencyGroups = (document: LoadedDocument, options: RewriteColorOptions, findings?: GroupFindings): GroupConversionReport => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  const scan: Scan = { document, internals, options, plans: new Map(), spaces: spaceCache() };
  const luminosity = luminosityScan(document, internals, options);
  const patterns = findings === undefined ? undefined : patternSpaceScan(document, internals, options);
  // Both read every content the pages reach, so one walk decodes each for both.
  walkCarrierContents(internals, [
    luminosity.visitor,
    {
      content: visited => {
        planGroup(scan, visited);
      },
    },
    ...(patterns === undefined ? [] : [patterns.visitor]),
  ]);
  const masks = luminosity.prepare();
  if (masks.refusal !== undefined) {
    if (findings === undefined) {
      throw masks.refusal;
    }
    findings.refusal = masks.refusal;
  }
  const plans = [...scan.plans.values()].filter(({ owner }) => !masks.groupNumbers.has(owner.objectNumber));
  // ISO 32000-1:2008, 7.3.10: any number of owners can name one group object, so one that a mask group names keeps the blending space of that mask.
  const kept = new Set(
    [...masks.groupNumbers].flatMap(objectNumber => {
      const mask = internals.objects.deref({ kind: 'reference', objectNumber, generation: internals.objects.generationOf(objectNumber) ?? 0 });
      const group = dictionaryOf(mask)?.get(GROUP);
      return group?.kind === 'reference' ? [referenceKey(group)] : [];
    }),
  );
  if (options.blendingSpace === 'refuse' && plans.some(({ flags }) => flags.blendMode || flags.alpha || flags.softMask)) {
    throw new ValidationError('RGB group compositing would change in DeviceCMYK', 'blend-space-change');
  }
  // Added first, so that the copies of resources that the masks are given hold it too.
  if (findings !== undefined) {
    findings.patternSpace = patterns?.add();
  }
  for (const plan of plans) {
    applyGroup(scan, plan, kept);
  }
  masks.apply();
  if (plans.length > 0) {
    internals.objects.requireFullRewrite('color-conversion');
  }
  return {
    groups: plans.length + masks.changed,
    blendingSpaceChanges: {
      blendMode: plans.filter(plan => plan.flags.blendMode).length,
      alpha: plans.filter(plan => plan.flags.alpha).length,
      softMask: plans.filter(plan => plan.flags.softMask).length + masks.changed,
    },
    keptLuminosityGroups: masks.kept,
    approximateLuminosityGroups: masks.approximated,
  };
};
