import type { ClipGroup, Group, IllustratorDocument, Item } from '../model/illustratorDocument.ts';

import { IllustratorValidationError } from '../error/illustratorValidationError.ts';

import { boardPages } from './boardPage.ts';
import { itemsOnPage, measureItems } from './pageItems.ts';

/**
 * The graphics state levels the visible page nests an item of a layer at opacity 1 in. ISO 32000-1:2008, Annex C, Table C.1 allows 28, of which core keeps one around the page's content, so 27 remain: a path and a clipping group spend one each, their q, a raster two, its q and the q the image operator writes around the image's matrix and Do (8.9.4), and a group three, its q, the q of the group's placement and the save Do makes (8.10.1); a layer below opacity 1 is drawn as a group too, and a group with page text spends one for the text and draws no items. They run out long before the 128 levels of `GROUP_NESTING_LIMIT`.
 */
export const PAGE_NESTING = { levels: 27, path: 1, raster: 2, clipGroup: 1, group: 3, pageText: 1 } as const;

// The groups and clipping groups around an item, outermost first, each with its place among its siblings.
type Containers = ReadonlyArray<{ readonly container: Group | ClipGroup; readonly index: number }>;

/**
 * Refuses a document `prepareDocument` has validated that holds an item the visible page draws nested past the levels of `PAGE_NESTING`, with IllustratorValidationError reason `illustrator-page-nesting` naming the first such item, a path, a raster, a group with page text or an empty clipping group.
 * An item the page does not draw, in a hidden layer or, with several artboards, on none of their pages, may nest deeper.
 */
export const refuseDeepItems = (model: IllustratorDocument, fractionDigits: number): void => {
  const frames = model.artboards.length === 1 ? undefined : boardPages(model, fractionDigits).map(({ frame }) => frame);
  // With several artboards, a page draws an item where it draws the item alone in its containers.
  const drawn = (item: Item, containers: Containers): boolean => {
    if (frames === undefined) {
      return true;
    }
    const nested = containers.reduceRight<Item>((child, { container }) => ({ ...container, items: [child] }), item);
    const measured = measureItems([nested], fractionDigits);
    return frames.some(frame => itemsOnPage(measured, frame).length > 0);
  };
  const check = (items: ReadonlyArray<Item>, { layer, containers, around }: { layer: number; containers: Containers; around: number }): void => {
    for (const [index, item] of items.entries()) {
      const isText = item.kind === 'group' && item.pageText !== undefined;
      const levels = around + PAGE_NESTING[isText ? 'pageText' : item.kind];
      if (!isText && (item.kind === 'group' || item.kind === 'clipGroup') && item.items.length > 0) {
        check(item.items, { layer, containers: [...containers, { container: item, index }], around: levels });
      } else if (levels > PAGE_NESTING.levels && drawn(item, containers)) {
        const path = [...containers.map(container => container.index), index].map(place => `.items[${String(place)}]`).join('');
        throw new IllustratorValidationError(
          `layers[${String(layer)}]${path} nests ${String(levels)} graphics state levels deep, and a drawn page has ${String(PAGE_NESTING.levels)} for artwork`,
          'illustrator-page-nesting',
        );
      }
    }
  };
  for (const [index, layer] of model.layers.entries()) {
    if (layer.visible !== false) {
      check(layer.items, { layer: index, containers: [], around: layer.opacity === undefined || layer.opacity === 1 ? 0 : PAGE_NESTING.group });
    }
  }
};
