/**
 * Rewraps a browser MediaRecorder WebM/Opus recording as Ogg/Opus, without re-encoding.
 *
 * Telegram plays a `sendVoice` upload only as OGG/Opus, MP3, or M4A, and Chrome and Firefox
 * both record WebM. The Opus packets are identical in either container, so the conversion is a
 * container rewrite: read the OpusHead and each block's packet out of the EBML tree, and write
 * them back as Ogg pages (RFC 7845). Returns null for anything this does not understand — a
 * non-Opus track, laced blocks, a truncated element — so a caller can drop the recording rather
 * than store bytes Telegram would refuse.
 */

const EBML_HEADER = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_NUMBER = 0xd7;
const CODEC_ID = 0x86;
const CODEC_PRIVATE = 0x63a2;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;

// Walked into rather than skipped. MediaRecorder writes Segment and Cluster with an unknown
// size, so the walk never relies on a master's size: it reads the children in place and lets
// the next sibling's ID end the parent.
const MASTERS = new Set([SEGMENT, CLUSTER, TRACKS, TRACK_ENTRY, BLOCK_GROUP]);

const OPUS_SAMPLE_RATE_HZ = 48_000;
const MAX_SEGMENTS_PER_PAGE = 255;

export type OggOpusRecording = { bytes: Uint8Array; durationSeconds: number };

export function webmOpusToOgg(input: Uint8Array): OggOpusRecording | null {
  const parsed = readWebmOpus(input);
  if (!parsed) return null;
  const { head, packets } = parsed;
  if (!packets.length) return null;
  const preSkip = head[10] | (head[11] << 8);

  const serial = 0x566f7841; // Fixed: one logical stream per file, nothing to multiplex.
  const pages: Uint8Array[] = [];
  let sequence = 0;
  pages.push(oggPage([head], 0, serial, sequence++, 0x02));
  pages.push(oggPage([opusTags()], 0, serial, sequence++, 0x00));

  let granule = 0;
  let batch: Uint8Array[] = [];
  let segments = 0;
  for (let index = 0; index < packets.length; index += 1) {
    const packet = packets[index];
    const samples = opusPacketSamples(packet);
    if (samples === null) return null;
    const needed = Math.floor(packet.length / 255) + 1;
    if (needed > MAX_SEGMENTS_PER_PAGE) return null;
    if (segments + needed > MAX_SEGMENTS_PER_PAGE) {
      pages.push(oggPage(batch, granule, serial, sequence++, 0x00));
      batch = [];
      segments = 0;
    }
    batch.push(packet);
    segments += needed;
    granule += samples;
  }
  pages.push(oggPage(batch, granule, serial, sequence++, 0x04));

  const total = pages.reduce((sum, page) => sum + page.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const page of pages) {
    bytes.set(page, offset);
    offset += page.length;
  }
  const playedSamples = Math.max(0, granule - preSkip);
  return { bytes, durationSeconds: Math.round(playedSamples / OPUS_SAMPLE_RATE_HZ) };
}

function readWebmOpus(input: Uint8Array): { head: Uint8Array; packets: Uint8Array[] } | null {
  if (input.length < 4 || readId(input, 0)?.id !== EBML_HEADER) return null;

  let opusTrack: number | null = null;
  let head: Uint8Array | null = null;
  // Fields of the TrackEntry being read; committed when the next entry or a Cluster starts.
  let entry: { number: number | null; codec: string | null; codecPrivate: Uint8Array | null } | null = null;
  const commitEntry = () => {
    if (entry && opusTrack === null && entry.codec === "A_OPUS" && entry.number !== null) {
      opusTrack = entry.number;
      head = entry.codecPrivate;
    }
    entry = null;
  };
  const packets: Uint8Array[] = [];

  let offset = 0;
  while (offset < input.length) {
    const id = readId(input, offset);
    if (!id) return null;
    const size = readSize(input, offset + id.length);
    if (!size) return null;
    const start = offset + id.length + size.length;

    if (MASTERS.has(id.id)) {
      if (id.id === TRACK_ENTRY) {
        commitEntry();
        entry = { number: null, codec: null, codecPrivate: null };
      } else if (id.id === CLUSTER) {
        commitEntry();
      }
      offset = start;
      continue;
    }
    // A leaf must say how long it is; only masters may leave their size open.
    if (size.value === null) return null;
    const end = start + size.value;
    // MediaRecorder can stop mid-element when the tab closes; keep what was complete.
    if (end > input.length) break;
    const payload = input.subarray(start, end);

    if (entry && id.id === TRACK_NUMBER) entry.number = readUnsigned(payload);
    else if (entry && id.id === CODEC_ID) entry.codec = new TextDecoder().decode(payload);
    else if (entry && id.id === CODEC_PRIVATE) entry.codecPrivate = payload.slice();
    else if (id.id === SIMPLE_BLOCK || id.id === BLOCK) {
      commitEntry();
      if (opusTrack === null) return null;
      const track = readSize(payload, 0);
      if (!track || track.value === null) return null;
      const headerLength = track.length + 3;
      if (payload.length <= headerLength) return null;
      const flags = payload[track.length + 2];
      // Lacing packs several frames into one block. MediaRecorder never laces Opus, and
      // splitting laced frames is not worth carrying for a case that does not occur.
      if ((flags & 0x06) !== 0) return null;
      if (track.value === opusTrack) packets.push(payload.slice(headerLength));
    }
    offset = end;
  }
  commitEntry();

  const opusHead = head as Uint8Array | null;
  if (!opusHead || opusHead.length < 19 || new TextDecoder().decode(opusHead.subarray(0, 8)) !== "OpusHead") {
    return null;
  }
  return { head: opusHead, packets };
}

/** An element ID keeps its length-marker bits; IDs are at most four bytes. */
function readId(bytes: Uint8Array, offset: number): { id: number; length: number } | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  const length = first & 0x80 ? 1 : first & 0x40 ? 2 : first & 0x20 ? 3 : first & 0x10 ? 4 : 0;
  if (!length || offset + length > bytes.length) return null;
  let id = 0;
  for (let index = 0; index < length; index += 1) id = id * 256 + bytes[offset + index];
  return { id, length };
}

/** A size VINT drops its marker; all value bits set means "unknown". */
function readSize(bytes: Uint8Array, offset: number): { value: number | null; length: number } | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length += 1;
  if (length > 8 || offset + length > bytes.length) return null;
  let value = first & (0xff >> length);
  let allOnes = value === (0xff >> length);
  for (let index = 1; index < length; index += 1) {
    const byte = bytes[offset + index];
    if (byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  return { value: allOnes ? null : value, length };
}

function readUnsigned(bytes: Uint8Array): number {
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

/** Samples at 48 kHz carried by one Opus packet, from its TOC byte (RFC 6716 §3.1). */
export function opusPacketSamples(packet: Uint8Array): number | null {
  if (!packet.length) return null;
  const toc = packet[0];
  const config = toc >> 3;
  const frameSamples = config < 12
    ? [480, 960, 1920, 2880][config & 3]
    : config < 16
      ? [480, 960][config & 1]
      : [120, 240, 480, 960][config & 3];
  const code = toc & 3;
  let frames: number;
  if (code === 0) frames = 1;
  else if (code === 1 || code === 2) frames = 2;
  else {
    if (packet.length < 2) return null;
    frames = packet[1] & 0x3f;
    if (!frames) return null;
  }
  const samples = frameSamples * frames;
  // RFC 6716 caps a packet at 120 ms.
  return samples > 5760 ? null : samples;
}

function opusTags(): Uint8Array {
  const vendor = new TextEncoder().encode("webm-opus-to-ogg");
  const bytes = new Uint8Array(8 + 4 + vendor.length + 4);
  bytes.set(new TextEncoder().encode("OpusTags"), 0);
  new DataView(bytes.buffer).setUint32(8, vendor.length, true);
  bytes.set(vendor, 12);
  // User comment list length stays zero.
  return bytes;
}

function oggPage(
  packets: Uint8Array[],
  granule: number,
  serial: number,
  sequence: number,
  headerType: number,
): Uint8Array {
  const lacing: number[] = [];
  for (const packet of packets) {
    let remaining = packet.length;
    while (remaining >= 255) {
      lacing.push(255);
      remaining -= 255;
    }
    lacing.push(remaining);
  }
  const bodyLength = packets.reduce((sum, packet) => sum + packet.length, 0);
  const page = new Uint8Array(27 + lacing.length + bodyLength);
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  page[4] = 0; // stream structure version
  page[5] = headerType;
  view.setUint32(6, granule % 0x1_0000_0000, true);
  view.setUint32(10, Math.floor(granule / 0x1_0000_0000), true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  // CRC at 22..25 stays zero until computed over the whole page.
  page[26] = lacing.length;
  page.set(lacing, 27);
  let offset = 27 + lacing.length;
  for (const packet of packets) {
    page.set(packet, offset);
    offset += packet.length;
  }
  view.setUint32(22, oggCrc(page), true);
  return page;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** Ogg's CRC-32: polynomial 0x04C11DB7, no reflection, zero initial value and final XOR. */
function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
  return crc >>> 0;
}
