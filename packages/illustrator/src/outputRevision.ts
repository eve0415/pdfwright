/**
 * For the documents this package's revision test pins, identical input and options produce identical bytes in every supported runtime while this revision stays the same.
 *
 * The pinned artwork contains clipping, isolated groups, a group under Multiply, layer opacity and locking, spot and process paths, and CMYK and spot rasters.
 * `layered` uses built-in Zstandard compression, `layeredRawBlocks` uses raw blocks with an artboard top-left origin, and `layeredExternalFrame` normalizes a supplied single-segment Zstandard frame.
 * `strokeStyles` strokes closed paths with each line cap and join, a miter limit below the default and dashes with phases.
 * `openPaths` strokes, fills and clips by open subpaths, one beside a closed subpath.
 * `artboards` places the artwork on three artboards, one page each.
 * `platedCompatibility17` adds a raster that tints a process swatch and uses the native form of compatibility 17.
 * `attachedCompatibility17` attaches the native copy of that artwork with `attachIllustratorData` to a page core drew, saved in full.
 * `registration` paints a fill at 0.3 and a stroke at 1 in registration under a localized name, beside a spot fill and a raster that tints a process swatch.
 * `matrixRasters` places CMYK rasters by matrices upright, mirrored each way, turned a quarter each way, turned 30 degrees and skewed, and a spot raster turned 30 degrees.
 * `curveBounds` fills one curve whose least y, between its ends, bounds the artwork, so that the bounds depend on how the cubic is rounded there.
 *
 * `fullTintCompatibility17` places a spot raster without samples beside a curve that is highest at a whole number, in the native form of compatibility 17.
 * `linearGradient` attaches a diagonal gradient over a curved outline.
 * Raise this revision whenever identical input and options produce different bytes, including when correcting the output.
 */
export const OUTPUT_REVISION: number = 12;
