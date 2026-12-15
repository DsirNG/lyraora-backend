/** Inspect bounded GIF blocks without decoding pixels or trusting provider MIME labels. */
export function inspectAnimatedGif(bytes: Uint8Array): { frameCount: number; durationMs: number; width: number; height: number } {
  const fail = (): never => { throw new Error("Invalid animated GIF"); };
  if (bytes.length < 14 || !["GIF87a", "GIF89a"].includes(new TextDecoder().decode(bytes.subarray(0, 6)))) fail();
  const word = (offset: number) => bytes[offset] | bytes[offset + 1] << 8;
  const width = word(6), height = word(8);
  if (!width || !height || width * height > 16_777_216) fail();
  let offset = 13 + (bytes[10] & 128 ? 3 * (1 << ((bytes[10] & 7) + 1)) : 0);
  let frameCount = 0, durationMs = 0, delay = 0;
  const blocks = () => {
    let total = 0;
    while (offset < bytes.length) {
      const length = bytes[offset++];
      if (!length) return total;
      if (offset + length > bytes.length) fail();
      offset += length;
      total += length;
    }
    return fail();
  };
  while (offset < bytes.length) {
    const marker = bytes[offset++];
    if (marker === 0x3b) {
      if (frameCount < 2 || !durationMs || offset !== bytes.length) fail();
      return { frameCount, durationMs, width, height };
    }
    if (marker === 0x21) {
      const label = bytes[offset++];
      if (label === 0xf9) {
        if (offset + 6 > bytes.length || bytes[offset] !== 4 || bytes[offset + 5] !== 0) fail();
        delay = word(offset + 2) * 10;
        offset += 6;
      } else blocks();
    } else if (marker === 0x2c) {
      if (offset + 9 > bytes.length) fail();
      const frameWidth = word(offset + 4), frameHeight = word(offset + 6);
      if (!frameWidth || !frameHeight || word(offset) + frameWidth > width || word(offset + 2) + frameHeight > height) fail();
      const packed = bytes[offset + 8];
      offset += 9 + (packed & 128 ? 3 * (1 << ((packed & 7) + 1)) : 0);
      const codeSize = bytes[offset++];
      if (codeSize < 2 || codeSize > 8 || !blocks()) fail();
      if (++frameCount > 16) fail();
      durationMs += delay;
      delay = 0;
    } else fail();
  }
  return fail();
}
