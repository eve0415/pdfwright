import type { ByteView } from '../object/spanView.ts';
import type { ProgressiveScanComponent } from './jpegProgressive.ts';
import type { Component, Frame, ScanComponent, SegmentBounds } from './jpegSyntax.ts';
import type { HuffmanDefinition } from './jpegTables.ts';

import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';

import { byte, invalid, word } from './jpegSyntax.ts';
import { dcHuffmanTable, huffmanTable } from './jpegTables.ts';

export interface JpegFrame extends Frame {
  readonly sofHeight: number;
  readonly frameComponents: ReadonlyArray<{ readonly id: number; readonly horizontal: number; readonly vertical: number; readonly quantizationTable: number }>;
}

// The tables installed before a scan, which its header selects from.
interface InstalledTables {
  readonly quantization: ReadonlyArray<Uint16Array | undefined>;
  readonly dc: ReadonlyArray<HuffmanDefinition | undefined>;
  readonly ac: ReadonlyArray<HuffmanDefinition | undefined>;
}

// The tables, and whether each frame component has been in a scan.
interface SequentialScans extends InstalledTables {
  readonly scanned: ReadonlyArray<boolean>;
}

// The tables, and what the scans of a progressive frame leave for those after them, which `progressiveHeader` checks and updates.
interface ProgressiveScans extends InstalledTables {
  readonly quantizationChanges: ReadonlyArray<number>;
  readonly latched: Array<Uint16Array | undefined>;
  readonly latchedChanges: Array<number>;
  readonly approximation: Int8Array;
}

export const unsupported = (
  reason: 'jpeg-12-bit' | 'jpeg-arithmetic' | 'jpeg-color-transform' | 'jpeg-components' | 'jpeg-lossless' | 'jpeg-process',
): never => {
  throw new UnsupportedFeatureError(`JPEG feature is unsupported: ${reason}`, reason);
};

export const checkFrameMarker = (marker: number): void => {
  if (marker === 0xcc || (marker >= 0xc9 && marker <= 0xcf)) {
    unsupported('jpeg-arithmetic');
  }
  if (marker === 0xc3 || marker === 0xc7) {
    unsupported('jpeg-lossless');
  }
  // ITU-T T.81 (1992), Table B.1: SOF5 and SOF6 are the differential sequential and progressive processes of hierarchical mode.
  if (marker === 0xc5 || marker === 0xc6 || marker === 0xc8 || marker === 0xf7) {
    unsupported('jpeg-process');
  }
};

const frameComponent = (data: ByteView, position: number): Component => {
  const id = byte(data, position);
  const factors = byte(data, position + 1);
  const horizontal = Math.floor(factors / 16);
  const vertical = factors % 16;
  const quantization = byte(data, position + 2);
  // ITU-T T.81 (1992), B.2.2: Hi and Vi are 1 to 4 and Tqi is 0 to 3.
  if (horizontal < 1 || horizontal > 4 || vertical < 1 || vertical > 4 || quantization > 3) {
    return invalid(position, 'frame component parameters are invalid');
  }
  return { id, horizontal, vertical, quantization };
};

// ITU-T T.81 (1992), B.2.2 and Table B.2 define SOF component identifiers, precision and sampling factors.
export const frameHeader = (data: ByteView, bounds: SegmentBounds): JpegFrame => {
  const { start, end } = bounds;
  if (end - start < 6) {
    return invalid(start, 'frame header is short');
  }
  const precision = byte(data, start);
  if (precision !== 8) {
    return unsupported('jpeg-12-bit');
  }
  const height = word(data, start + 1);
  const width = word(data, start + 3);
  const count = byte(data, start + 5);
  // ITU-T T.81 (1992), B.2.2: Nf is at least 1.
  if (count === 0) {
    return invalid(start + 5, 'frame has no components');
  }
  if (count !== 1 && count !== 3 && count !== 4) {
    return unsupported('jpeg-components');
  }
  if (width === 0 || end - start !== 6 + count * 3) {
    return invalid(start, 'frame geometry is invalid');
  }
  const components: Array<Component> = [];
  for (let index = 0; index < count; index++) {
    const position = start + 6 + index * 3;
    const component = frameComponent(data, position);
    if (components.some(item => item.id === component.id)) {
      return invalid(position, 'duplicate component identifier');
    }
    components.push(component);
  }
  const frameComponents = components.map(({ id, horizontal, vertical, quantization }) => ({ id, horizontal, vertical, quantizationTable: quantization }));
  const [only] = components;
  if (count === 1 && only !== undefined) {
    // ITU-T T.81 (1992), A.2.2: a scan of one component is non-interleaved, one data unit per MCU in raster order, and A.1.1 makes a lone component the frame's own size whatever its factors.
    return { width, height, sofHeight: height, frameComponents, components: [{ ...only, horizontal: 1, vertical: 1 }], maxHorizontal: 1, maxVertical: 1 };
  }
  const maxHorizontal = Math.max(...components.map(component => component.horizontal));
  const maxVertical = Math.max(...components.map(component => component.vertical));
  return { width, height, sofHeight: height, frameComponents, components, maxHorizontal, maxVertical };
};

interface ScanSelector {
  readonly component: Component;
  readonly index: number;
  /** Td × 16 + Ta. */
  readonly selector: number;
  readonly position: number;
}

// ITU-T T.81 (1992), B.2.3 and Table B.3: Ns is 1 to 4, Ls is 6 + 2 × Ns, and each scan component is a frame component, once, in the frame header's order.
const scanSelectors = (data: ByteView, bounds: SegmentBounds, frame: Frame): Array<ScanSelector> => {
  const { start, end } = bounds;
  const count = byte(data, start);
  if (count < 1 || count > 4 || end - start !== 1 + count * 2 + 3) {
    return invalid(start, 'scan header length is invalid');
  }
  const selectors: Array<ScanSelector> = [];
  for (let index = 0; index < count; index++) {
    const position = start + 1 + index * 2;
    const id = byte(data, position);
    const frameIndex = frame.components.findIndex(item => item.id === id);
    const component = frame.components[frameIndex];
    if (component === undefined || frameIndex <= (selectors.at(-1)?.index ?? -1)) {
      return invalid(position, 'scan component is invalid');
    }
    selectors.push({ component, index: frameIndex, selector: byte(data, position + 1), position });
  }
  // ITU-T T.81 (1992), B.2.3: an interleaved scan's MCU holds at most 10 data units of the scan's components; a non-interleaved scan has no such bound.
  if (count > 1 && selectors.reduce((sum, selected) => sum + selected.component.horizontal * selected.component.vertical, 0) > 10) {
    return invalid(start, 'interleaved MCU exceeds 10 data units');
  }
  return selectors;
};

export const scanHeader = (data: ByteView, bounds: SegmentBounds, state: SequentialScans, frame: Frame): Array<ScanComponent> => {
  const { end } = bounds;
  const { quantization, dc, ac, scanned } = state;
  const components = scanSelectors(data, bounds, frame).map(({ component, index, selector, position }): ScanComponent => {
    // ITU-T T.81 (1992), 3.1.116 and 4.10: a sequential process codes each component completely within a single scan.
    if (scanned[index] === true) {
      return invalid(position, 'component is coded in an earlier scan');
    }
    // ITU-T T.81 (1992), B.2.3 and B.2.4: a scan uses the Huffman tables installed when its SOS marker is read, and B.2.2: a component uses the quantization table installed when its scan starts.
    const dcTable = dcHuffmanTable(dc[Math.floor(selector / 16)]);
    const acTable = huffmanTable(ac[selector % 16]);
    const quantizationTable = quantization[component.quantization];
    if (dcTable === undefined || acTable === undefined || quantizationTable === undefined) {
      return invalid(position, 'scan table is missing');
    }
    return { component, index, dc: dcTable, ac: acTable, quantization: quantizationTable };
  });
  // ITU-T T.81 (1992), B.2.3 and Table B.3: a sequential scan has Ss 0, Se 63 and Ah, Al 0.
  if (byte(data, end - 3) !== 0 || byte(data, end - 2) !== 63 || byte(data, end - 1) !== 0) {
    return invalid(end - 3, 'sequential scan parameters are invalid');
  }
  return components;
};

export interface ProgressiveHeader {
  readonly components: Array<ProgressiveScanComponent>;
  readonly spectralStart: number;
  readonly spectralEnd: number;
  readonly high: number;
  readonly low: number;
}

/**
 * Reads a progressive scan header and checks it against the scans before it, recording the bit position it leaves each coefficient at.
 * ITU-T T.81 (1992), Table B.3: Ss is 0 to 63, Se is Ss to 63 and 0 when Ss is 0, Ah and Al are 0 to 13, and Td and Ta are 0 to 3. G.1.1.1.1: only DC scans interleave components, and a component's first DC scan precedes its AC scans. G.1.1.1.2: a band's first scan has Ah 0, and each later scan has Ah equal to the Al before it and improves the precision by one bit. B.2.4: the quantization table is not altered between progressive scans of a component.
 */
export const progressiveHeader = (data: ByteView, bounds: SegmentBounds, state: ProgressiveScans, frame: Frame): ProgressiveHeader => {
  const { end } = bounds;
  const selectors = scanSelectors(data, bounds, frame);
  const spectralStart = byte(data, end - 3);
  const spectralEnd = byte(data, end - 2);
  const high = byte(data, end - 1) >> 4;
  const low = byte(data, end - 1) & 15;
  const dc = spectralStart === 0;
  if (spectralEnd > 63 || spectralEnd < spectralStart || (dc && spectralEnd !== 0) || high > 13 || low > 13 || (high !== 0 && low !== high - 1)) {
    return invalid(end - 3, 'progressive scan parameters are invalid');
  }
  if (!dc && selectors.length > 1) {
    return invalid(end - 3, 'AC scan interleaves components');
  }
  const { approximation, latched, latchedChanges, quantization, quantizationChanges } = state;
  const components = selectors.map(({ component, index, selector, position }): ProgressiveScanComponent => {
    const dcSelector = selector >> 4;
    const acSelector = selector & 15;
    const dcTable = dc && high === 0 ? dcHuffmanTable(state.dc[dcSelector]) : undefined;
    const acTable = dc ? undefined : huffmanTable(state.ac[acSelector]);
    if (dcSelector > 3 || acSelector > 3 || (dc && high === 0 && dcTable === undefined) || (!dc && acTable === undefined)) {
      return invalid(position, 'scan table is missing');
    }
    const table = quantization[component.quantization];
    const changes = quantizationChanges[component.quantization] ?? 0;
    if (latched[index] === undefined) {
      if (table === undefined) {
        return invalid(position, 'scan table is missing');
      }
      latched[index] = table;
      latchedChanges[index] = changes;
    } else if (latchedChanges[index] !== changes) {
      return invalid(position, 'quantization table changed between scans of a component');
    }
    const base = index * 64;
    if (!dc && approximation[base] === -1) {
      return invalid(position, 'AC scan precedes the first DC scan of its component');
    }
    for (let zigzag = spectralStart; zigzag <= spectralEnd; zigzag++) {
      if ((approximation[base + zigzag] ?? -1) !== (high === 0 ? -1 : high)) {
        return invalid(
          position,
          high === 0 ? 'coefficient is coded in an earlier first scan' : 'refinement does not follow the previous scan of its coefficient',
        );
      }
      approximation[base + zigzag] = low;
    }
    return { component, index, dc: dcTable, ac: acTable };
  });
  return { components, spectralStart, spectralEnd, high, low };
};
