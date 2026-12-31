import type {
  Coordinate,
  Gradient,
  GradientStopColor,
  Group,
  IllustratorDocument,
  Item,
  Layer,
  PageText,
  Paint,
  PathGeometry,
  PathItem,
  RasterItem,
  RasterSamples,
  SpotColor,
  Stroke,
} from '../model/illustratorDocument.ts';
import type { PreparedDocument } from '../model/prepareDocument.ts';
import type { RasterPlaneStore } from '../model/rasterPlanes.ts';
import type { NativeCompatibility } from '../native/nativeCompatibility.ts';
import type {
  ContentBuilder,
  OpenTypeFont,
  PageOptions,
  PathBuilder,
  PdfDocument,
  PdfFont,
  PdfImage,
  PdfOptionalContentGroup,
  PdfPage,
  PdfRect,
  PdfShading,
  Separation,
  ShadingStop,
} from '@pdfwright/core';

import { UnsupportedFeatureError, add, cmyk, embedFont, pt, rect, rgb, subtract } from '@pdfwright/core';
import { isUint8Array } from '@pdfwright/core/codec';

import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';
import { unionBounds } from '../geometry/bounds.ts';
import { coordinateLength, coordinateNumber, writtenNumber } from '../geometry/coordinateNumber.ts';
import { cubicSegments } from '../geometry/cubicSegments.ts';
import { bleedSides } from '../model/bleedSides.ts';
import { plateSpot, swatchPlate } from '../model/processSwatch.ts';
import { createRasterPlaneStore } from '../model/rasterPlanes.ts';
import { roundSpotComponent } from '../model/spotAlternate.ts';
import { pageColorantBytes, spotNameKey } from '../model/spotName.ts';

import { boardPages } from './boardPage.ts';
import { itemsOnPage, measureItems } from './pageItems.ts';
import { pageRamp } from './pageRamp.ts';

export interface DrawPageOptions {
  /** The compressed planes of the write, shared with the native copy; a fresh store is used when omitted. */
  readonly planes?: RasterPlaneStore;
  /** `'pdf'` by default. */
  readonly compatibility?: NativeCompatibility;
  /** The fractional digits the document writes its reals with, 5 by default, at which an edge of a page with several artboards is judged. */
  readonly fractionDigits?: number;
}

/** The Separation colour spaces of one document's pages: one per spot colorant, and the single one of the colorant All that registration paints in. */
interface Separations {
  readonly spot: (spot: SpotColor) => Separation;
  readonly registration: () => Separation;
}

interface PageResources {
  readonly document: PdfDocument;
  readonly separation: Separations;
  readonly planes: RasterPlaneStore;
  readonly compatibility: NativeCompatibility;
  readonly bbox: PdfRect;
  /** The image of each raster drawn so far, which the pages of several artboards share; undefined for one artboard. */
  readonly images: Map<RasterItem, PdfImage> | undefined;
  /** The shading of each gradient drawn so far, which every page shares. */
  readonly shadings: Map<Gradient, PdfShading>;
  /** Each font of page text embedded so far, which every page shares. */
  readonly fonts: Map<OpenTypeFont, PdfFont>;
}

const number = coordinateNumber;

// ISO 32000-1:2008, 8.5.2.1: each m begins a new subpath of the one current path, and h closes the subpath it ends, so an open subpath is left without it: a fill closes it implicitly (8.5.3.1), W encloses the area a fill would (8.5.4), and S treats its unconnected ends by the line cap (8.5.3.2).
const drawGeometry = (content: ContentBuilder, geometry: PathGeometry): void => {
  content.path((builder: PathBuilder) => {
    let path = builder;
    for (const subpath of geometry.subpaths) {
      path = path.moveTo(...subpath.start);
      for (const segment of cubicSegments(subpath)) {
        path = segment.kind === 'line' ? path.lineTo(...segment.to) : path.curveTo(...segment.control1, ...segment.control2, ...segment.to);
      }
      if (subpath.closed !== false) {
        path = path.close();
      }
    }
    return path;
  });
};

// ISO 32000-1:2008, 8.4.3.3 to 8.4.3.6: the line cap, line join, miter limit and dash, each set only where it differs from its initial value in 8.4.1, Table 52, so a stroke at those values writes no operator for them; a projecting cap is line cap style 2, which core names square.
const drawStrokeStyle = (content: ContentBuilder, { cap, join, miterLimit, dash }: Stroke): void => {
  if (cap === 'round') {
    content.lineCap('round');
  } else if (cap === 'projecting') {
    content.lineCap('square');
  }
  if (join !== undefined && join !== 'miter') {
    content.lineJoin(join);
  }
  if (miterLimit !== undefined && miterLimit !== 10) {
    content.miterLimit(miterLimit);
  }
  if (dash !== undefined && dash.array.length > 0) {
    content.dash([...dash.array], dash.phase);
  }
};

// The colour of a gradient stop as the native copy holds it, its components at ten digits and a tint counted down from full ink, so that a gradient read back is drawn in the same colours.
const stopInk = (color: GradientStopColor, separation: Separations): Pick<ShadingStop, 'color' | 'tint'> => {
  if (color.kind === 'spot') {
    return { color: separation.spot(color.spot), tint: roundSpotComponent(1 - roundSpotComponent(1 - (color.tint ?? 1))) };
  }
  const [c, m, y, k] = color.cmyk;
  return { color: cmyk(roundSpotComponent(c), roundSpotComponent(m), roundSpotComponent(y), roundSpotComponent(k)) };
};

// The shading of a gradient, both of whose ends go on past the ramp as Illustrator draws them, made once however many paths and pages paint it. ISO 32000-1:2008, 8.7.4.5.3 and 8.7.4.5.4.
const shadingOf = (gradient: Gradient, { document, separation, shadings }: PageResources): PdfShading => {
  let shading = shadings.get(gradient);
  if (shading === undefined) {
    const ramp = pageRamp(gradient);
    const stops = ramp.stops.map(({ offset, midpoint, color }) => ({
      offset,
      ...stopInk(color, separation),
      ...(midpoint === undefined ? null : { midpoint }),
    }));
    shading = document.shading({ ...ramp, stops, extend: [true, true] });
    shadings.set(gradient, shading);
  }
  return shading;
};

const setPaint = (content: ContentBuilder, separation: Separations, paint: Paint, channel: 'fill' | 'stroke'): void => {
  const color = paint.kind === 'process' ? cmyk(...paint.cmyk) : paint.kind === 'spot' ? separation.spot(paint.spot) : separation.registration();
  const tint = paint.kind === 'process' ? undefined : (paint.tint ?? 1);
  if (channel === 'fill') {
    if (tint === undefined) {
      content.fillColor(color);
    } else {
      content.fillColor(color, tint);
    }
  } else if (tint === undefined) {
    content.strokeColor(color);
  } else {
    content.strokeColor(color, tint);
  }
};

const drawPath = (content: ContentBuilder, item: PathItem, resources: PageResources): void => {
  const { separation } = resources;
  const fillPaint = item.fill?.paint;
  // ISO 32000-1:2008, 8.7.4.2: sh paints the whole clip, so the path, which has no stroke, clips to the area its fill would paint.
  if (fillPaint?.kind === 'gradient') {
    content.save();
    drawGeometry(content, item.geometry);
    content.clip(item.geometry.fillRule ?? 'nonzero');
    content.shading(shadingOf(fillPaint.gradient, resources));
    content.restore();
    return;
  }
  content.save();
  content.graphicsState({ overprintFill: item.fill?.overprint ?? false, overprintStroke: item.stroke?.overprint ?? false, overprintMode: 1 });
  if (fillPaint !== undefined) {
    setPaint(content, separation, fillPaint, 'fill');
  }
  if (item.stroke !== undefined) {
    setPaint(content, separation, item.stroke.paint, 'stroke');
    content.lineWidth(item.stroke.width);
    drawStrokeStyle(content, item.stroke);
  }
  drawGeometry(content, item.geometry);
  // ISO 32000-1:2008, 8.5.3.1, Table 60 and 8.5.3.3: f and B fill by the nonzero winding number rule, f* and B* by the even-odd rule; S strokes every subpath alike.
  const rule = item.geometry.fillRule ?? 'nonzero';
  if (item.fill === undefined) {
    content.stroke();
  } else if (item.stroke === undefined) {
    content.fill(rule);
  } else {
    content.fillAndStroke(rule);
  }
  content.restore();
};

// The colour space and samples of a raster's image XObject, DeviceCMYK or one component in a Separation, and whether the samples give 255 less each ink amount rather than the ink amounts.
const rasterColor = (
  item: RasterItem,
  resources: PageResources,
): { readonly colorSpace: 'DeviceCMYK' | Separation; readonly samples: RasterSamples; readonly complement: boolean } => {
  const { color } = item;
  switch (color.space) {
    case 'gray': {
      throw new IllustratorUnsupportedFeatureError('a drawn page cannot paint a gray raster', 'illustrator-raster-gray');
    }
    case 'cmyk': {
      return { colorSpace: 'DeviceCMYK', samples: color.samples, complement: false };
    }
    case 'spot': {
      return {
        colorSpace: resources.separation.spot(color.spot),
        samples: color.samples ?? resources.planes.fullTint(item.width, item.height, resources.compatibility),
        complement: color.samplesAre === 'complement',
      };
    }
    case 'process': {
      const plate = swatchPlate(color.swatch.cmyk);
      if (plate === undefined) {
        throw new IllustratorUnsupportedFeatureError('a raster can tint a process swatch of one plate only', 'illustrator-raster-process-swatch');
      }
      return { colorSpace: resources.separation.spot(plateSpot(color.swatch, plate)), samples: color.samples, complement: color.samplesAre === 'complement' };
    }
    default: {
      throw new UnsupportedFeatureError('unknown Illustrator raster colour space');
    }
  }
};

// The form of compatibility 17 shares each compressed plane with the native copy, and rasters of the same planes share one image. The other form compresses arrays of ink amounts for the page alone, and takes a plane as it is. Complement samples always go through the planes, which the native copy of compatibility 17 shares, and their Separation image has Decode [1 0], so that it paints the ink amounts (ISO 32000-1:2008, 8.9.5.2 and 8.6.6.4).
const rasterImage = (item: RasterItem, resources: PageResources): PdfImage => {
  const { document, planes, compatibility } = resources;
  const { width, height, alpha } = item;
  const { colorSpace, samples, complement } = rasterColor(item, resources);
  if (compatibility === 'pdf' && !complement && isUint8Array(samples) && isUint8Array(alpha)) {
    return document.image({ width, height, bitsPerComponent: 8, colorSpace, samples, softMask: { width, height, samples: alpha } });
  }
  const color = planes.plane(samples, { width, height, components: colorSpace === 'DeviceCMYK' ? 4 : 1 });
  return document.image({
    source: planes.image(color, alpha === undefined ? undefined : planes.plane(alpha, { width, height, components: 1 }), complement ? 'inverted' : 'default'),
    colorSpace,
  });
};

const drawRaster = (content: ContentBuilder, item: RasterItem, resources: PageResources): void => {
  content.save();
  const image = resources.images?.get(item) ?? rasterImage(item, resources);
  resources.images?.set(item, image);
  // ISO 32000-1:2008, 8.6.7 and 11.7.4.5: an image paints with the nonstroking overprint in effect.
  if (item.color.space === 'spot' && item.color.overprint === true) {
    content.graphicsState({ overprintFill: true, overprintStroke: false, overprintMode: 1 });
  }
  content.image(image, item.matrix === undefined ? [item.bounds.width, 0, 0, item.bounds.height, item.bounds.x, item.bounds.y] : [...item.matrix]);
  content.restore();
};

// ISO 32000-1:2008, 9.3.6, Table 106: text rendering mode 0 fills the glyphs, as the paths they stand for are filled.
const drawText = (
  content: ContentBuilder,
  { items }: Group,
  { text, font, fontSize, matrix, characterSpacing = 0 }: PageText,
  resources: PageResources,
): void => {
  const [outline] = items;
  const fill = outline?.kind === 'path' ? outline.fill : undefined;
  if (fill === undefined || fill.paint.kind === 'gradient') {
    throw new UnsupportedFeatureError('page text without the fill of its outlines');
  }
  content.save();
  content.graphicsState({ overprintFill: fill.overprint ?? false, overprintStroke: false, overprintMode: 1 });
  setPaint(content, resources.separation, fill.paint, 'fill');
  const handle = resources.fonts.get(font) ?? embedFont(resources.document, font);
  resources.fonts.set(font, handle);
  content.text(builder => {
    builder.font(handle, fontSize);
    builder.matrix(...matrix);
    if (characterSpacing !== 0) {
      builder.characterSpacing(characterSpacing);
    }
    builder.show(text);
  });
  content.restore();
};

const drawItem = (content: ContentBuilder, item: Item, resources: PageResources): void => {
  switch (item.kind) {
    case 'path': {
      drawPath(content, item, resources);
      break;
    }
    case 'clipGroup': {
      content.save();
      drawGeometry(content, item.clip);
      // ISO 32000-1:2008, 8.5.4, Table 61: W intersects the clip with the area the nonzero rule encloses, W* with the area the even-odd rule encloses.
      content.clip(item.clip.fillRule ?? 'nonzero');
      for (const child of item.items) {
        drawItem(content, child, resources);
      }
      content.restore();
      break;
    }
    case 'raster': {
      drawRaster(content, item, resources);
      break;
    }
    case 'group': {
      if (item.pageText !== undefined) {
        drawText(content, item, item.pageText, resources);
        break;
      }
      const isolated = item.isolated === true;
      const options = isolated
        ? { bbox: resources.bbox, isolated: true, knockout: false, colorSpace: 'DeviceCMYK' as const }
        : { bbox: resources.bbox, isolated: false, knockout: false };
      const group = resources.document.group(options, groupContent => {
        for (const child of item.items) {
          drawItem(groupContent, child, resources);
        }
      });
      content.save();
      const alpha = { fillAlpha: item.opacity ?? 1, strokeAlpha: item.opacity ?? 1 };
      // ISO 32000-1:2008, 11.6.6: the blend mode and alpha in effect at Do composite the group as a whole and are reset inside it, and the restore keeps them from what follows; Normal, the initial blend mode, is left unset, as before blend modes were written.
      content.graphicsState(item.blendMode === undefined || item.blendMode === 'Normal' ? alpha : { ...alpha, blendMode: item.blendMode });
      content.group(group, [1, 0, 0, 1, 0, 0]);
      content.restore();
      break;
    }
    default: {
      throw new UnsupportedFeatureError('unknown Illustrator item kind');
    }
  }
};

/**
 * Draws one CMYK page for each artboard of a document `prepareDocument` has validated, in the order of the artboards, with the visible layers as optional content, and returns the pages, each of which carries the private data.
 *
 * Each page's MediaBox is its artboard with the bleed around it and its TrimBox the artboard (ISO 32000-1:2008, 14.11.2), and its content is the layers moved by minus the artboard's corner. Each layer is one optional content group for the whole document, which every page's content names. With several artboards, each page draws only the items, and of a group or clipping group only those of its items, that paint inside its MediaBox, leaving out a clipping group that has items, none of which paint there, and its ArtBox encloses those items, or is its TrimBox where they enclose no area as written; a single artboard's page draws every item, and has no ArtBox where they enclose none inside the MediaBox.
 */
export const drawPage = (
  document: PdfDocument,
  model: IllustratorDocument,
  prepared: PreparedDocument,
  { planes = createRasterPlaneStore(), compatibility = 'pdf', fractionDigits = 5 }: DrawPageOptions = {},
): ReadonlyArray<PdfPage> => {
  const { left, right, top, bottom } = bleedSides(model);
  const spots = new Map<string, Separation>();
  const spotSeparation = (spot: SpotColor): Separation => {
    const name = pageColorantBytes(spot);
    const key = spotNameKey(name);
    let value = spots.get(key);
    if (value === undefined) {
      const { alternate } = spot;
      const [first, second, third] = alternate.components;
      const components = [roundSpotComponent(first), roundSpotComponent(second), roundSpotComponent(third)] as const;
      value = document.separation({
        name,
        alternate: alternate.space === 'rgb' ? rgb(...components) : cmyk(...components, roundSpotComponent(alternate.components[3])),
      });
      spots.set(key, value);
    }
    return value;
  };
  // ISO 32000-1:2008, 8.6.6.4: the colorant All paints its tint on every separation, process and spot, and the alternate, full ink on all four process colorants, stands in where separations are not produced. A spot can never name All, so this space is kept apart from theirs.
  let all: Separation | undefined;
  const separation: Separations = {
    spot: spotSeparation,
    registration: () => {
      all ??= document.separation({ name: 'All', alternate: cmyk(1, 1, 1, 1), allow: 'All' });
      return all;
    },
  };
  // core creates a new group on each call, so each layer's group is created where the first page names it and named again by every later page.
  const groups = new Map<number, PdfOptionalContentGroup>();
  const optionalContentGroup = (index: number, layer: Layer): PdfOptionalContentGroup => {
    let group = groups.get(index);
    if (group === undefined) {
      group = document.optionalContentGroup(layer.name);
      groups.set(index, group);
    }
    return group;
  };
  const several = model.artboards.length > 1;
  const written = (value: Coordinate): number => writtenNumber(value, fractionDigits);
  // Each item is measured once, however many artboards there are.
  const measured = several ? model.layers.map(layer => (layer.visible === false ? [] : measureItems(layer.items, fractionDigits))) : [];
  const images = several ? new Map<RasterItem, PdfImage>() : undefined;
  const shadings = new Map<Gradient, PdfShading>();
  const fonts = new Map<OpenTypeFont, PdfFont>();
  const pages = boardPages(model, fractionDigits).map(({ x, y, width, height, mediaWidth, mediaHeight, move, frame }): PdfPage => {
    const mediaBox = rect(pt(0), pt(0), mediaWidth, mediaHeight);
    // The layers with only the items the page draws.
    const drawn = measured.map(items => itemsOnPage(items, frame));
    const pageLayers = several ? model.layers.map((layer, index) => ({ ...layer, items: (drawn[index] ?? []).map(({ item }) => item) })) : model.layers;
    const art = several ? unionBounds(drawn.flat().map(({ bounds }) => bounds)) : prepared.bounds;
    const { minX, minY, maxX, maxY } = art ?? { minX: number(x), minY: number(y), maxX: number(x) + number(width), maxY: number(y) + number(height) };
    const x0 = Math.max(0, number(left) + minX - number(x));
    const y0 = Math.max(0, number(bottom) + minY - number(y));
    const x1 = Math.min(number(mediaWidth), number(left) + maxX - number(x));
    const y1 = Math.min(number(mediaHeight), number(bottom) + maxY - number(y));
    const trimBox = rect(coordinateLength(left), coordinateLength(bottom), add(coordinateLength(left), width), add(coordinateLength(bottom), height));
    const options: PageOptions = {
      mediaBox,
      cropBox: mediaBox,
      bleedBox: mediaBox,
      trimBox,
      group: { colorSpace: 'DeviceCMYK' },
    };
    // ISO 32000-1:2008, 14.11.2.1: the edges are compared as the page writes them, since an ArtBox they give no area is none.
    if (written(x1) > written(x0) && written(y1) > written(y0)) {
      options.artBox = rect(pt(x0), pt(y0), pt(x1), pt(y1));
    } else if (several) {
      options.artBox = trimBox;
    }
    const pdfPage = document.addPage(options);
    // ISO 32000-1:2008, 8.10.2, Table 95: a form's BBox is in form space, the user space its content is drawn in, which is the model's, so it is the MediaBox moved by the artboard's corner.
    const bbox = rect(
      subtract(x, coordinateLength(left)),
      subtract(y, coordinateLength(bottom)),
      add(add(x, width), coordinateLength(right)),
      add(add(y, height), coordinateLength(top)),
    );
    const resources: PageResources = { document, separation, planes, compatibility, bbox, images, shadings, fonts };
    pdfPage.draw(content => {
      content.transform(1, 0, 0, 1, move[0], move[1]);
      for (const [index, layer] of pageLayers.entries()) {
        if (layer.visible === false) {
          continue;
        }
        const { items } = layer;
        content.optionalContent(optionalContentGroup(index, layer), drawing => {
          if (layer.opacity === undefined || layer.opacity === 1) {
            for (const item of items) {
              drawItem(drawing, item, resources);
            }
            return;
          }
          // An opacity group of no items would draw nothing, so a page that draws none of the layer's items writes none.
          if (several && items.length === 0) {
            return;
          }
          drawItem(drawing, { kind: 'group', opacity: layer.opacity, items }, resources);
        });
      }
    });
    return pdfPage;
  });
  // ISO 32000-1:2008, 8.11.4.3, Table 101, Order: a viewer presents the groups in the order of this array. Illustrator's Layers panel lists the topmost layer first, and files saved by Illustrator at compatibility 17 write Order the same way, so the groups, which the first page creates bottom first, are named in reverse.
  if (groups.size > 0) {
    document.optionalContentOrder([...groups.values()].toReversed());
  }
  return pages;
};
