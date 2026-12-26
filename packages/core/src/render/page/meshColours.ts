import type { Matrix } from '../../content/matrix.ts';
import type { Bounds } from '../path.ts';
import type { KeptBuffer, RenderMemory } from '../renderMemory.ts';
import type { MeshPlan, MeshWork, ShadeOptions, WholeMesh } from '../shading/shadeBand.ts';

import { allocate } from '../../error/allocation.ts';
import { isPaintRefusal } from '../../error/heldCount.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { currentMeter } from '../../operation/operation.ts';
import { bandPixels } from '../path.ts';
import { shadeBand } from '../shading/shadeBand.ts';

import { settled } from './paintColour.ts';
import { CELLS_PER_BYTE } from './renderCharges.ts';

/** The meshes, each under one matrix into one buffer, a call remembers the cost and the colours of: past them the one used least recently is forgotten. */
const KEPT_MESHES = 16;

// What drawing one mesh into one buffer has cost, and its colours over the whole buffer once they are made.
interface MeshRecord {
  /** The processed bytes the bands drawn since the last such colours charged. */
  spent: number;
  /** The processed bytes drawing the whole buffer would charge, undefined until a band is drawn. */
  whole: number | undefined;
  /** The render memory reading the mesh holds. */
  scratch: number;
  colours: (KeptBuffer & { readonly rgba: Uint8Array }) | undefined;
  /** The error reading the mesh ends with. */
  failed: Error | undefined;
}

// The parts of a mesh and of where it is drawn that its colours depend on.
const keyOf = (plan: MeshPlan, toDevice: Matrix, { left, top, right, bottom }: Bounds, { background, box }: ShadeOptions): string =>
  [plan.identity, toDevice.join(' '), [left, top, right, bottom].join(' '), background?.join(' '), box?.join(' ')].join('/');

/**
 * Draws the bands of the meshes one renderPage call paints, so that a mesh many glyphs or paths are painted in is not decoded and read for each of them.
 * A mesh is read whole to draw any part of it, so each band drawn costs that read. Once the bands drawn have charged as much as drawing the mesh over the whole buffer painted into would, it is drawn so once, and every later band copies its colours from there; a mesh painted once or twice, or small beside the buffer, is drawn band by band, and what a call charges for a mesh stays within about twice the less of the two ways.
 * The colours of a whole buffer, four bytes a pixel, are made only where they fit the render memory beside the mesh's data with nothing else dropped, and are kept only until another reservation needs their bytes (RenderMemory.keep); without them each band is drawn on its own, with the same colours.
 * A mesh that cannot be read fails again with the same error, unread.
 */
export class MeshColours {
  private readonly memory: RenderMemory;
  // Least recently used first.
  private readonly meshes = new Map<string, MeshRecord>();

  constructor(memory: RenderMemory) {
    this.memory = memory;
  }

  /** Writes the colours `plan` paints over `band` into `colours` as shadeBand does, `buffer` being the box of the buffer painted into, which holds the band. */
  shade(plan: MeshPlan, toDevice: Matrix, band: Bounds, buffer: Bounds, colours: Uint8Array, options: ShadeOptions, work: MeshWork): void {
    const mesh = this.recordOf(keyOf(plan, toDevice, buffer, options));
    if (mesh.failed !== undefined) {
      throw mesh.failed;
    }
    if (mesh.colours === undefined && mesh.whole !== undefined && mesh.spent >= mesh.whole) {
      this.drawWhole(mesh, plan, toDevice, buffer, options, work);
    }
    if (mesh.colours !== undefined) {
      work.cells(bandPixels(band));
      copyBand(mesh.colours.rgba, buffer, band, colours);
      return;
    }
    this.drawBand(mesh, plan, toDevice, band, buffer, colours, options, work);
  }

  /** Lets go of every mesh, when the call ends. */
  release(): void {
    for (const { colours } of this.meshes.values()) {
      if (colours !== undefined) {
        this.memory.forget(colours);
      }
    }
    this.meshes.clear();
  }

  private recordOf(key: string): MeshRecord {
    const known = this.meshes.get(key);
    const mesh = known ?? { spent: 0, whole: undefined, scratch: 0, colours: undefined, failed: undefined };
    this.meshes.delete(key);
    this.meshes.set(key, mesh);
    const [oldest] = this.meshes;
    if (this.meshes.size > KEPT_MESHES && oldest !== undefined) {
      const [oldestKey, { colours }] = oldest;
      this.meshes.delete(oldestKey);
      if (colours !== undefined) {
        this.memory.forget(colours);
      }
    }
    return mesh;
  }

  private drawBand(
    mesh: MeshRecord,
    plan: MeshPlan,
    toDevice: Matrix,
    band: Bounds,
    buffer: Bounds,
    colours: Uint8Array,
    options: ShadeOptions,
    work: MeshWork,
  ): void {
    // A mesh whose data the memory has refused is refused again before it is decoded.
    this.memory.ensure(mesh.scratch);
    const whole: WholeMesh | undefined = mesh.whole === undefined ? { box: buffer, cells: bandPixels(buffer), bytes: 0 } : undefined;
    let scratch = 0;
    const meter = currentMeter();
    const before = meter.used;
    try {
      shadeBand(
        plan,
        toDevice,
        band,
        colours,
        options,
        {
          charge: bytes => {
            work.charge(bytes);
          },
          cells: count => {
            work.cells(count);
          },
          withBytes: (bytes, use) => {
            scratch += bytes;
            mesh.scratch = Math.max(mesh.scratch, scratch);
            return work.withBytes(bytes, use);
          },
        },
        whole,
      );
    } catch (error: unknown) {
      if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
        mesh.failed = settled(error);
      }
      throw error;
    }
    const charged = meter.used - before;
    mesh.spent += charged;
    if (whole !== undefined) {
      mesh.whole = charged + whole.bytes + whole.cells / CELLS_PER_BYTE;
    }
  }

  // Draws the mesh over the whole buffer and keeps its colours, or leaves it to be drawn band by band where the memory has no room for them.
  private drawWhole(mesh: MeshRecord, plan: MeshPlan, toDevice: Matrix, buffer: Bounds, options: ShadeOptions, work: MeshWork): void {
    const bytes = 4 * bandPixels(buffer);
    if (!this.memory.fits(bytes + mesh.scratch)) {
      return;
    }
    mesh.spent = 0;
    const rgba = allocate(Uint8Array, bytes, 'the colours of a mesh over the buffer painted into');
    try {
      this.memory.withBytes(bytes, () => {
        shadeBand(plan, toDevice, buffer, rgba, options, work);
      });
    } catch (error: unknown) {
      // What the document's caches took while the mesh was decoded can leave its data no room.
      if (error instanceof ResourceLimitError && (error.reason === 'max-render-bytes' || isPaintRefusal(error))) {
        return;
      }
      throw error;
    }
    const colours = {
      bytes,
      rgba,
      drop: (): void => {
        mesh.colours = undefined;
      },
    };
    if (this.memory.keep(colours)) {
      mesh.colours = colours;
    }
  }
}

// Copies the pixels of `band` from `from`, four bytes for each pixel of `box`, into `to`, four for each of the band.
const copyBand = (from: Uint8Array, box: Bounds, band: Bounds, to: Uint8Array): void => {
  const width = (band.right - band.left) * 4;
  const stride = (box.right - box.left) * 4;
  let at = 0;
  for (let y = band.top; y < band.bottom; y++) {
    const row = (y - box.top) * stride + (band.left - box.left) * 4;
    to.set(from.subarray(row, row + width), at);
    at += width;
  }
};
