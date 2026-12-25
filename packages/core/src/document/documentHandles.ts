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

import { ValidationError } from '../error/validationError.ts';

import { createContentBuilder } from './contentBuilder.ts';
import { createFontHost, undoUnitsOnFailure } from './fontRecord.ts';
import { groupAttributes } from './group.ts';
import { createIccBased, iccSpaceStream } from './iccBased.ts';
import { createImageRecord } from './image.ts';
import { pieceInfoRecord } from './pieceInfo.ts';
import { createContentHooks, createResourceRecord, groupRecord, separationRecord } from './resourceRecord.ts';
import { colorantKey, createSeparationRecord } from './separation.ts';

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
  separation: (options: SeparationOptions) => Separation;
  iccBased: (options: IccBasedOptions) => IccBased;
  image: (options: ImageOptions | ImageSourceOptions) => PdfImage;
  group: (options: GroupOptions, render: (content: ContentBuilder) => void) => PdfGroup;
  /**
   * Remembers the handles that stand for objects the document holds now, for a document that undoes the objects added since: the function returned forgets the colour spaces created since.
   * When it forgets one, or `undone` says the document undid another object content can name, it forgets the groups created since as well, since their content may name it.
   */
  readonly checkpoint: () => (undone: boolean) => void;
}

export const createDocumentHandles = (options: HandleOptions): DocumentHandles => {
  const documentSeparations = new Map<string, Separation>();
  // The compressed profile each ICCBased space retains in its stream object; Flate output is deterministic, so identical profiles compress to identical bytes.
  const iccSpaces: Array<{ readonly data: Uint8Array; readonly space: IccBased }> = [];
  const images: Array<ImageRecord> = [];
  const preparedAttachments = new WeakMap<PreparedImage, Map<ImageRecord['colorSpace'], PdfImage>>();
  const groups: Array<GroupRecord> = [];
  // The handles of `groups`, in the same order.
  const groupHandles: Array<PdfGroup> = [];
  const fontHost = createFontHost();
  const records: DocumentRecords = {
    separations: new WeakMap(),
    iccSpaces: new WeakMap(),
    images: new WeakMap(),
    groups: new WeakMap(),
    optionalContentGroups: new WeakMap(),
    placedOptionalContentGroups: new WeakMap(),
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
      // ISO 32000-1:2008, 11.6.6, Table 147, CS: "Default value: the colour space of the parent group or page into which this transparency group is painted."
      const hooks = createContentHooks(resources, records, { blendingSpace: attributes.colorSpace ?? 'inherited' });
      // A group is drawn only through a page, so its content always starts inside the page's isolating q, the placement's q and the save made by Do (ISO 32000-1:2008, 8.10.1).
      hooks.maxDepth = 25;
      hooks.inheritsState = true;
      const session = createContentBuilder(fractionDigits, hooks);
      const { data, summary } = undoUnitsOnFailure(fontHost, 'draw', () => {
        render(session.content);
        return session.finish();
      });
      const record: GroupRecord = { attributes, content: data, summary, ...resources };
      records.groups.set(handle, record);
      groups.push(record);
      groupHandles.push(handle);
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
      const spaceCount = iccSpaces.length;
      const groupCount = groups.length;
      return undone => {
        const spaces = iccSpaces.splice(spaceCount);
        for (const { space } of spaces) {
          records.iccSpaces.delete(space);
        }
        if (undone || spaces.length > 0) {
          groups.length = groupCount;
          for (const handle of groupHandles.splice(groupCount)) {
            records.groups.delete(handle);
          }
        }
      };
    },
    iccBased: (iccOptions): IccBased => {
      const { components, data, object } = iccSpaceStream(iccOptions);
      const existing = iccSpaces.find(entry => entry.data.length === data.length && entry.data.every((byte, index) => byte === data[index]));
      if (existing !== undefined) {
        return existing.space;
      }
      const reference = options.object(object);
      const space = createIccBased(components);
      records.iccSpaces.set(space, { reference });
      iccSpaces.push({ data, space });
      return space;
    },
    separation: (separationOptions): Separation => {
      const record = createSeparationRecord(separationOptions, options.asciiOnlyColorants);
      const key = colorantKey(record.name);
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
