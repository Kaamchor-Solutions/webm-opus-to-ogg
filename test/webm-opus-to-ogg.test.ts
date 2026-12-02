import { describe, expect, it } from "vitest";
import { opusPacketSamples, webmOpusToOgg } from "../src/index.js";
import { buildWebmOpus, opusHead, opusPacket } from "./helpers/webm-fixture.js";

type OggPage = {
  headerType: number;
  granule: number;
  sequence: number;
  crc: number;
  packets: Uint8Array[];
  raw: Uint8Array;
};

function readPages(bytes: Uint8Array): OggPage[] {
  const pages: OggPage[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
    expect(new TextDecoder().decode(bytes.subarray(offset, offset + 4))).toBe("OggS");
    const segments = bytes[offset + 26];
    const lacing = Array.from(bytes.subarray(offset + 27, offset + 27 + segments));
    let cursor = offset + 27 + segments;
    const packets: Uint8Array[] = [];
    let length = 0;
    for (const value of lacing) {
      length += value;
      if (value < 255) {
        packets.push(bytes.subarray(cursor, cursor + length));
        cursor += length;
        length = 0;
      }
    }
    pages.push({
      headerType: bytes[offset + 5],
      granule: view.getUint32(6, true) + view.getUint32(10, true) * 0x1_0000_0000,
      sequence: view.getUint32(18, true),
      crc: view.getUint32(22, true),
      packets,
      raw: bytes.subarray(offset, cursor),
    });
    offset = cursor;
  }
  return pages;
}

function crc(bytes: Uint8Array): number {
  const copy = bytes.slice();
  copy.fill(0, 22, 26);
  let value = 0;
  for (const byte of copy) {
    value ^= byte << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
    }
    value >>>= 0;
  }
  return value;
}

describe("webmOpusToOgg", () => {
  it("rewraps a MediaRecorder recording as Ogg/Opus with header pages, granules, and valid CRCs", () => {
    const packets = Array.from({ length: 100 }, (_, index) => opusPacket(index));
    const result = webmOpusToOgg(buildWebmOpus({ packets }));

    expect(result).not.toBeNull();
    const pages = readPages(result!.bytes);
    expect(new TextDecoder().decode(pages[0].packets[0].subarray(0, 8))).toBe("OpusHead");
    expect(Array.from(pages[0].packets[0])).toEqual(opusHead());
    expect(pages[0].headerType).toBe(0x02);
    expect(new TextDecoder().decode(pages[1].packets[0].subarray(0, 8))).toBe("OpusTags");
    expect(pages.at(-1)!.headerType).toBe(0x04);
    expect(pages.at(-1)!.granule).toBe(100 * 960);
    expect(pages.map((page) => page.sequence)).toEqual(pages.map((_, index) => index));
    for (const page of pages) expect(page.crc).toBe(crc(page.raw));

    const audio = pages.slice(2).flatMap((page) => page.packets);
    expect(audio.map((packet) => Array.from(packet))).toEqual(packets);
    // 100 x 20 ms less the 312-sample pre-skip.
    expect(result!.durationSeconds).toBe(2);
  });

  it("splits audio across pages at the 255-segment lacing limit", () => {
    const packets = Array.from({ length: 300 }, () => opusPacket(1, 300));
    const pages = readPages(webmOpusToOgg(buildWebmOpus({ packets }))!.bytes);

    expect(pages.length).toBeGreaterThan(3);
    expect(pages.slice(2).flatMap((page) => page.packets)).toHaveLength(300);
    const granules = pages.slice(2).map((page) => page.granule);
    expect(granules).toEqual([...granules].sort((a, b) => a - b));
  });

  it("refuses what it cannot rewrap rather than guessing", () => {
    expect(webmOpusToOgg(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(webmOpusToOgg(buildWebmOpus({ packets: [opusPacket()], codec: "A_VORBIS" }))).toBeNull();
    expect(webmOpusToOgg(buildWebmOpus({ packets: [opusPacket()], head: null }))).toBeNull();
    expect(webmOpusToOgg(buildWebmOpus({ packets: [opusPacket()], lacing: true }))).toBeNull();
    expect(webmOpusToOgg(buildWebmOpus({ packets: [] }))).toBeNull();
  });

  it("keeps the complete blocks of a recording cut off mid-element", () => {
    const whole = buildWebmOpus({ packets: [opusPacket(1), opusPacket(2), opusPacket(3)] });
    const result = webmOpusToOgg(whole.subarray(0, whole.length - 10));

    expect(result).not.toBeNull();
    expect(readPages(result!.bytes).slice(2).flatMap((page) => page.packets)).toHaveLength(2);
  });
});

describe("opusPacketSamples", () => {
  it("reads frame size and count from the TOC byte", () => {
    expect(opusPacketSamples(new Uint8Array([0xf8]))).toBe(960); // CELT 20 ms, one frame
    expect(opusPacketSamples(new Uint8Array([0xf9]))).toBe(1920); // two frames
    expect(opusPacketSamples(new Uint8Array([0x18]))).toBe(2880); // SILK 60 ms
    expect(opusPacketSamples(new Uint8Array([0xfb, 0x03]))).toBe(2880); // code 3, three frames
    expect(opusPacketSamples(new Uint8Array([0xfb, 0x00]))).toBeNull();
    expect(opusPacketSamples(new Uint8Array([]))).toBeNull();
  });
});
