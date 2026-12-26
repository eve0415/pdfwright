import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { BlendingSpace, ContentHooks, ContentSummary, GraphicsStateOptions, SoftMask } from './contentBuilder.ts';
import type { FontCommits, FontFace, FontNumbers, FontRecord, PdfFont } from './fontRecord.ts';
import type { FormRecord, PdfForm, PlacedGroupRecord } from './formRecord.ts';
import type { GroupAttributes, PdfGroup } from './group.ts';
import type { IccBased, IccSpaceRecord } from './iccBased.ts';
import type { ImageRecord, PdfImage } from './image.ts';
import type { PieceInfoRecord } from './pieceInfo.ts';
import type { Separation, SeparationRecord } from './separation.ts';
import type { PdfShading, ShadingRecord } from './shading.ts';
import type { PdfOptionalContentGroup } from './writeOptionalContent.ts';

import { hexText } from '../bytes/hexText.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';

import { DEVICE_COMPONENTS } from './color.ts';
import { dropAdded } from './dropAdded.ts';
import { formRecord } from './formRecord.ts';
import { separationObject } from './separation.ts';

// The resources one content stream uses, registered while it is built and named in the order they are first used; shared by created and loaded documents.

interface ResourceUse {
  readonly name: string;
  drawn: boolean;
}

/** A colour space a content stream names in its ColorSpace resources. */
export type ColorSpaceResource =
  | { readonly kind: 'separation'; readonly record: SeparationRecord }
  | { readonly kind: 'ICCBased'; readonly record: IccSpaceRecord };

export interface ResourceRecord {
  graphicsStates: Map<string, { name: string; options: GraphicsStateOptions; maskGroup: GroupRecord | undefined }>;
  /** The groups the graphics states' soft masks use, by the ordinal that keys them. */
  maskGroups: Map<GroupRecord, number>;
  /** Separations keyed by colorant and ICCBased spaces by stream, so that both take names from one sequence. */
  colorSpaces: Map<string, { name: string; space: ColorSpaceResource }>;
  shadings: Map<ShadingRecord, string>;
  images: Map<ImageRecord, string>;
  groups: Map<GroupRecord, string>;
  forms: Map<FormRecord, ResourceUse>;
  /** Keyed by the reference of a created group and by the record of a placed one. */
  optionalContentGroups: Map<PdfReference | PlacedGroupRecord, ResourceUse>;
  pageInitialState?: string;
  /** Keyed by the face of each handle, so that a font drawn with both writing modes has a name for each of its Type 0 fonts. */
  fonts: Map<FontFace, string>;
}

export interface GroupRecord extends ResourceRecord {
  attributes: GroupAttributes;
  content: Uint8Array;
  summary: ContentSummary;
  pieceInfo?: PieceInfoRecord;
  /** Set once a loaded document has written the group's object, after which its page-piece data can no longer change. */
  written?: boolean;
}

// Handles are opaque: each document maps the handles it issued to their records, so a handle from another document or built by hand has no record.
export interface DocumentRecords {
  /** The records and references of what a loaded document undid with the content that created it; an object number of theirs can stand for another object since. */
  readonly undone: Set<object>;
  separations: WeakMap<Separation, SeparationRecord>;
  iccSpaces: WeakMap<IccBased, IccSpaceRecord>;
  shadings: WeakMap<PdfShading, ShadingRecord>;
  images: WeakMap<PdfImage, ImageRecord>;
  groups: WeakMap<PdfGroup, GroupRecord>;
  forms: WeakMap<PdfForm, FormRecord>;
  optionalContentGroups: WeakMap<PdfOptionalContentGroup, PdfReference>;
  /** The target groups the placements into the document carry, by the handle their reports give. */
  placedOptionalContentGroups: WeakMap<PdfOptionalContentGroup, PlacedGroupRecord>;
  /** The groups created in a loaded document by object number, which a placement of the document's own page reports by the same handles. */
  readonly createdGroups: Map<number, PdfOptionalContentGroup>;
  fonts: WeakMap<PdfFont, FontFace>;
  /** The FontHost's commit counts, which naming a font and showing text update. */
  fontCommits: FontCommits;
}

export interface ImageObjectNumbers {
  parent: number;
  mask?: number;
}

export interface ResourceNumbers {
  imageNumbers: Map<ImageRecord, ImageObjectNumbers>;
  groupNumbers: Map<GroupRecord, number>;
  formNumbers: Map<FormRecord, number>;
  copiedNumbers: Map<object, number>;
  /** The placements whose optional content is registered in the target. */
  registeredOptionalContent: Set<object>;
  /** The object numbers of each written font: its block and the Type 0 font of each writing mode it writes. */
  fontNumbers: Map<FontRecord, FontNumbers>;
}

// ISO 32000-1:2008, 11.6.5.2, Table 144: the subtype, the group as an indirect object, and for Luminosity the backdrop, black by default.
const softMaskDictionary = (mask: SoftMask, group: PdfReference): PdfDirectObject => {
  const entries = new PdfDictionaryEntries([
    [pdfName('Type').bytes, pdfName('Mask')],
    [pdfName('S').bytes, pdfName(mask.kind === 'alpha' ? 'Alpha' : 'Luminosity')],
    [pdfName('G').bytes, group],
  ]);
  if (mask.kind === 'luminosity' && mask.backdrop !== undefined) {
    entries.set(pdfName('BC').bytes, pdfArray(mask.backdrop.map(component => pdfReal(component))));
  }
  return pdfDictionary(entries);
};

export const graphicsStateDictionary = (options: GraphicsStateOptions, maskGroup?: PdfReference): PdfDictionaryEntries => {
  // ISO 32000-1:2008, 8.4.5, Table 58 defines the ExtGState keys and says OP also sets op when op is absent.
  const entries = new PdfDictionaryEntries();
  if (options.strokeAlpha !== undefined) {
    entries.set(pdfName('CA').bytes, pdfReal(options.strokeAlpha));
  }
  if (options.fillAlpha !== undefined) {
    entries.set(pdfName('ca').bytes, pdfReal(options.fillAlpha));
  }
  if (options.blendMode !== undefined) {
    entries.set(pdfName('BM').bytes, pdfName(options.blendMode));
  }
  if (options.overprintStroke !== undefined) {
    entries.set(pdfName('OP').bytes, { kind: 'boolean', value: options.overprintStroke });
  }
  if (options.overprintFill !== undefined) {
    entries.set(pdfName('op').bytes, { kind: 'boolean', value: options.overprintFill });
  }
  if (options.overprintMode !== undefined) {
    entries.set(pdfName('OPM').bytes, pdfInteger(options.overprintMode));
  }
  if (options.softMask !== undefined) {
    const { softMask } = options;
    entries.set(pdfName('SMask').bytes, softMask === 'None' || maskGroup === undefined ? pdfName('None') : softMaskDictionary(softMask, maskGroup));
  }
  return entries;
};

export const createResourceRecord = (): ResourceRecord => ({
  graphicsStates: new Map(),
  maskGroups: new Map(),
  colorSpaces: new Map(),
  shadings: new Map(),
  images: new Map(),
  groups: new Map(),
  forms: new Map(),
  optionalContentGroups: new Map(),
  fonts: new Map(),
});

/** Notes the resources the record holds, which are only added to; the function returned forgets those registered since, so that their names go to other resources. */
export const checkpointResources = (record: ResourceRecord): (() => void) => {
  const { graphicsStates, maskGroups, colorSpaces, shadings, images, groups, forms, optionalContentGroups, fonts, pageInitialState: initialState } = record;
  const drops = [
    dropAdded(graphicsStates),
    dropAdded(maskGroups),
    dropAdded(colorSpaces),
    dropAdded(shadings),
    dropAdded(images),
    dropAdded(groups),
    dropAdded(forms),
    dropAdded(optionalContentGroups),
    dropAdded(fonts),
  ];
  return () => {
    for (const drop of drops) {
      drop();
    }
    if (initialState === undefined) {
      delete record.pageInitialState;
    }
  };
};

export const separationRecord = (records: DocumentRecords, separation: Separation): SeparationRecord => {
  const record = records.separations.get(separation);
  if (record === undefined) {
    throw new ValidationError('separation was not created by this document');
  }
  return record;
};

export const iccSpaceRecord = (records: DocumentRecords, space: IccBased): IccSpaceRecord => {
  const record = records.iccSpaces.get(space);
  if (record === undefined) {
    throw new ValidationError('the ICCBased colour space was not created by this document', 'foreign-color-space');
  }
  return record;
};

export const imageRecord = (records: DocumentRecords, image: PdfImage): ImageRecord => {
  const record = records.images.get(image);
  if (record === undefined) {
    throw new ValidationError('image was not created by this document');
  }
  return record;
};

// Whether the resources name something undone, themselves or through a group they draw or mask with.
const namesUndone = ({ undone }: DocumentRecords, resources: ResourceRecord): boolean => {
  const pending = new Set([resources]);
  // A Set visits the groups added while it is walked, and each once.
  for (const { colorSpaces, shadings, optionalContentGroups, forms, groups, maskGroups } of pending) {
    if (
      [...colorSpaces.values()].some(({ space }) => space.kind === 'ICCBased' && undone.has(space.record)) ||
      [...shadings.keys()].some(shading => undone.has(shading)) ||
      [...optionalContentGroups.keys()].some(target => undone.has(target)) ||
      [...forms.keys()].some(form => form.createdGroups.some(reference => undone.has(reference)))
    ) {
      return true;
    }
    for (const group of [...groups.keys(), ...maskGroups.keys()]) {
      pending.add(group);
    }
  }
  return false;
};

/** Refuses content that names a colour space, shading or layer a failed append created, whose object was undone with it. */
export const refuseUndone = (records: DocumentRecords, resources: ResourceRecord): void => {
  if (records.undone.size > 0 && namesUndone(records, resources)) {
    throw new ValidationError('the content names a colour space, shading or layer that was undone with the content that created it');
  }
};

export const groupRecord = (records: DocumentRecords, group: PdfGroup): GroupRecord => {
  const record = records.groups.get(group);
  if (record === undefined) {
    throw new ValidationError('group was not created by this document, or its render callback has not returned');
  }
  refuseUndone(records, record);
  return record;
};

const checkedSoftMask = (records: DocumentRecords, mask: SoftMask): SoftMask => {
  // A caller without type checking can pass any value as the mask, its group or its kind.
  const given: unknown = mask;
  if (typeof given !== 'object' || given === null || !records.groups.has(mask.group)) {
    throw new ValidationError('a soft mask needs a group this document created, whose render callback has returned', 'soft-mask');
  }
  const { group } = mask;
  const { colorSpace } = groupRecord(records, group).attributes;
  const kind: string = mask.kind;
  if (kind === 'alpha') {
    return { kind: 'alpha', group };
  }
  // ISO 32000-1:2008, 11.6.5.2, Table 144, G: for the subtype Luminosity, "the group attributes dictionary shall contain a CS entry defining the colour space in which the compositing computation is to be performed."
  if (mask.kind !== 'luminosity' || colorSpace === undefined) {
    throw new ValidationError('a soft mask is alpha, or luminosity with a group that has a colour space', 'soft-mask');
  }
  if (mask.backdrop === undefined) {
    return { kind: 'luminosity', group };
  }
  // Checked apart from the value, whose declared type a caller without type checking need not meet.
  const listed: boolean = Array.isArray(mask.backdrop);
  const backdrop = listed ? [...mask.backdrop] : [];
  if (backdrop.length !== DEVICE_COMPONENTS[colorSpace] || !backdrop.every(component => typeof component === 'number' && component >= 0 && component <= 1)) {
    throw new ValidationError(`the backdrop of a soft mask in ${colorSpace} needs ${String(DEVICE_COMPONENTS[colorSpace])} components in [0, 1]`, 'soft-mask');
  }
  return { kind: 'luminosity', group, backdrop };
};

export const fontRecord = (records: DocumentRecords, font: PdfFont): FontFace => {
  const record = records.fonts.get(font);
  if (record === undefined) {
    throw new ValidationError('font was not embedded in this document');
  }
  return record;
};

export type ResourcePrefix = 'GS' | 'CS' | 'Sh' | 'Im' | 'Fm' | 'F' | 'MC';

/** A resource being registered, for finding a name that already stands for it; `initialState` is the graphics state that resets what a form would inherit. */
export type RegisteredResource =
  | ColorSpaceResource
  | { readonly kind: 'shading'; readonly record: ShadingRecord }
  | { readonly kind: 'image'; readonly record: ImageRecord }
  | { readonly kind: 'group'; readonly record: GroupRecord }
  | { readonly kind: 'form'; readonly record: FormRecord }
  | { readonly kind: 'font'; readonly record: FontFace }
  | { readonly kind: 'graphicsState'; readonly options: GraphicsStateOptions; readonly maskGroup: GroupRecord | undefined }
  | { readonly kind: 'initialState' };

export interface HookOptions {
  readonly useResource?: (use: ResourceUse) => void;
  readonly blendingSpace: BlendingSpace;
  /** A name the content's resources already give this resource, which is used instead of a new one. */
  readonly existing?: (resource: RegisteredResource) => string | undefined;
  /** Names a resource from its prefix and its 1-based ordinal in the record; by default the two are joined. */
  readonly name?: (prefix: ResourcePrefix, ordinal: number) => string;
}

const joinedName = (prefix: ResourcePrefix, ordinal: number): string => `${prefix}${String(ordinal)}`;

// What tells a soft mask apart from others in one content stream: its group by an ordinal `groups` gives it, since a record has no text of its own.
const softMaskKey = (
  mask: { readonly kind: SoftMask['kind']; readonly group: GroupRecord; readonly backdrop?: ReadonlyArray<number> | undefined } | 'None' | undefined,
  groups: Map<GroupRecord, number>,
): string | undefined => {
  if (mask === undefined || mask === 'None') {
    return mask;
  }
  let ordinal = groups.get(mask.group);
  if (ordinal === undefined) {
    ordinal = groups.size;
    groups.set(mask.group, ordinal);
  }
  return JSON.stringify([mask.kind, ordinal, mask.backdrop]);
};

export const createContentHooks = (resources: ResourceRecord, records: DocumentRecords, options: HookOptions): ContentHooks => {
  const name = options.name ?? joinedName;
  // The run whose content the hooks serve, which is the innermost while they are made.
  const run = records.fontCommits.runs.at(-1);
  const usesFont = (): void => {
    records.fontCommits.uses++;
    if (run !== undefined) {
      run.uses++;
    }
  };
  return {
    blendingSpace: options.blendingSpace,
    imageMask: image => imageRecord(records, image).colorSpace === 'ImageMask',
    registerGraphicsState: stateOptions => {
      const mask = stateOptions.softMask;
      const softMask = mask === undefined || mask === 'None' ? mask : { ...mask, group: groupRecord(records, mask.group) };
      const key = JSON.stringify([
        stateOptions.fillAlpha,
        stateOptions.strokeAlpha,
        stateOptions.blendMode,
        stateOptions.overprintStroke,
        stateOptions.overprintFill,
        stateOptions.overprintMode,
        softMaskKey(softMask, resources.maskGroups),
      ]);
      const existing = resources.graphicsStates.get(key);
      if (existing !== undefined) {
        return existing.name;
      }
      const maskGroup = typeof softMask === 'object' ? softMask.group : undefined;
      const assigned =
        options.existing?.({ kind: 'graphicsState', options: stateOptions, maskGroup }) ??
        name('GS', resources.graphicsStates.size + (resources.pageInitialState === undefined ? 1 : 2));
      resources.graphicsStates.set(key, { name: assigned, options: stateOptions, maskGroup });
      return assigned;
    },
    registerSeparation: separation => {
      const record = separationRecord(records, separation);
      const key = `separation:${hexText(record.name)}`;
      const existing = resources.colorSpaces.get(key);
      if (existing !== undefined) {
        return existing.name;
      }
      const assigned = options.existing?.({ kind: 'separation', record }) ?? name('CS', resources.colorSpaces.size + 1);
      resources.colorSpaces.set(key, { name: assigned, space: { kind: 'separation', record } });
      return assigned;
    },
    registerIccSpace: space => {
      const record = iccSpaceRecord(records, space);
      const key = `ICCBased:${String(record.reference.objectNumber)}`;
      const existing = resources.colorSpaces.get(key);
      if (existing !== undefined) {
        return existing.name;
      }
      const assigned = options.existing?.({ kind: 'ICCBased', record }) ?? name('CS', resources.colorSpaces.size + 1);
      resources.colorSpaces.set(key, { name: assigned, space: { kind: 'ICCBased', record } });
      return assigned;
    },
    registerShading: shading => {
      const record = records.shadings.get(shading);
      if (record === undefined) {
        throw new ValidationError('the shading was not created by this document', 'foreign-shading');
      }
      const existing = resources.shadings.get(record);
      if (existing !== undefined) {
        return existing;
      }
      const assigned = options.existing?.({ kind: 'shading', record }) ?? name('Sh', resources.shadings.size + 1);
      resources.shadings.set(record, assigned);
      return assigned;
    },
    registerImage: image => {
      const record = imageRecord(records, image);
      const existing = resources.images.get(record);
      if (existing !== undefined) {
        return existing;
      }
      const assigned = options.existing?.({ kind: 'image', record }) ?? name('Im', resources.images.size + 1);
      resources.images.set(record, assigned);
      return assigned;
    },
    groupSummary: group => groupRecord(records, group).summary,
    softMask: mask => checkedSoftMask(records, mask),
    registerGroup: group => {
      const record = groupRecord(records, group);
      const existing = resources.groups.get(record);
      if (existing !== undefined) {
        return existing;
      }
      const assigned = options.existing?.({ kind: 'group', record }) ?? name('Fm', resources.groups.size + resources.forms.size + 1);
      resources.groups.set(record, assigned);
      return assigned;
    },
    registerForm: form => {
      const record = formRecord(records.forms, form);
      let use = resources.forms.get(record);
      if (use === undefined) {
        const assigned = options.existing?.({ kind: 'form', record }) ?? name('Fm', resources.groups.size + resources.forms.size + 1);
        use = { name: assigned, drawn: options.useResource === undefined };
        resources.forms.set(record, use);
      }
      options.useResource?.(use);
      resources.pageInitialState ??= options.existing?.({ kind: 'initialState' }) ?? name('GS', resources.graphicsStates.size + 1);
      return { name: use.name, reset: resources.pageInitialState };
    },
    registerOptionalContentGroup: group => {
      const target = records.optionalContentGroups.get(group) ?? records.placedOptionalContentGroups.get(group);
      if (target === undefined) {
        throw new ValidationError('the optional content group was not created by or placed into this document', 'foreign-optional-content-group');
      }
      let use = resources.optionalContentGroups.get(target);
      if (use === undefined) {
        use = { name: name('MC', resources.optionalContentGroups.size), drawn: options.useResource === undefined };
        resources.optionalContentGroups.set(target, use);
      }
      options.useResource?.(use);
      return use.name;
    },
    registerFont: font => {
      const record = fontRecord(records, font);
      usesFont();
      const existing = resources.fonts.get(record);
      if (existing !== undefined) {
        return existing;
      }
      const assigned = options.existing?.({ kind: 'font', record }) ?? name('F', resources.fonts.size + 1);
      resources.fonts.set(record, assigned);
      return assigned;
    },
    prepareGlyphs: (font, clusters) => {
      const record = records.fonts.get(font);
      if (record === undefined) {
        throw new InvalidArgumentError('font was not embedded in this document', 'glyph-font');
      }
      const run = record.prepareGlyphs(clusters);
      return {
        ...run,
        commit: () => {
          run.commit();
          usesFont();
        },
      };
    },
    prepareText: (font, text, placeMarks, missingGlyph) => {
      const run = fontRecord(records, font).prepareText(text, placeMarks, missingGlyph);
      return {
        ...run,
        commit: () => {
          run.commit();
          usesFont();
        },
      };
    },
  };
};

/** The value a ColorSpace resource names a space by. */
export const colorSpaceValue = (space: ColorSpaceResource): PdfDirectObject =>
  // ISO 32000-1:2008, 8.6.5.5: an ICCBased space is an array of the family name and the profile stream.
  space.kind === 'separation' ? separationObject(space.record) : pdfArray([pdfName('ICCBased'), space.record.reference]);

// ISO 32000-1:2008, Tables 52, 53 and 58: reset the paint parameters with common page-initial values and let the renderer supply its device settings.
export const pageInitialState = (): PdfDirectObject => {
  const no = { kind: 'boolean', value: false } as const;
  const yes = { kind: 'boolean', value: true } as const;
  const values: ReadonlyArray<readonly [string, PdfDirectObject]> = [
    ['LW', pdfInteger(1)],
    ['LC', pdfInteger(0)],
    ['LJ', pdfInteger(0)],
    ['ML', pdfInteger(10)],
    ['D', pdfArray([pdfArray([]), pdfInteger(0)])],
    ['RI', pdfName('RelativeColorimetric')],
    ['OP', no],
    ['op', no],
    ['OPM', pdfInteger(0)],
    ['BM', pdfName('Normal')],
    ['SMask', pdfName('None')],
    ['CA', pdfInteger(1)],
    ['ca', pdfInteger(1)],
    ['AIS', no],
    ['TK', yes],
  ];
  return pdfDictionary(new PdfDictionaryEntries(values.map(([name, value]) => [pdfName(name).bytes, value] as const)));
};

export const resourceDictionary = (record: ResourceRecord, numbers: ResourceNumbers): PdfDirectObject | undefined => {
  const forms = [...record.forms].filter(([, use]) => use.drawn);
  const properties = new PdfDictionaryEntries();
  for (const [target, use] of record.optionalContentGroups) {
    if (use.drawn) {
      const reference = target.kind === 'placed' ? target.reference(numbers.copiedNumbers) : target;
      if (reference === undefined) {
        throw new ValidationError('optional content group reference is missing');
      }
      properties.set(pdfName(use.name).bytes, reference);
    }
  }
  const reset = forms.length === 0 ? undefined : record.pageInitialState;
  if (
    record.graphicsStates.size === 0 &&
    record.colorSpaces.size === 0 &&
    record.shadings.size === 0 &&
    record.images.size === 0 &&
    record.groups.size === 0 &&
    forms.length === 0 &&
    properties.size === 0 &&
    record.fonts.size === 0
  ) {
    return undefined;
  }
  const resources = new PdfDictionaryEntries();
  if (properties.size > 0) {
    // ISO 32000-1:2008, 8.11.3.2 and 14.6.2 resolve a BDC property name through Properties.
    resources.set(pdfName('Properties').bytes, pdfDictionary(properties));
  }
  if (record.colorSpaces.size > 0) {
    const colorSpaces = new PdfDictionaryEntries();
    for (const { name, space } of record.colorSpaces.values()) {
      colorSpaces.set(pdfName(name).bytes, colorSpaceValue(space));
    }
    resources.set(pdfName('ColorSpace').bytes, pdfDictionary(colorSpaces));
  }
  if (record.shadings.size > 0) {
    // ISO 32000-1:2008, 8.7.4.2: sh names a shading dictionary in the Shading subdictionary.
    resources.set(
      pdfName('Shading').bytes,
      pdfDictionary(new PdfDictionaryEntries([...record.shadings].map(([shading, name]) => [pdfName(name).bytes, shading.reference]))),
    );
  }
  if (record.graphicsStates.size > 0 || reset !== undefined) {
    const states = new PdfDictionaryEntries();
    const reference = (group: GroupRecord): PdfReference => {
      const number = numbers.groupNumbers.get(group);
      if (number === undefined) {
        throw new ValidationError('group reference is missing');
      }
      return pdfReference(number, 0);
    };
    for (const state of record.graphicsStates.values()) {
      states.set(
        pdfName(state.name).bytes,
        pdfDictionary(graphicsStateDictionary(state.options, state.maskGroup === undefined ? undefined : reference(state.maskGroup))),
      );
    }
    if (reset !== undefined) {
      states.set(pdfName(reset).bytes, pageInitialState());
    }
    resources.set(pdfName('ExtGState').bytes, pdfDictionary(states));
  }
  if (record.images.size > 0 || record.groups.size > 0 || forms.length > 0) {
    const xObjects = new PdfDictionaryEntries();
    for (const [image, name] of record.images) {
      const number = numbers.imageNumbers.get(image)?.parent;
      if (number === undefined) {
        throw new ValidationError('image reference is missing');
      }
      xObjects.set(pdfName(name).bytes, pdfReference(number, 0));
    }
    for (const [group, name] of record.groups) {
      const number = numbers.groupNumbers.get(group);
      if (number === undefined) {
        throw new ValidationError('group reference is missing');
      }
      xObjects.set(pdfName(name).bytes, pdfReference(number, 0));
    }
    for (const [form, { name }] of forms) {
      const number = numbers.formNumbers.get(form);
      if (number === undefined) {
        throw new ValidationError('form reference is missing');
      }
      xObjects.set(pdfName(name).bytes, pdfReference(number, 0));
    }
    resources.set(pdfName('XObject').bytes, pdfDictionary(xObjects));
  }
  if (record.fonts.size > 0) {
    // ISO 32000-1:2008, 7.8.3, Table 33: Font, "A dictionary that maps resource names to font dictionaries".
    const fonts = new PdfDictionaryEntries();
    for (const [font, name] of record.fonts) {
      const number = numbers.fontNumbers.get(font.font)?.[font.writingMode];
      if (number === undefined) {
        throw new ValidationError('font reference is missing');
      }
      fonts.set(pdfName(name).bytes, pdfReference(number, 0));
    }
    resources.set(pdfName('Font').bytes, pdfDictionary(fonts));
  }
  return pdfDictionary(resources);
};
