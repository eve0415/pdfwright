import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfName, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { CarrierContent, CarrierVisitor } from './carrierContents.ts';
import type { Place, PlacedResources } from './resourcePlace.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SpaceCache } from './sourceSpace.ts';

import { inlineSpaceComponents } from '../content/defaultColorSpace.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { latin1, nameEquals } from '../object/objectValues.ts';
import { PdfDictionaryEntries as Entries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { mustPropagate } from '../operation/operation.ts';
import { readContentByteSpans } from '../parse/contentOperations.ts';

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
  /** The names of the Pattern spaces in which conversion turns the colours given into DeviceCMYK. */
  readonly converted: ReadonlyArray<string>;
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
  const converted: Array<string> = [];
  for (const [key, value] of colors?.kind === 'dictionary' ? colors.entries.entries() : []) {
    const name = latin1(key);
    try {
      const items = patternItems(context.internals, objects.deref(value));
      if (name.startsWith(PREFIX) && !(items?.length === 2 && nameEquals(objects.deref(items[1]), 'DeviceCMYK'))) {
        taken.push(name);
      }
      if (items !== undefined && convertedPattern(context, value, resources)) {
        converted.push(name);
      }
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
  return { converted, taken };
};

/** The names of colour spaces that content selects, or `unread` where it cannot be read, so that it may select any. */
type Selection = ReadonlySet<string> | 'unread';

/** The names that `cs` and `CS` select in `content` (ISO 32000-1:2008, 8.6.8, Table 74), whose inline images look their spaces up in `resources`. */
const selectedSpaces = (internals: DocumentInternals, content: CarrierContent['content'], resources: PdfDictionaryEntries): Selection => {
  const names = new Set<string>();
  const components = inlineSpaceComponents(
    value => internals.objects.deref(value),
    () => resources,
  );
  try {
    for (const { operator, operands } of readContentByteSpans(content, internals.maxNesting, undefined, components)) {
      const [operand] = operands;
      if ((operator === 'cs' || operator === 'CS') && operand?.kind === 'name') {
        names.add(latin1(operand.bytes));
      }
    }
  } catch (error: unknown) {
    if (mustPropagate(error)) {
      throw error;
    }
    // Content that cannot be read is refused where it is converted, and nothing converts that of a form that nothing draws.
    return 'unread';
  }
  return names;
};

/** Whether content selects one of the Pattern spaces, one or more, that the resources `survey` describes hold. */
const selects = (selection: Selection | undefined, { converted }: SpaceSurvey): boolean =>
  selection === 'unread' || (selection !== undefined && converted.some(name => selection.has(name)));

const freeName = (taken: ReadonlySet<string>): PdfName => {
  let index = 0;
  while (taken.has(`${PREFIX}${String(index)}`)) {
    index++;
  }
  return pdfName(`${PREFIX}${String(index)}`);
};

/** The name that `content`, converted with `resources` as its own, can give the Pattern space over DeviceCMYK, or undefined when it selects no Pattern space whose colours conversion turns into DeviceCMYK. */
export const patternSpaceIn = (context: PatternContext, resources: PdfDictionaryEntries, content: StreamBytes): PdfName | undefined => {
  const survey = surveySpaces(context, resources);
  return survey.converted.length > 0 && selects(selectedSpaces(context.internals, content, resources), survey) ? freeName(new Set(survey.taken)) : undefined;
};

/** Gives `resources` the Pattern space over DeviceCMYK under `name`. */
export const addPatternSpace = (internals: DocumentInternals, resources: PdfDictionaryEntries, name: PdfName): void => {
  const colors = internals.objects.deref(resources.get(COLOR_SPACE));
  const mapped = new Entries(colors?.kind === 'dictionary' ? colors.entries.entries() : []);
  mapped.set(name.bytes, cmykPattern());
  resources.set(COLOR_SPACE, pdfDictionary(mapped));
};

export interface PatternSpaceScan {
  /** Finds the ColorSpace resources in which content selects a Pattern space whose colours conversion turns into DeviceCMYK. */
  readonly visitor: CarrierVisitor;
  /** Adds a Pattern space over DeviceCMYK beside those spaces, under one name that is free in all of them, and gives that name, or undefined when the visit found none. */
  readonly add: () => PdfName | undefined;
}

/** ColorSpace resources that hold a Pattern space whose colours conversion turns into DeviceCMYK. */
interface Candidate {
  readonly place: Place;
  readonly survey: SpaceSurvey;
  /** Whether content whose names resolve in them alone selects one of those spaces. */
  selected: boolean;
}

/**
 * Plans the space that converted content selects in place of a Pattern space over RGB, calibrated gray or promoted DeviceGray (ISO 32000-1:2008, 8.7.3.3).
 * It is added under a name of its own rather than put in the other's place, because content that is not converted, as that of a luminosity mask group that is kept or of a form that nothing draws, can look the other up in the same resources.
 * It is added only where content selects the other, since documents declare spaces that nothing selects in the resources of every page.
 * Content that finds its names in more dictionaries than one, as a form without Resources of its own does (7.8.3), can select the other in each of them that holds it, so all of those are given the added one.
 */
export const patternSpaceScan = (document: LoadedDocument, internals: DocumentInternals, options: RewriteColorOptions): PatternSpaceScan => {
  const context: PatternContext = { document, internals, options, cache: spaceCache() };
  const surveyed = new Set<string>();
  const candidates = new Map<string, Candidate>();
  const shared: Array<Pick<CarrierContent, 'owner' | 'resources'>> = [];
  const candidateIn = ({ entries, place }: PlacedResources): Candidate | undefined => {
    const value = entries.get(COLOR_SPACE);
    const category = placeOf(place, COLOR_SPACE, value);
    const key = placeKey(category);
    if (value !== undefined && !surveyed.has(key)) {
      surveyed.add(key);
      const survey = surveySpaces(context, entries);
      if (survey.converted.length > 0) {
        candidates.set(key, { place: category, survey, selected: false });
      }
    }
    return candidates.get(key);
  };
  /** What the contents whose names resolve in more dictionaries than one select together; each is decoded again for that, which only a document with a space left unselected needs. */
  const sharedSelection = (): Selection => {
    const names = new Set<string>();
    for (const { owner, resources } of shared) {
      const stream = internals.objects.deref(owner);
      const bytes = stream?.kind === 'stream' ? decodedBytes(internals, stream) : 'not a stream';
      const selection = typeof bytes === 'string' ? 'unread' : selectedSpaces(internals, bytes, resources.entries);
      if (selection === 'unread') {
        return selection;
      }
      for (const name of selection) {
        names.add(name);
      }
    }
    return names;
  };
  return {
    visitor: {
      content({ owner, resources, fixed, content }) {
        const candidate = fixed ? candidateIn(resources) : undefined;
        if (!fixed) {
          shared.push({ owner, resources });
        } else if (candidate?.selected === false) {
          candidate.selected = selects(selectedSpaces(internals, content, resources.entries), candidate.survey);
        }
      },
      resources: candidateIn,
    },
    add() {
      const all = [...candidates.values()];
      const selection = all.every(({ selected }) => selected) ? undefined : sharedSelection();
      const chosen = all.filter(({ selected, survey }) => selected || selects(selection, survey));
      if (chosen.length === 0) {
        return undefined;
      }
      const name = freeName(new Set(chosen.flatMap(({ survey }) => survey.taken)));
      const edits = new PlaceEdits(document, internals);
      for (const { place } of chosen) {
        edits.edit(place)?.set(name.bytes, cmykPattern());
      }
      edits.write();
      return name;
    },
  };
};
