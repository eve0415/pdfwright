/** The s15Fixed16Number at `offset` (ICC.1:2022, 4.6): a signed 32-bit integer of 65,536ths. */
export const s15Fixed16 = (view: DataView, offset: number): number => view.getInt32(offset) / 65_536;
