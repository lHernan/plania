/**
 * Exact length of an MP3 by walking its frames, so every device knows when a shared narration
 * ends (the playback clock and the "narrating" state depend on it). Null when it is not an MP3.
 */

// Bitrates in kbps by [MPEG-1 | MPEG-2/2.5] for Layer III.
const BITRATES = [
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
];
const SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG-1
  2: [22050, 24000, 16000], // MPEG-2
  0: [11025, 12000, 8000], // MPEG-2.5
};

function id3Size(bytes: Uint8Array): number {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
  return 10 + size + ((bytes[5] & 0x10) ? 10 : 0);
}

export function mp3DurationMs(bytes: Uint8Array): number | null {
  let offset = id3Size(bytes);
  let seconds = 0;
  let frames = 0;
  while (offset + 4 <= bytes.length) {
    const b1 = bytes[offset + 1];
    const b2 = bytes[offset + 2];
    if (bytes[offset] !== 0xff || (b1 & 0xe0) !== 0xe0) {
      offset += 1;
      continue;
    }
    const version = (b1 >> 3) & 0x03;
    const layer = (b1 >> 1) & 0x03;
    const bitrate = BITRATES[version === 3 ? 0 : 1][(b2 >> 4) & 0x0f] * 1000;
    const sampleRate = SAMPLE_RATES[version]?.[(b2 >> 2) & 0x03];
    if (layer !== 1 || !bitrate || !sampleRate) {
      offset += 1;
      continue;
    }
    const samples = version === 3 ? 1152 : 576;
    const padding = (b2 >> 1) & 0x01;
    const length = Math.floor((samples / 8) * bitrate / sampleRate) + padding;
    seconds += samples / sampleRate;
    frames += 1;
    offset += length;
  }
  return frames > 0 ? Math.round(seconds * 1000) : null;
}
