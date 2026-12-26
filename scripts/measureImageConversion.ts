import { readFile } from 'node:fs/promises';

import { imageConversionFixture, measureImageConversion } from '../packages/core/src/colorConvert/testing/performanceFixture.ts';
import { parseIccProfile } from '../packages/core/src/icc/iccProfile.ts';

const sourceBytes = await readFile(new URL('../tests/fixtures/icc/sRGB.icm', import.meta.url));
const outputBytes = await readFile(new URL('../tests/fixtures/icc/fogra28l.icc', import.meta.url));
const source = parseIccProfile(sourceBytes);
const output = parseIccProfile(outputBytes);
const result = await measureImageConversion(imageConversionFixture(), { source, output });
process.stdout.write(`${JSON.stringify(result)}\n`);
