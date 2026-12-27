import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfName, PdfObject } from '../object/pdfObject.ts';
import type { CarrierVisitor } from './carrierContents.ts';
import type { Place, PlacedResources } from './resourcePlace.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SpaceCache } from './sourceSpace.ts';

import { latin1, nameEquals } from '../object/objectValues.ts';
import { PdfDictionaryEntries as Entries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { mustPropagate } from '../operation/operation.ts';

import { PlaceEdits, placeKey, placeOf } from './resourcePlace.ts';
import { convertsToCmyk, resolveSourceSpace, spaceCache } from './sourceSpace.ts';

const COLOR_SPACE = pdfName('ColorSpace').bytes;
const PREFIX = 'PWPATTERN';

/** The space in which converted content gives the colours of uncoloured tiling patterns (ISO 32000-1:2008, 8.7.3.3). */
const cmykPattern = (): PdfDirectObject => pdfArray([pdfName('Pattern'), pdfName('DeviceCMYK')]);

interface PatternContext {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly options: RewriteColorOptions;
  readonly cache: SpaceCache;
}

/** What the ColorSpace resources of a dictionary hold. */
interface SpaceSurvey {
  /** Whether conversion turns the colours given in one of the Pattern spaces into DeviceCMYK. */
  readonly converts: boolean;
  /** The names with `PREFIX` that hold anything but a Pattern space over DeviceCMYK. */
  readonly taken: ReadonlyArray<string>;
}

const patternItems = (internals: DocumentInternals, value: PdfObject | undefined): ReadonlyArray<PdfDirectObject> | undefined =>
  value?.kind === 'array' && nameEquals(internals.objects.deref(value.items[0]), 'Pattern') ? value.items : undefined;

const convertedPattern = ({ document, options, cache }: PatternContext, value: PdfDirectObject, resources: PdfDictionaryEntries): boolean => {
  const space = resolveSourceSpace(document, value, {
    resources,
    sourceRgbProfile: options.sourceRgbProfile,
    options: { iccGray: options.iccGray ?? 'convert' },
    cache,
  });
  return space.kind === 'pattern' && space.underlying !== undefined && convertsToCmyk(options.deviceGray, space.underlying);
};

const surveySpaces = (context: PatternContext, resources: PdfDictionaryEntries): SpaceSurvey => {
  const { objects } = context.internals;
  const colors = objects.deref(resources.get(COLOR_SPACE));
  const taken: Array<string> = [];
  let converts = false;
  for (const [key, value] of colors?.kind === 'dictionary' ? colors.entries.entries() : []) {
    const name = latin1(key);
    try {
      const items = patternItems(context.internals, objects.deref(value));
      if (name.startsWith(PREFIX) && !(items?.length === 2 && nameEquals(objects.deref(items[1]), 'DeviceCMYK'))) {
        taken.push(name);
      }
      converts ||= items !== undefined && convertedPattern(context, value, resources);
    } catch (error: unknown) {
      if (mustPropagate(error)) {
        throw error;
      }
      // Content that gives a colour in a space that cannot be read is refused where it is converted.
      if (name.startsWith(PREFIX)) {
        taken.push(name);
      }
    }
  }
  return { converts, taken };
};

const freeName = (taken: ReadonlySet<string>): PdfName => {
  let index = 0;
  while (taken.has(`${PREFIX}${String(index)}`)) {
    index++;
  }
  return pdfName(`${PREFIX}${String(index)}`);
};

/** The name that content converted with `resources` as its own can give the Pattern space over DeviceCMYK, or undefined when they hold no Pattern space whose colours conversion turns into DeviceCMYK. */
export const patternSpaceIn = (context: PatternContext, resources: PdfDictionaryEntries): PdfName | undefined => {
  const { converts, taken } = surveySpaces(context, resources);
  return converts ? freeName(new Set(taken)) : undefined;
};

/** Gives `resources` the Pattern space over DeviceCMYK under `name`. */
export const addPatternSpace = (internals: DocumentInternals, resources: PdfDictionaryEntries, name: PdfName): void => {
  const colors = internals.objects.deref(resources.get(COLOR_SPACE));
  const mapped = new Entries(colors?.kind === 'dictionary' ? colors.entries.entries() : []);
  mapped.set(name.bytes, cmykPattern());
  resources.set(COLOR_SPACE, pdfDictionary(mapped));
};

export interface PatternSpaceScan {
  /** Finds the ColorSpace resources that hold a Pattern space whose colours conversion turns into DeviceCMYK. */
  readonly visitor: CarrierVisitor;
  /** Adds a Pattern space over DeviceCMYK beside those spaces, under one name that is free in all of them, and gives that name, or undefined when the visit found none. */
  readonly add: () => PdfName | undefined;
}

/**
 * Plans the space that converted content selects in place of a Pattern space over RGB, calibrated gray or promoted DeviceGray (ISO 32000-1:2008, 8.7.3.3).
 * It is added under a name of its own rather than put in the other's place, because content that is not converted, as that of a luminosity mask group that is kept or of a form that nothing draws, can look the other up in the same resources.
 * Content without Resources of its own finds the added name wherever it finds the other.
 */
export const patternSpaceScan = (document: LoadedDocument, internals: DocumentInternals, options: RewriteColorOptions): PatternSpaceScan => {
  const context: PatternContext = { document, internals, options, cache: spaceCache() };
  const seen = new Set<string>();
  const taken = new Set<string>();
  const places: Array<Place> = [];
  const resources = ({ entries, place }: PlacedResources): void => {
    const category = placeOf(place, COLOR_SPACE, entries.get(COLOR_SPACE));
    const key = placeKey(category);
    if (!entries.has(COLOR_SPACE) || seen.has(key)) {
      return;
    }
    seen.add(key);
    const survey = surveySpaces(context, entries);
    if (survey.converts) {
      places.push(category);
      for (const name of survey.taken) {
        taken.add(name);
      }
    }
  };
  return {
    visitor: { resources },
    add() {
      if (places.length === 0) {
        return undefined;
      }
      const name = freeName(taken);
      const edits = new PlaceEdits(document, internals);
      for (const place of places) {
        edits.edit(place)?.set(name.bytes, cmykPattern());
      }
      edits.write();
      return name;
    },
  };
};
