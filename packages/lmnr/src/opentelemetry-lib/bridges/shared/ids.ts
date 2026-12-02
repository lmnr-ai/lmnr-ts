/**
 * Deterministic OTel ids for spans a bridge builds from a source SDK's
 * records, so a record's children (and late halves of the same record) find
 * it without coordination. Port of lmnr-python's `bridges/shared/ids.py`;
 * both compute the same values.
 */

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

/**
 * 64-bit FNV-1a of `text`'s lowercase UTF-8 bytes as 16 hex chars, never 0
 * (an invalid OTel id). Same as lmnr-python's `fnv1a_64`.
 */
export const fnv1a64 = (text: string): string => {
  let value = FNV_OFFSET;
  for (const byte of Buffer.from(String(text).toLowerCase(), "utf8")) {
    value = ((value ^ BigInt(byte)) * FNV_PRIME) & MASK_64;
  }
  return (value || 1n).toString(16).padStart(16, "0");
};
