import type { PdfReference } from '../object/pdfObject.ts';
import type { PdfObject } from '../object/publicObject.ts';
import type { ContentBuilder } from './contentBuilder.ts';
import type { FontHost } from './fontRecord.ts';
import type { GroupOptions, PdfGroup } from './group.ts';
import type { IccBased, IccBasedOptions } from './iccBased.ts';
import type { ImageOptions, ImageRecord, ImageSourceOptions, PdfImage, PreparedImage } from './image.ts';
import type { PieceInfoInput } from './pieceInfo.ts';
import type { DocumentRecords, GroupRecord } from './resourceRecord.ts';
import type { Separation, SeparationOptions } from './separation.ts';
import type { PdfShading, ShadingOptions } from './shading.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { hexText } from '../bytes/hexText.ts';
import { ValidationError } from '../error/validationError.ts';
import { pdfName } from '../object/pdfObject.ts';

import { createContentBuilder } from './contentBuilder.ts';
import { createFontHost, undoUnitsOnFailure } from './fontRecord.ts';
import { groupAttributes } from './group.ts';
import { createIccBased, iccSpaceStream } from './iccBased.ts';
import { createImageRecord } from './image.ts';
import { pieceInfoRecord } from './pieceInfo.ts';
import { colorSpaceValue, createContentHooks, createResourceRecord, groupRecord, iccSpaceRecord, refuseUndone, separationRecord } from './resourceRecord.ts';
import { createSeparationRecord } from './separation.ts';
import { shadingObject } from './shading.ts';

export interface HandleOptions {
  /** Adds an indirect object to the document. */
  readonly object: (value: PdfObject) => PdfReference;
  readonly fractionDigits: number;
  readonly asciiOnlyColorants: boolean;
}

/** The separations, images, groups and fonts a document creates, behind opaque handles that only this document accepts. */
export interface DocumentHandles {
  readonly records: DocumentRecords;
  /** The fonts `embedFont` adds to the document. */
  readonly fontHost: FontHost;
  /** Images and groups in creation order. */
  readonly images: ReadonlyArray<ImageRecord>;
  readonly groups: ReadonlyArray<GroupRecord>;
  /** The ICCBased spaces and shadings whose objects the document holds, drawn with or not. */
  readonly iccSpaces: ReadonlyArray<{ readonly space: IccBased }>;
  readonly shadings: ReadonlyArray<PdfShading>;
  separation: (options: SeparationOptions) => Separation;
  iccBased: (options: IccBasedOptions) => IccBased;
  shading: (options: ShadingOptions) => PdfShading;
  image: (options: ImageOptions | ImageSourceOptions) => PdfImage;
  group: (options: GroupOptions, render: (content: ContentBuilder) => void) => PdfGroup;
  /** Remembers the colour spaces and shadings whose objects exist now; the function returned forgets those created since, for a document that undoes the objects added since. */
  readonly checkpoint: () => () => void;
}

// Drops a handle whose object the document undid, and remembers its record for content that already names it.
const forget = <Handle extends object, Record extends object>(undone: Set<object>, known: WeakMap<Handle, Record>, handle: Handle): void => {
  const record = known.get(handle);
  if (record !== undefined) {
    undone.add(record);
  }
  known.delete(handle);
};

export const createDocumentHandles = (options: HandleOptions): DocumentHandles => {
  const documentSeparations = new Map<string, Separation>();
  // The compressed profile each ICCBased space retains in its stream object; Flate output is deterministic, so identical profiles compress to identical bytes.
  const iccSpaces: Array<{ readonly data: Uint8Array; readonly space: IccBased }> = [];
  const images: Array<ImageRecord> = [];
  const preparedAttachments = new WeakMap<PreparedImage, Map<ImageRecord['colorSpace'], PdfImage>>();
  const shadings: Array<PdfShading> = [];
  const groups: Array<GroupRecord> = [];
  const fontHost = createFontHost();
  const records: DocumentRecords = {
    undone: new Set(),
    separations: new WeakMap(),
    iccSpaces: new WeakMap(),
    shadings: new WeakMap(),
    images: new WeakMap(),
    groups: new WeakMap(),
    optionalContentGroups: new WeakMap(),
    placedOptionalContentGroups: new WeakMap(),
    createdGroups: new Map(),
    forms: new WeakMap(),
    fonts: fontHost.records,
    fontCommits: fontHost.commits,
  };
  const { fractionDigits } = options;
  const registerImage = (record: ImageRecord): PdfImage => {
    const handle: PdfImage = Object.freeze({ kind: 'PdfImage' });
    records.images.set(handle, record);
    images.push(record);
    return handle;
  };
  return {
    records,
    fontHost,
    images,
    groups,
    iccSpaces,
    shadings,
    group: (groupOptions, render): PdfGroup => {
      const attributes = groupAttributes(groupOptions, fractionDigits);
      const handle: PdfGroup = Object.freeze({
        kind: 'PdfGroup',
        pieceInfo: (input: PieceInfoInput): void => {
          const record = groupRecord(records, handle);
          if (record.written === true) {
            throw new ValidationError('group PieceInfo must be set before content first draws the group in a loaded document');
          }
          record.pieceInfo = pieceInfoRecord(input.lastModified, input.data);
        },
      });
      const resources = createResourceRecord();
      const { data, summary } = undoUnitsOnFailure(fontHost, 'draw', () => {
        // ISO 32000-1:2008, 11.6.6, Table 147, CS: "Default value: the colour space of the parent group or page into which this transparency group is painted."
        const hooks = createContentHooks(resources, records, { blendingSpace: attributes.colorSpace ?? 'inherited' });
        // A group is drawn only through a page, so its content always starts inside the page's isolating q, the placement's q and the save made by Do (ISO 32000-1:2008, 8.10.1).
        hooks.maxDepth = 25;
        hooks.inheritsState = true;
        const session = createContentBuilder(fractionDigits, hooks);
        render(session.content);
        refuseUndone(records, resources);
        return session.finish();
      });
      const record: GroupRecord = { attributes, content: data, summary, ...resources };
      records.groups.set(handle, record);
      groups.push(record);
      return handle;
    },
    image: (imageOptions): PdfImage => {
      const { record, source } = createImageRecord(imageOptions, separation => separationRecord(records, separation));
      if (source === undefined) {
        return registerImage(record);
      }
      let attachments = preparedAttachments.get(source);
      if (attachments === undefined) {
        attachments = new Map();
        preparedAttachments.set(source, attachments);
      }
      const existing = attachments.get(record.colorSpace);
      if (existing !== undefined) {
        return existing;
      }
      const handle = registerImage(record);
      attachments.set(record.colorSpace, handle);
      return handle;
    },
    checkpoint: () => {
      const [spaceCount, shadingCount] = [iccSpaces.length, shadings.length];
      return () => {
        for (const { space } of iccSpaces.splice(spaceCount)) {
          forget(records.undone, records.iccSpaces, space);
        }
        for (const shading of shadings.splice(shadingCount)) {
          forget(records.undone, records.shadings, shading);
        }
      };
    },
    iccBased: (iccOptions): IccBased => {
      const { components, data, object } = iccSpaceStream(iccOptions);
      const existing = iccSpaces.find(entry => sameBytes(entry.data, data));
      if (existing !== undefined) {
        return existing.space;
      }
      const reference = options.object(object);
      const space = createIccBased(components);
      records.iccSpaces.set(space, { reference });
      iccSpaces.push({ data, space });
      return space;
    },
    shading: (shadingOptions): PdfShading => {
      const value = shadingObject(shadingOptions, fractionDigits, space => {
        if (typeof space === 'string') {
          return pdfName(space);
        }
        return colorSpaceValue(
          space.kind === 'Separation'
            ? { kind: 'separation', record: separationRecord(records, space) }
            : { kind: 'ICCBased', record: iccSpaceRecord(records, space) },
        );
      });
      const handle: PdfShading = Object.freeze({ kind: 'PdfShading' });
      records.shadings.set(handle, { reference: options.object(value) });
      shadings.push(handle);
      return handle;
    },
    separation: (separationOptions): Separation => {
      const record = createSeparationRecord(separationOptions, options.asciiOnlyColorants);
      const key = hexText(record.name);
      const existing = documentSeparations.get(key);
      if (existing !== undefined) {
        if (JSON.stringify(separationRecord(records, existing).alternate) !== JSON.stringify(record.alternate)) {
          throw new ValidationError('the same colorant name cannot use conflicting alternate colours');
        }
        return existing;
      }
      const handle: Separation = Object.freeze({ kind: 'Separation' });
      records.separations.set(handle, record);
      documentSeparations.set(key, handle);
      return handle;
    },
  };
};
