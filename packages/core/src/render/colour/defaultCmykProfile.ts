import type { IccProfile } from '../../icc/iccProfile.ts';

import { parseIccProfile } from '../../icc/iccProfile.ts';

import { DEFAULT_CMYK_PROFILE_HEX } from './defaultCmykProfileData.ts';

/**
 * The CMYK profile rendering converts DeviceCMYK through when neither a DefaultCMYK space nor the document's output intent characterises it: a corrected copy of CGATS001Compat-v2-micro.icc from Compact ICC Profiles, released under CC0 1.0, an input class profile holding one CMYK-to-Lab table.
 * Each call parses a new copy of its 8,464 bytes.
 */
export const defaultCmykProfile = (): IccProfile<ArrayBuffer> => {
  const bytes = new Uint8Array(DEFAULT_CMYK_PROFILE_HEX.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(DEFAULT_CMYK_PROFILE_HEX.slice(index * 2, index * 2 + 2), 16);
  }
  return parseIccProfile(bytes);
};
