import { borrowBytes } from '../bytes/fixedBytes.ts';

/** An MD5 hash fed its input in pieces, which gives the digest of the pieces joined in the order they were fed (RFC 1321, 3). */
export interface Md5 {
  /** Feeds the next piece of the input and returns the same hash. A value that is not a Uint8Array or Uint8ClampedArray throws InvalidArgumentError with reason `invalid-stream-data`. */
  update: (bytes: Uint8Array) => Md5;
  /** Returns the 16-byte digest of every piece fed so far, and leaves the hash able to take more. */
  digest: () => Uint8Array<ArrayBuffer>;
}

// RFC 1321, 3.3 initializes the four-word buffer; 3.4 processes each 16-word block with four rounds.
const processBlocks = (state: Uint32Array, view: DataView, end: number): void => {
  let stateA = state[0] ?? 0;
  let stateB = state[1] ?? 0;
  let stateC = state[2] ?? 0;
  let stateD = state[3] ?? 0;
  for (let block = 0; block < end; block += 64) {
    const x0 = view.getInt32(block, true);
    const x1 = view.getInt32(block + 4, true);
    const x2 = view.getInt32(block + 8, true);
    const x3 = view.getInt32(block + 12, true);
    const x4 = view.getInt32(block + 16, true);
    const x5 = view.getInt32(block + 20, true);
    const x6 = view.getInt32(block + 24, true);
    const x7 = view.getInt32(block + 28, true);
    const x8 = view.getInt32(block + 32, true);
    const x9 = view.getInt32(block + 36, true);
    const x10 = view.getInt32(block + 40, true);
    const x11 = view.getInt32(block + 44, true);
    const x12 = view.getInt32(block + 48, true);
    const x13 = view.getInt32(block + 52, true);
    const x14 = view.getInt32(block + 56, true);
    const x15 = view.getInt32(block + 60, true);

    let a = stateA;
    let b = stateB;
    let c = stateC;
    let d = stateD;

    // Round 1.
    a = (a + (d ^ (b & (c ^ d))) + x0 + 0xd7_6a_a4_78) | 0;
    a = (b + ((a << 7) | (a >>> 25))) | 0;
    d = (d + (c ^ (a & (b ^ c))) + x1 + 0xe8_c7_b7_56) | 0;
    d = (a + ((d << 12) | (d >>> 20))) | 0;
    c = (c + (b ^ (d & (a ^ b))) + x2 + 0x24_20_70_db) | 0;
    c = (d + ((c << 17) | (c >>> 15))) | 0;
    b = (b + (a ^ (c & (d ^ a))) + x3 + 0xc1_bd_ce_ee) | 0;
    b = (c + ((b << 22) | (b >>> 10))) | 0;
    a = (a + (d ^ (b & (c ^ d))) + x4 + 0xf5_7c_0f_af) | 0;
    a = (b + ((a << 7) | (a >>> 25))) | 0;
    d = (d + (c ^ (a & (b ^ c))) + x5 + 0x47_87_c6_2a) | 0;
    d = (a + ((d << 12) | (d >>> 20))) | 0;
    c = (c + (b ^ (d & (a ^ b))) + x6 + 0xa8_30_46_13) | 0;
    c = (d + ((c << 17) | (c >>> 15))) | 0;
    b = (b + (a ^ (c & (d ^ a))) + x7 + 0xfd_46_95_01) | 0;
    b = (c + ((b << 22) | (b >>> 10))) | 0;
    a = (a + (d ^ (b & (c ^ d))) + x8 + 0x69_80_98_d8) | 0;
    a = (b + ((a << 7) | (a >>> 25))) | 0;
    d = (d + (c ^ (a & (b ^ c))) + x9 + 0x8b_44_f7_af) | 0;
    d = (a + ((d << 12) | (d >>> 20))) | 0;
    c = (c + (b ^ (d & (a ^ b))) + x10 + 0xff_ff_5b_b1) | 0;
    c = (d + ((c << 17) | (c >>> 15))) | 0;
    b = (b + (a ^ (c & (d ^ a))) + x11 + 0x89_5c_d7_be) | 0;
    b = (c + ((b << 22) | (b >>> 10))) | 0;
    a = (a + (d ^ (b & (c ^ d))) + x12 + 0x6b_90_11_22) | 0;
    a = (b + ((a << 7) | (a >>> 25))) | 0;
    d = (d + (c ^ (a & (b ^ c))) + x13 + 0xfd_98_71_93) | 0;
    d = (a + ((d << 12) | (d >>> 20))) | 0;
    c = (c + (b ^ (d & (a ^ b))) + x14 + 0xa6_79_43_8e) | 0;
    c = (d + ((c << 17) | (c >>> 15))) | 0;
    b = (b + (a ^ (c & (d ^ a))) + x15 + 0x49_b4_08_21) | 0;
    b = (c + ((b << 22) | (b >>> 10))) | 0;

    // Round 2.
    a = (a + ((d & b) | (~d & c)) + x1 + 0xf6_1e_25_62) | 0;
    a = (b + ((a << 5) | (a >>> 27))) | 0;
    d = (d + ((c & a) | (~c & b)) + x6 + 0xc0_40_b3_40) | 0;
    d = (a + ((d << 9) | (d >>> 23))) | 0;
    c = (c + ((b & d) | (~b & a)) + x11 + 0x26_5e_5a_51) | 0;
    c = (d + ((c << 14) | (c >>> 18))) | 0;
    b = (b + ((a & c) | (~a & d)) + x0 + 0xe9_b6_c7_aa) | 0;
    b = (c + ((b << 20) | (b >>> 12))) | 0;
    a = (a + ((d & b) | (~d & c)) + x5 + 0xd6_2f_10_5d) | 0;
    a = (b + ((a << 5) | (a >>> 27))) | 0;
    d = (d + ((c & a) | (~c & b)) + x10 + 0x02_44_14_53) | 0;
    d = (a + ((d << 9) | (d >>> 23))) | 0;
    c = (c + ((b & d) | (~b & a)) + x15 + 0xd8_a1_e6_81) | 0;
    c = (d + ((c << 14) | (c >>> 18))) | 0;
    b = (b + ((a & c) | (~a & d)) + x4 + 0xe7_d3_fb_c8) | 0;
    b = (c + ((b << 20) | (b >>> 12))) | 0;
    a = (a + ((d & b) | (~d & c)) + x9 + 0x21_e1_cd_e6) | 0;
    a = (b + ((a << 5) | (a >>> 27))) | 0;
    d = (d + ((c & a) | (~c & b)) + x14 + 0xc3_37_07_d6) | 0;
    d = (a + ((d << 9) | (d >>> 23))) | 0;
    c = (c + ((b & d) | (~b & a)) + x3 + 0xf4_d5_0d_87) | 0;
    c = (d + ((c << 14) | (c >>> 18))) | 0;
    b = (b + ((a & c) | (~a & d)) + x8 + 0x45_5a_14_ed) | 0;
    b = (c + ((b << 20) | (b >>> 12))) | 0;
    a = (a + ((d & b) | (~d & c)) + x13 + 0xa9_e3_e9_05) | 0;
    a = (b + ((a << 5) | (a >>> 27))) | 0;
    d = (d + ((c & a) | (~c & b)) + x2 + 0xfc_ef_a3_f8) | 0;
    d = (a + ((d << 9) | (d >>> 23))) | 0;
    c = (c + ((b & d) | (~b & a)) + x7 + 0x67_6f_02_d9) | 0;
    c = (d + ((c << 14) | (c >>> 18))) | 0;
    b = (b + ((a & c) | (~a & d)) + x12 + 0x8d_2a_4c_8a) | 0;
    b = (c + ((b << 20) | (b >>> 12))) | 0;

    // Round 3.
    a = (a + (b ^ c ^ d) + x5 + 0xff_fa_39_42) | 0;
    a = (b + ((a << 4) | (a >>> 28))) | 0;
    d = (d + (a ^ b ^ c) + x8 + 0x87_71_f6_81) | 0;
    d = (a + ((d << 11) | (d >>> 21))) | 0;
    c = (c + (d ^ a ^ b) + x11 + 0x6d_9d_61_22) | 0;
    c = (d + ((c << 16) | (c >>> 16))) | 0;
    b = (b + (c ^ d ^ a) + x14 + 0xfd_e5_38_0c) | 0;
    b = (c + ((b << 23) | (b >>> 9))) | 0;
    a = (a + (b ^ c ^ d) + x1 + 0xa4_be_ea_44) | 0;
    a = (b + ((a << 4) | (a >>> 28))) | 0;
    d = (d + (a ^ b ^ c) + x4 + 0x4b_de_cf_a9) | 0;
    d = (a + ((d << 11) | (d >>> 21))) | 0;
    c = (c + (d ^ a ^ b) + x7 + 0xf6_bb_4b_60) | 0;
    c = (d + ((c << 16) | (c >>> 16))) | 0;
    b = (b + (c ^ d ^ a) + x10 + 0xbe_bf_bc_70) | 0;
    b = (c + ((b << 23) | (b >>> 9))) | 0;
    a = (a + (b ^ c ^ d) + x13 + 0x28_9b_7e_c6) | 0;
    a = (b + ((a << 4) | (a >>> 28))) | 0;
    d = (d + (a ^ b ^ c) + x0 + 0xea_a1_27_fa) | 0;
    d = (a + ((d << 11) | (d >>> 21))) | 0;
    c = (c + (d ^ a ^ b) + x3 + 0xd4_ef_30_85) | 0;
    c = (d + ((c << 16) | (c >>> 16))) | 0;
    b = (b + (c ^ d ^ a) + x6 + 0x04_88_1d_05) | 0;
    b = (c + ((b << 23) | (b >>> 9))) | 0;
    a = (a + (b ^ c ^ d) + x9 + 0xd9_d4_d0_39) | 0;
    a = (b + ((a << 4) | (a >>> 28))) | 0;
    d = (d + (a ^ b ^ c) + x12 + 0xe6_db_99_e5) | 0;
    d = (a + ((d << 11) | (d >>> 21))) | 0;
    c = (c + (d ^ a ^ b) + x15 + 0x1f_a2_7c_f8) | 0;
    c = (d + ((c << 16) | (c >>> 16))) | 0;
    b = (b + (c ^ d ^ a) + x2 + 0xc4_ac_56_65) | 0;
    b = (c + ((b << 23) | (b >>> 9))) | 0;

    // Round 4.
    a = (a + (c ^ (b | ~d)) + x0 + 0xf4_29_22_44) | 0;
    a = (b + ((a << 6) | (a >>> 26))) | 0;
    d = (d + (b ^ (a | ~c)) + x7 + 0x43_2a_ff_97) | 0;
    d = (a + ((d << 10) | (d >>> 22))) | 0;
    c = (c + (a ^ (d | ~b)) + x14 + 0xab_94_23_a7) | 0;
    c = (d + ((c << 15) | (c >>> 17))) | 0;
    b = (b + (d ^ (c | ~a)) + x5 + 0xfc_93_a0_39) | 0;
    b = (c + ((b << 21) | (b >>> 11))) | 0;
    a = (a + (c ^ (b | ~d)) + x12 + 0x65_5b_59_c3) | 0;
    a = (b + ((a << 6) | (a >>> 26))) | 0;
    d = (d + (b ^ (a | ~c)) + x3 + 0x8f_0c_cc_92) | 0;
    d = (a + ((d << 10) | (d >>> 22))) | 0;
    c = (c + (a ^ (d | ~b)) + x10 + 0xff_ef_f4_7d) | 0;
    c = (d + ((c << 15) | (c >>> 17))) | 0;
    b = (b + (d ^ (c | ~a)) + x1 + 0x85_84_5d_d1) | 0;
    b = (c + ((b << 21) | (b >>> 11))) | 0;
    a = (a + (c ^ (b | ~d)) + x8 + 0x6f_a8_7e_4f) | 0;
    a = (b + ((a << 6) | (a >>> 26))) | 0;
    d = (d + (b ^ (a | ~c)) + x15 + 0xfe_2c_e6_e0) | 0;
    d = (a + ((d << 10) | (d >>> 22))) | 0;
    c = (c + (a ^ (d | ~b)) + x6 + 0xa3_01_43_14) | 0;
    c = (d + ((c << 15) | (c >>> 17))) | 0;
    b = (b + (d ^ (c | ~a)) + x13 + 0x4e_08_11_a1) | 0;
    b = (c + ((b << 21) | (b >>> 11))) | 0;
    a = (a + (c ^ (b | ~d)) + x4 + 0xf7_53_7e_82) | 0;
    a = (b + ((a << 6) | (a >>> 26))) | 0;
    d = (d + (b ^ (a | ~c)) + x11 + 0xbd_3a_f2_35) | 0;
    d = (a + ((d << 10) | (d >>> 22))) | 0;
    c = (c + (a ^ (d | ~b)) + x2 + 0x2a_d7_d2_bb) | 0;
    c = (d + ((c << 15) | (c >>> 17))) | 0;
    b = (b + (d ^ (c | ~a)) + x9 + 0xeb_86_d3_91) | 0;
    b = (c + ((b << 21) | (b >>> 11))) | 0;

    stateA = (stateA + a) | 0;
    stateB = (stateB + b) | 0;
    stateC = (stateC + c) | 0;
    stateD = (stateD + d) | 0;
  }
  state[0] = stateA;
  state[1] = stateB;
  state[2] = stateC;
  state[3] = stateD;
};

/** Starts an MD5 hash of input supplied in any number of pieces, holding at most one partial 64-byte block between calls. */
export const createMd5 = (): Md5 => {
  const state = Uint32Array.of(0x67_45_23_01, 0xef_cd_ab_89, 0x98_ba_dc_fe, 0x10_32_54_76);
  const pending = new Uint8Array(64);
  const pendingView = new DataView(pending.buffer);
  let pendingLength = 0;
  let totalLength = 0;
  const hash: Md5 = {
    update: piece => {
      const bytes = borrowBytes(piece);
      totalLength += bytes.length;
      let offset = 0;
      if (pendingLength > 0) {
        offset = Math.min(64 - pendingLength, bytes.length);
        pending.set(bytes.subarray(0, offset), pendingLength);
        pendingLength += offset;
        if (pendingLength < 64) {
          return hash;
        }
        processBlocks(state, pendingView, 64);
        pendingLength = 0;
      }
      const whole = Math.floor((bytes.length - offset) / 64) * 64;
      if (whole > 0) {
        processBlocks(state, new DataView(bytes.buffer, bytes.byteOffset + offset, whole), whole);
      }
      pendingLength = bytes.length - offset - whole;
      if (pendingLength > 0) {
        pending.set(bytes.subarray(offset + whole));
      }
      return hash;
    },
    digest: () => {
      // RFC 1321, 3.1 and 3.2 append a one bit, zeros to 56 bytes modulo 64, then the 64-bit bit length in little-endian order.
      const final = new Uint8Array(pendingLength < 56 ? 64 : 128);
      final.set(pending.subarray(0, pendingLength));
      final[pendingLength] = 0x80;
      const view = new DataView(final.buffer);
      view.setUint32(final.length - 8, (totalLength % 0x20_00_00_00) * 8, true);
      view.setUint32(final.length - 4, Math.floor(totalLength / 0x20_00_00_00), true);
      const finalState = state.slice();
      processBlocks(finalState, view, final.length);
      const result = new Uint8Array(16);
      const output = new DataView(result.buffer);
      for (let word = 0; word < 4; word++) {
        output.setUint32(word * 4, finalState[word] ?? 0, true);
      }
      return result;
    },
  };
  return hash;
};

/** Returns the 16-byte MD5 digest of the input bytes. A value that is not a Uint8Array or Uint8ClampedArray throws InvalidArgumentError with reason `invalid-stream-data`. */
export const md5 = (data: Uint8Array): Uint8Array<ArrayBuffer> => createMd5().update(data).digest();
