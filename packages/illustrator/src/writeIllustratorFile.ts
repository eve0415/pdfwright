import type { Gradient, IllustratorDocument, Item, PathGeometry } from './model/illustratorDocument.ts';
import type { WriteNativeOptions } from './native/writeNative.ts';
import type { WriteIllustratorPdfOptions } from './writeIllustratorPdf.ts';
import type { BufferedSavedPdf, DocumentOptions } from '@pdfwright/core';

import { InvalidArgumentError, createDocument } from '@pdfwright/core';

import { attachCompatibility17Data, attachPrivateData } from './container/privateData.ts';
import { IllustratorUnsupportedFeatureError } from './error/illustratorUnsupportedFeatureError.ts';
import { IllustratorValidationError } from './error/illustratorValidationError.ts';
import { pathBounds } from './geometry/bounds.ts';
import { writtenNumber } from './geometry/coordinateNumber.ts';
import { prepareDocument } from './model/prepareDocument.ts';
import { createRasterPlaneStore } from './model/rasterPlanes.ts';
import { pageColorantBytes, spotNameKey } from './model/spotName.ts';
import { rasterVanishesOnPage, vanishesOnPage } from './model/validateDocument.ts';
import { writeNative, writeNativeRuns } from './native/writeNative.ts';
import { drawPage } from './page/drawPage.ts';
import { refuseDeepItems } from './page/pageNesting.ts';
import { pageRamp, rampVanishes } from './page/pageRamp.ts';
import { compositesNeutrally } from './syntax/blendModeCodes.ts';

const checkFractionDigits = (fractionDigits: number | undefined): void => {
  if (fractionDigits !== undefined && (!Number.isInteger(fractionDigits) || fractionDigits < 0 || fractionDigits > 10)) {
    throw new InvalidArgumentError('fractionDigits must be an integer from 0 to 10');
  }
};

const documentOptions = (model: IllustratorDocument, options: WriteIllustratorPdfOptions): DocumentOptions => {
  const { compatibility, info, metadata, fractionDigits } = options;
  return {
    // Files saved by Illustrator at compatibility 17 are PDF 1.5, which has everything the page uses: optional content without locked groups (ISO 32000-1:2008, 8.11) and soft-masked images.
    ...(compatibility === 'illustrator-17' ? { version: '1.5' } : null),
    // ISO 32000-1:2008, 14.3.3, Table 317: ModDate is the date the document was most recently modified, which is the model's lastModified unless the caller says otherwise.
    ...(info === undefined ? null : { info: { ...info, modificationDate: info.modificationDate ?? model.lastModified } }),
    ...(metadata === undefined ? null : { metadata }),
    ...(fractionDigits === undefined ? null : { fractionDigits }),
  };
};

const nativeOptions = (options: WriteIllustratorPdfOptions): WriteNativeOptions => {
  const origin: unknown = options.nativeOrigin;
  if (origin !== undefined && origin !== 'artboard-bottom-left' && origin !== 'artboard-top-left') {
    throw new IllustratorValidationError('nativeOrigin must be artboard-bottom-left or artboard-top-left', 'illustrator-model');
  }
  const { compatibility, creator, nativeOrigin } = options;
  return {
    ...(compatibility === undefined ? null : { compatibility }),
    ...(creator === undefined ? null : { creator }),
    ...(nativeOrigin === undefined ? null : { nativeOrigin }),
  };
};

const checkCompatibility = ({ compatibility, compression }: WriteIllustratorPdfOptions): void => {
  const value: unknown = compatibility;
  if (value !== undefined && value !== 'pdf' && value !== 'illustrator-17') {
    throw new IllustratorValidationError('compatibility must be pdf or illustrator-17', 'illustrator-model');
  }
  if (compatibility === 'illustrator-17' && compression !== undefined) {
    throw new IllustratorValidationError('compression applies to the pdf compatibility only', 'illustrator-model');
  }
};

// Under a top-left origin the writer's RulerOrigin, from which each artboard's corners are measured, differs from the one Illustrator writes.
const refuseArtboards = (model: IllustratorDocument, { nativeOrigin }: WriteIllustratorPdfOptions): void => {
  if (model.artboards.length > 1 && nativeOrigin === 'artboard-top-left') {
    throw new IllustratorUnsupportedFeatureError('writing more than one artboard is unsupported with nativeOrigin artboard-top-left', 'illustrator-artboards');
  }
};

// The page could mark such a layer only through its optional content group's usage dictionary, a Print entry with PrintState OFF (ISO 32000-1:2008, 8.11.4.4, Table 102), which has an effect only where a usage application dictionary in the configuration's AS entry names it for the Print event (Table 103 and 8.11.4.5); PDF/A-2 forbids the AS entry (ISO 19005-2:2011, 6.9), so the page does not write one.
const refuseNonPrintingLayers = (model: IllustratorDocument): void => {
  if (model.layers.some(layer => layer.visible !== false && layer.printable === false)) {
    throw new IllustratorUnsupportedFeatureError('writing a shown layer that does not print is unsupported', 'illustrator-layer-print');
  }
};

// ISO 32000-1:2008, 8.7.4.3, Table 78: a shading has one ColorSpace, which holds process colours or the tints of one spot, and paints nothing where its ends are one point as written.
const checkPageGradient = (gradient: Gradient, geometry: PathGeometry, fractionDigits: number): void => {
  const spaces = new Set(gradient.stops.map(({ color }) => (color.kind === 'process' ? 'process' : `spot ${spotNameKey(pageColorantBytes(color.spot))}`)));
  if (spaces.size > 1) {
    throw new IllustratorUnsupportedFeatureError('a drawn page paints a gradient in process colours alone or in tints of one spot', 'illustrator-gradient');
  }
  if (rampVanishes(pageRamp(gradient), fractionDigits)) {
    throw new IllustratorValidationError('the ends of a gradient must differ at fractionDigits', 'illustrator-model');
  }
  // 8.7.4.2: the shading paints the area of the clip, which has none where the path is written as a line along an axis.
  const { minX, minY, maxX, maxY } = pathBounds(geometry);
  if (
    writtenNumber(minX, fractionDigits) === writtenNumber(maxX, fractionDigits) ||
    writtenNumber(minY, fractionDigits) === writtenNumber(maxY, fractionDigits)
  ) {
    throw new IllustratorValidationError('a gradient-filled path must have area at fractionDigits', 'illustrator-model');
  }
};

// Check hidden layers too, before creating the page.
const checkPageItems = (items: ReadonlyArray<Item>, fractionDigits: number): void => {
  for (const item of items) {
    if (item.kind === 'group' || item.kind === 'clipGroup') {
      checkPageItems(item.items, fractionDigits);
      continue;
    }
    if (!compositesNeutrally(item.transparency)) {
      throw new IllustratorUnsupportedFeatureError('a drawn page cannot paint object transparency', 'illustrator-object-transparency');
    }
    if (item.kind === 'path') {
      if (item.fill?.paint.kind === 'gradient') {
        checkPageGradient(item.fill.paint.gradient, item.geometry, fractionDigits);
      }
      if (item.stroke !== undefined && vanishesOnPage(item.stroke.width, fractionDigits)) {
        throw new IllustratorValidationError('a positive stroke width cannot round to 0 at fractionDigits', 'illustrator-model');
      }
    } else if (item.color.space === 'gray') {
      throw new IllustratorUnsupportedFeatureError('a drawn page cannot paint a gray raster', 'illustrator-raster-gray');
    } else if (item.color.space === 'spot' && item.color.spot.alternate.space === 'rgb') {
      throw new IllustratorUnsupportedFeatureError('spot rasters on a drawn page require a CMYK alternate', 'illustrator-raster-spot-alternate');
    } else if (rasterVanishesOnPage(item, fractionDigits)) {
      throw new IllustratorValidationError('a raster placement must have area at fractionDigits', 'illustrator-model');
    }
  }
};

/** Saves the PDF `saveIllustratorPdf` saves. */
export const saveIllustratorFile = (model: IllustratorDocument, options: WriteIllustratorPdfOptions): BufferedSavedPdf => {
  const { compression, fractionDigits } = options;
  const supplied: unknown = compression;
  if (
    supplied !== undefined &&
    supplied !== 'zstandard' &&
    supplied !== 'zstandard-raw-blocks' &&
    (typeof supplied !== 'object' || supplied === null || !('zstandard' in supplied) || typeof supplied.zstandard !== 'function')
  ) {
    throw new IllustratorValidationError('compression must be a supported mode or a Zstandard encoder', 'illustrator-model');
  }
  checkCompatibility(options);
  checkFractionDigits(fractionDigits);
  const prepared = prepareDocument(model, fractionDigits);
  refuseArtboards(model, options);
  refuseNonPrintingLayers(model);
  for (const layer of model.layers) {
    checkPageItems(layer.items, fractionDigits ?? 5);
  }
  refuseDeepItems(model, fractionDigits ?? 5);
  const compatibility = options.compatibility ?? 'pdf';
  const planes = createRasterPlaneStore();
  const document = createDocument(documentOptions(model, options));
  const pages = drawPage(document, model, prepared, { planes, compatibility, ...(fractionDigits === undefined ? null : { fractionDigits }) });
  const native = { ...nativeOptions(options), planes };
  const { lastModified } = model;
  if (compatibility === 'illustrator-17') {
    attachCompatibility17Data(document, pages, { native: writeNativeRuns(model, { ...native, compatibility }, prepared), lastModified });
  } else {
    attachPrivateData(document, pages, { native: writeNative(model, native, prepared), lastModified, options: { compression: compression ?? 'zstandard' } });
  }
  return document.save();
};
