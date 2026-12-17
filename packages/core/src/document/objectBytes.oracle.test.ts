import { execFile } from 'node:child_process';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execPath } from 'node:process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const run = promisify(execFile);

// The soft and hard RLIMIT_AS (POSIX.1-2024, setrlimit) the child runs under, in KiB as `ulimit -v` takes it: 1.5 GiB. Measured on Node 26, the child has mapped about 1.15 GiB under this limit once it has loaded the library, which leaves about 370 MiB.
const ADDRESS_SPACE_KIB = 1_572_864;

// 768 MiB of string bytes, more than the room the limit leaves, so that a load that held the string only once would still be refused.
const STRING_BYTES = 805_306_368;

const MAX_OBJECT_BYTES = 16_777_216;

// 1.75 GiB, which leaves about 645 MiB once the child has loaded the library. Measured on Node 26.13, a load of a string of HELD_STRING_BYTES peaked at 1,716 to 1,750 MB of the 1,879 MB the limit allows, about 180 MB of it the pages read and not yet collected, and the chunks and joined copy of the same string were refused in every run.
const HELD_ADDRESS_SPACE_KIB = 1_835_008;

// 352 MiB, which the room under HELD_ADDRESS_SPACE_KIB holds once and not twice.
const HELD_STRING_BYTES = 369_098_752;

// With the library argv[2], in mode argv[3], for a literal string of argv[4] decoded bytes that starts with an escape: 'load' loads, through a RandomAccessSource that generates its bytes on each read, a file whose trailer holds the string, crossing many pages, with the maxObjectBytes argv[5] when given and the processed allowances past the file; 'join' writes as many bytes into chunks that double from 256 bytes to 64 KiB and joins them into one array, as a string was held before it was read in two passes. Prints one line holding the soft address-space limit and the address space mapped before the work, in bytes, then one holding what the work threw, or `loaded` or `joined`.
const CHILD = `
import { readFileSync } from 'node:fs';
const [moduleUrl, mode, stringBytes, maxObjectBytes] = process.argv.slice(2);
const { loadDocument } = await import(moduleUrl);
const length = Number(stringBytes);
const encode = text => Uint8Array.from(text, character => character.codePointAt(0));
const bodies = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[]/Count 0>>'];
let head = '%PDF-1.7\\n';
const offsets = bodies.map((body, index) => {
  const offset = head.length;
  head += String(index + 1) + ' 0 obj\\n' + body + '\\nendobj\\n';
  return offset;
});
const entries = offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \\n').join('');
const prefix = encode(head + 'xref\\n0 3\\n0000000000 65535 f \\n' + entries + 'trailer\\n<</Size 3/Root 1 0 R/X (\\\\n');
const fill = length - 1;
const suffix = encode(')>>\\nstartxref\\n' + String(head.length) + '\\n%%EOF\\n');
const source = {
  byteLength: prefix.length + fill + suffix.length,
  read(offset, target) {
    for (let index = 0; index < target.length; ) {
      const at = offset + index;
      if (at < prefix.length) {
        const part = prefix.subarray(at, at + target.length - index);
        target.set(part, index);
        index += part.length;
      } else if (at < prefix.length + fill) {
        const end = Math.min(target.length, index + prefix.length + fill - at);
        target.fill(0x61, index, end);
        index = end;
      } else {
        const part = suffix.subarray(at - prefix.length - fill, at - prefix.length - fill + target.length - index);
        target.set(part, index);
        index += part.length;
      }
    }
    return target.length;
  },
};
const limit = readFileSync('/proc/self/limits', 'utf8').split('\\n').find(line => line.startsWith('Max address space'))?.split(/\\s+/u)[3];
const mapped = Number(/^VmSize:\\s+(\\d+) kB$/mu.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]) * 1024;
console.log(limit + ' ' + String(mapped));
const options = { maxProcessedBytes: 2 ** 40, maxLoadProcessedBytes: 2 ** 40 };
try {
  if (mode === 'join') {
    const chunks = [];
    let total = 0;
    for (let size = 256; total < length; size = Math.min(2 * size, 65536)) {
      const chunk = new Uint8Array(Math.min(size, length - total)).fill(0x61);
      chunks.push(chunk);
      total += chunk.length;
    }
    const joined = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
      joined.set(chunk, at);
      at += chunk.length;
    }
    console.log('joined');
  } else {
    loadDocument(source, maxObjectBytes === undefined ? options : { ...options, maxObjectBytes: Number(maxObjectBytes) });
    console.log('loaded');
  }
} catch (error) {
  console.log(error.name + ' ' + error.reason + ' ' + String(error.cause instanceof RangeError));
}
`;

// The lines a child run in `mode` under an address-space limit of `limitKib` printed, then `heap out of memory` when V8 ended it for want of address space for its heap, which it can meet before an array is refused.
const runChild = async (child: string, limitKib: number, mode: 'load' | 'join', stringBytes: number, ...cap: ReadonlyArray<string>): Promise<Array<string>> => {
  const moduleUrl = pathToFileURL(path.join(import.meta.dirname, '..', 'index.ts')).href;
  const command = ['-c', `ulimit -v ${String(limitKib)} || exit 3; exec "$0" "$@"`, execPath, child, moduleUrl, mode, String(stringBytes), ...cap];
  try {
    const { stdout } = await run('sh', command, { maxBuffer: 1024 * 1024 });
    return stdout.trim().split('\n');
  } catch (error: unknown) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'stdout' in error &&
      typeof error.stdout === 'string' &&
      'stderr' in error &&
      typeof error.stderr === 'string'
    ) {
      return [...error.stdout.trim().split('\n'), ...(error.stderr.includes('JavaScript heap out of memory') ? ['heap out of memory'] : [])];
    }
    throw error;
  }
};

// What `runChild` prints when the engine refuses an array: the library's ResourceLimitError over the engine's RangeError, the engine's RangeError itself in the child's own code, or V8 ending the child.
const REFUSED = /^(?:ResourceLimitError (?:source-read-)?allocation-failed true|RangeError undefined false|heap out of memory)$/u;

// Linux only: the child reads its limit from /proc/self/limits and its mapped address space from /proc/self/status, and what it can allocate depends on the address space a 64-bit V8 reserves. A shell that cannot set the limit fails the test rather than skipping it.
describe('a long string under an address-space limit', () => {
  it('refuses the string with max-object-bytes inside a limit that the same load without maxObjectBytes cannot pass', async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-object-bytes-'));
    const child = path.join(directory.path, 'load.mjs');
    await writeFile(child, CHILD);
    const [capped, uncapped] = [
      await runChild(child, ADDRESS_SPACE_KIB, 'load', STRING_BYTES, String(MAX_OBJECT_BYTES)),
      await runChild(child, ADDRESS_SPACE_KIB, 'load', STRING_BYTES),
    ];
    const [limit = Number.NaN, mapped = Number.NaN] = (uncapped[0] ?? '').split(' ').map(Number);
    expect(limit).toBe(ADDRESS_SPACE_KIB * 1024);
    expect(limit - mapped, 'The limit must leave less room than the string, so that no load can hold it.').toBeLessThan(STRING_BYTES);
    expect([capped[0]?.split(' ')[0], capped[1], capped.length]).toStrictEqual([String(limit), 'ResourceLimitError max-object-bytes false', 2]);
    expect([uncapped[1], uncapped.length]).toStrictEqual([expect.stringMatching(REFUSED), 2]);
  }, 120_000);

  // ISO 32000-1:2008, 7.3.4.2 sets no length for a literal string, so a string read in two passes is held once, in one array of its decoded length (CWE-770).
  it('loads a string held once inside a limit that holding it twice, as chunks and their joined copy, cannot pass', async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-object-bytes-'));
    const child = path.join(directory.path, 'load.mjs');
    await writeFile(child, CHILD);
    const [loaded, joined] = [
      await runChild(child, HELD_ADDRESS_SPACE_KIB, 'load', HELD_STRING_BYTES),
      await runChild(child, HELD_ADDRESS_SPACE_KIB, 'join', HELD_STRING_BYTES),
    ];
    const [limit = Number.NaN, mapped = Number.NaN] = (loaded[0] ?? '').split(' ').map(Number);
    expect(limit).toBe(HELD_ADDRESS_SPACE_KIB * 1024);
    expect(
      [limit - mapped > HELD_STRING_BYTES, limit - mapped < 2 * HELD_STRING_BYTES],
      'The limit must leave room for the string once and not twice.',
    ).toStrictEqual([true, true]);
    expect([loaded[1], loaded.length]).toStrictEqual(['loaded', 2]);
    expect([joined[0]?.split(' ')[0], joined[1], joined.length]).toStrictEqual([String(limit), expect.stringMatching(REFUSED), 2]);
  }, 120_000);
});
