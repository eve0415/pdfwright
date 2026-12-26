import { createHash } from 'node:crypto';
import { glob, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { COPYRIGHT, SOURCES, VERSION, dataLines, header, joined, perCodePoint, readSource } from './unicodeData.ts';

const ROOT = path.join(import.meta.dirname, '..');

describe('dataLines', () => {
  it('reads a code point or a range and every field after it, and no comment or blank line', () => {
    expect(dataLines('# @missing: 0000..10FFFF; N\r\n\r\n0020 ; Zs # SPACE\r\n0915..0917    ; InCB; Consonant # Lo\n2F00;4E00# KANGXI\n')).toStrictEqual([
      { first: 0x20, last: 0x20, fields: ['Zs'] },
      { first: 0x9_15, last: 0x9_17, fields: ['InCB', 'Consonant'] },
      { first: 0x2f_00, last: 0x2f_00, fields: ['4E00'] },
    ]);
  });

  it.each(['0020', '0020 ;', 'SPACE ; Zs', '0020.. ; Zs', '0020 ; Zs Zl'])('refuses the line %j', line => {
    expect(() => dataLines(line)).toThrow(Error);
  });
});

describe('joined', () => {
  it('joins the adjacent code points of one value across the lines that give it, and leaves out the omitted value', () => {
    const lines = dataLines('0043 ; B\n0041 ; A\n0042 ; A\n0045 ; B\n0046 ; C\n');
    expect(
      joined(
        perCodePoint(lines, ([value]) => (value === 'C' ? undefined : value), ''),
        '',
      ),
    ).toStrictEqual(['41;42;A', '43;43;B', '45;45;B']);
  });
});

describe('readSource', () => {
  it('reads the pinned bytes, and refuses other bytes and a file without the pinned copyright line', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'unicode-data-'));
    try {
      const pinned = async (file: string, text: string, copyrighted: boolean) => {
        await writeFile(path.join(directory, file), text);
        return { file, url: `https://example.invalid/${file}`, sha256: createHash('sha256').update(text).digest('hex'), copyrighted };
      };
      const marked = await pinned('marked.txt', '# © 2026 Unicode®, Inc.\n0041 ; A\n', true);
      const bare = await pinned('bare.txt', '0041;A\n', false);
      const stale = await pinned('stale.txt', '# © 2001 Unicode, Inc.\n', true);
      await expect(Promise.all([readSource(directory, marked), readSource(directory, bare)])).resolves.toStrictEqual([
        '# © 2026 Unicode®, Inc.\n0041 ; A\n',
        '0041;A\n',
      ]);
      await expect(readSource(directory, stale)).rejects.toThrow('copyright');
      await expect(readSource(directory, { ...marked, sha256: bare.sha256 })).rejects.toThrow('sha256');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('generated tables', () => {
  it('each name the version and hashes pinned here', async () => {
    const pinned = new Set(header('', Object.values(SOURCES), '').filter(line => line.startsWith('// Source: ')));
    const generated: Array<string> = [];
    const stale: Array<string> = [];
    for await (const file of glob('packages/*/src/**/*.ts', { cwd: ROOT })) {
      const lines = (await readFile(path.join(ROOT, file), 'utf8')).split('\n');
      if (lines[0]?.endsWith('from the Unicode Character Database: do not edit.') !== true) {
        continue;
      }
      generated.push(path.basename(file));
      const sources = lines.filter(line => line.startsWith('// Source: '));
      if (sources.length === 0 || !sources.every(line => pinned.has(line))) {
        stale.push(path.basename(file));
      }
    }
    expect([generated.toSorted(), stale]).toStrictEqual([
      [
        'combiningClasses.ts',
        'eastAsianWidth.ts',
        'equivalentIdeographs.ts',
        'graphemeBreakProperties.ts',
        'graphemeBreakTestCases.ts',
        'lineBreakProperties.ts',
        'lineBreakTestCases.ts',
        'unicodeScripts.ts',
        'verticalOrientation.ts',
      ],
      [],
    ]);
  });
});

describe('documentation', () => {
  it('gives in the notices of core the address, version and hash of every pinned file, and its copyright line', async () => {
    const lines = (await readFile(path.join(ROOT, 'packages/core/THIRD-PARTY-NOTICES.md'), 'utf8')).split('\n');
    const sources = lines.filter(line => line.startsWith('- Source: <https://www.unicode.org/Public/'));
    expect(sources.toSorted()).toStrictEqual(
      Object.values(SOURCES)
        .map(({ url, sha256 }) => `- Source: <${url}>, Unicode ${VERSION} (sha256 \`${sha256}\`).`)
        .toSorted(),
    );
    expect(lines).toContain(`- Copyright: "${COPYRIGHT}".`);
  });

  it('names no other Unicode version in full in the Markdown files or in library source', async () => {
    const naming: Array<string> = [];
    const stale: Array<string> = [];
    for await (const file of glob(['README.md', 'docs/**/*.md', 'packages/*/*.md', 'packages/*/src/**/*.ts'], { cwd: ROOT })) {
      if (file.endsWith('.test.ts')) {
        continue;
      }
      const versions = [...(await readFile(path.join(ROOT, file), 'utf8')).matchAll(/\bUnicode (\d+\.\d+\.\d+)/gu)].map(([, version]) => version);
      if (versions.length > 0) {
        naming.push(file);
      }
      if (versions.some(version => version !== VERSION)) {
        stale.push(file);
      }
    }
    expect(naming).toStrictEqual(expect.arrayContaining(['README.md', 'packages/core/README.md', 'packages/core/src/font/lineBreak/lineBreaks.ts']));
    expect(stale).toStrictEqual([]);
  });
});
