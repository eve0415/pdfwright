import type { LoadedDocument } from '../document/loadDocument.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { ShadingIntents } from './paintScan.ts';
import type { ResourceCarrier } from './resourceCarriers.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { requireInternals } from '../document/documentInternals.ts';
import { dictionaryOf } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { CategoryWalk } from './categoryItems.ts';
import { takesDocumentIntent } from './conversionIntent.ts';
import { pageResources } from './pageResources.ts';
import { carrierScanBudget, PaintScan } from './paintScan.ts';
import { carrierSeen, resourceCarriers } from './resourceCarriers.ts';
import { integerIs } from './scanScopes.ts';
import { spaceCache } from './sourceSpace.ts';
import { UnpaintedCarriers } from './unpaintedCarriers.ts';

const PATTERN = pdfName('Pattern').bytes;
const SHADING = pdfName('Shading').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;

/**
 * The rendering intents with which content paints shadings, found by following, from every page and annotation appearance, the forms that content paints, the coloured tiling patterns it paints with and the d0 glyphs of Type 3 fonts its text shows, each in the graphics state it starts in, and then the patterns and glyphs of carriers that nothing paints from their own start, where only intents their content selects are known and the shading patterns it selects take none.
 * A direct shading or shading pattern is recorded under the page or carrier key of the resource dictionary its name resolves in, as the shading plans key it.
 * Throws ValidationError `color-space` when one shading is painted with different intents.
 */
const scanShadingIntents = (
  document: LoadedDocument,
  options: RewriteColorOptions,
  budget: WorkBudget,
  inherited: ReadonlySet<string> = new Set(),
): ShadingIntents => {
  const internals = requireInternals(document);
  const scan = new PaintScan(document, internals, { options, mode: 'intents', budget, cache: spaceCache(), inherited });
  const seen = carrierSeen();
  const listed: Array<{ readonly page: number; readonly carriers: ReadonlyArray<ResourceCarrier> }> = [];
  let shaded = false;
  const categories = new CategoryWalk({ deref: value => scan.scopes.lookUp(value) });
  const names = (resources: PdfDictionaryEntries): boolean => {
    if (resources.has(SHADING)) {
      return true;
    }
    return [...categories.entries(resources, PATTERN)].some(([, value]) =>
      integerIs(scan.scopes.lookUp(dictionaryOf(scan.scopes.lookUp(value))?.get(PATTERN_TYPE)), 2),
    );
  };
  for (const { index, entry, entries: resources, first } of pageResources(internals)) {
    const carriers = resourceCarriers(internals, { index, reference: entry.reference, resources }, seen);
    listed.push({ page: index, carriers });
    shaded ||= (first && names(resources)) || carriers.some(carrier => names(carrier.resources));
  }
  // Content can paint a shading only when some page or carrier names one, so documents without one do not pay for reading every carrier.
  if (!shaded) {
    return scan.intents;
  }
  for (let index = 0; index < document.pageCount; index++) {
    scan.visitPage(index);
  }
  scan.phase = 'fallback';
  const unpainted = new UnpaintedCarriers(scan);
  for (const { page, carriers } of listed) {
    const entry = internals.pages[page];
    if (entry === undefined) {
      continue;
    }
    const root = scan.pageRoot(page, entry);
    for (const carrier of carriers) {
      const { owner } = carrier;
      const scope = scan.scopes.ownScope(carrier.resources, carrier.key);
      for (const object of carrier.objects) {
        if (
          carrier.role === 'tiling-pattern' &&
          object.kind === 'stream' &&
          owner.kind === 'object' &&
          integerIs(scan.scopes.lookUp(object.dictionary.get(PAINT_TYPE)), 1)
        ) {
          unpainted.visitFallback({ kind: 'pattern', reference: owner.reference, stream: object, scope, ownResources: true, page: root });
        } else if (carrier.role === 'type3') {
          const entries = dictionaryOf(object);
          if (entries !== undefined) {
            unpainted.fallbackFont(entries, owner.kind === 'object' ? owner.reference : undefined, { scope, ownResources: true, page: root });
          }
        }
      }
    }
  }
  scan.rejectRecursion();
  return scan.intents;
};

/** The intents that `scanShadingIntents` finds for shadings, or none where the options give every shading one intent; within `maxCarrierScanSteps` steps when no budget is given. */
export const shadingIntents = (document: LoadedDocument, options: RewriteColorOptions, budget?: WorkBudget, inherited?: ReadonlySet<string>): ShadingIntents =>
  takesDocumentIntent(options)
    ? scanShadingIntents(document, options, budget ?? carrierScanBudget(options.maxCarrierScanSteps), inherited)
    : { indirect: new Map(), direct: new Map(), patterns: new Map(), directPatterns: new Map() };
