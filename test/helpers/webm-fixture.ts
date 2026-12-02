/**
 * Builds a minimal WebM/Opus file the way a browser MediaRecorder writes one: Segment and
 * Cluster with unknown sizes, one Opus track, and one SimpleBlock per packet.
 */

function vintSize(length: number): number[] {
  if (length < 0x7f) return [0x80 | length];
  if (length < 0x3fff) return [0x40 | (length >> 8), length & 0xff];
  return [0x20 | (length >> 16), (length >> 8) & 0xff, length & 0xff];
}

function idBytes(id: number): number[] {
  const bytes: number[] = [];
  let value = id;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return bytes;
}

function element(id: number, payload: number[]): number[] {
  return [...idBytes(id), ...vintSize(payload.length), ...payload];
}

const UNKNOWN_SIZE = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];

export function opusHead(channels = 1, preSkip = 312): number[] {
  return [
    ...Array.from(new TextEncoder().encode("OpusHead")),
    1, channels, preSkip & 0xff, preSkip >> 8,
    0x80, 0xbb, 0x00, 0x00, // 48000 Hz input rate
    0, 0, // output gain
    0, // channel mapping family
  ];
}

/** A 20 ms CELT fullband mono packet (config 31, one frame): 960 samples at 48 kHz. */
export function opusPacket(fill = 0xaa, length = 40): number[] {
  return [0xf8, ...new Array<number>(length - 1).fill(fill)];
}

export function buildWebmOpus(options: {
  packets: number[][];
  codec?: string;
  head?: number[] | null;
  lacing?: boolean;
}): Uint8Array<ArrayBuffer> {
  const ebmlHeader = element(0x1a45dfa3, element(0x4282, Array.from(new TextEncoder().encode("webm"))));
  const trackEntry = element(0xae, [
    ...element(0xd7, [1]),
    ...element(0x86, Array.from(new TextEncoder().encode(options.codec ?? "A_OPUS"))),
    ...(options.head === null ? [] : element(0x63a2, options.head ?? opusHead())),
  ]);
  const tracks = element(0x1654ae6b, trackEntry);
  const blocks = options.packets.flatMap((packet, index) =>
    element(0xa3, [0x81, 0x00, index * 20, options.lacing ? 0x82 : 0x80, ...packet]));
  const cluster = [...idBytes(0x1f43b675), ...UNKNOWN_SIZE, ...element(0xe7, [0]), ...blocks];
  return new Uint8Array([
    ...ebmlHeader,
    ...idBytes(0x18538067), ...UNKNOWN_SIZE,
    ...tracks,
    ...cluster,
  ]);
}
