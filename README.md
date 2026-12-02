# webm-opus-to-ogg

Turn a browser `MediaRecorder` WebM/Opus recording into an Ogg/Opus file that Telegram's
`sendVoice` accepts, in plain TypeScript, without re-encoding and without ffmpeg.

[![CI](https://github.com/Kaamchor-Solutions/webm-opus-to-ogg/actions/workflows/ci.yml/badge.svg)](https://github.com/Kaamchor-Solutions/webm-opus-to-ogg/actions/workflows/ci.yml)

## The problem

Chrome and Firefox record audio with `MediaRecorder` as WebM with Opus inside. Telegram's
Bot API plays a `sendVoice` upload as a voice note only when it is OGG/Opus (or MP3 or M4A).
Send it the browser's WebM and it is refused or shown as a plain file.

The audio itself does not need to change. The Opus packets are the same in WebM and in Ogg;
only the box around them differs. This package reads the Opus packets out of the WebM (EBML)
file and writes them back as Ogg pages (RFC 7845), with correct granule positions and page
checksums. No codec, no native binary, no child process, and no runtime dependencies. It runs
in Node and in the browser.

## Install

```sh
npm install webm-opus-to-ogg
```

ESM only, with TypeScript types.

## Usage

In the browser, record and upload:

```ts
const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
const recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
const chunks: Blob[] = [];
recorder.ondataavailable = (event) => chunks.push(event.data);
recorder.onstop = () =>
  fetch("/voice", { method: "POST", body: new Blob(chunks, { type: "audio/webm" }) });
recorder.start();
// later: recorder.stop();
```

On the server (Node 22+), rewrap and send to Telegram:

```ts
import { webmOpusToOgg } from "webm-opus-to-ogg";

export async function sendRecording(webm: Uint8Array, botToken: string, chatId: string) {
  const ogg = webmOpusToOgg(webm);
  if (!ogg) throw new Error("Not a WebM/Opus recording this package can rewrap");

  const form = new FormData();
  form.set("chat_id", chatId);
  form.set("duration", String(ogg.durationSeconds));
  form.set("voice", new Blob([ogg.bytes], { type: "audio/ogg" }), "voice.ogg");
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendVoice`, {
    method: "POST",
    body: form,
  });
  if (!response.ok) throw new Error(`sendVoice failed: ${response.status}`);
}
```

## API

### `webmOpusToOgg(input: Uint8Array): OggOpusRecording | null`

Returns `{ bytes, durationSeconds }`, where `bytes` is a complete Ogg/Opus file and
`durationSeconds` is the played length (packet samples less the Opus pre-skip), rounded to
whole seconds. Returns `null` when it cannot rewrap the input, so the caller can drop the
recording instead of storing bytes Telegram would refuse.

### `opusPacketSamples(packet: Uint8Array): number | null`

The number of 48 kHz samples one Opus packet carries, read from its TOC byte
(RFC 6716 section 3.1). `null` for an empty or malformed packet.

### `type OggOpusRecording = { bytes: Uint8Array; durationSeconds: number }`

## Limits

This is a container rewrap, nothing more. It does not decode, re-encode, resample, or
change the audio in any way.

It returns `null` for:

- input that does not start with an EBML header (not WebM/Matroska at all);
- a file whose first audio track is not Opus (for example Vorbis), or that has no valid
  `OpusHead` codec-private block;
- laced blocks (several frames packed into one block; `MediaRecorder` does not do this for Opus);
- a file with no audio packets;
- a single packet too large to fit one Ogg page (more than 255 lacing segments, about 64 KB).

Other things to know:

- A recording cut off mid-element (the tab closed while recording) keeps every complete
  block before the cut.
- One stream only: the first Opus track is used and any other track is ignored.
- The `OpusTags` header carries the vendor string `webm-opus-to-ogg` and no comments; any
  tags in the WebM are not copied.
- The whole file is held in memory; there is no streaming interface.

## Development

```sh
npm ci
npm test        # type check and vitest
npm run build   # emits dist/
```

The tests build small WebM files byte by byte the way a browser writes them, convert them,
and parse the Ogg pages back, checking header pages, granule positions, page sequence numbers
and CRCs.

This code was first written for VoxOps, a Telegram voice-note operations tool, where office
staff record task instructions in the web dashboard and the bot sends them to employees as
voice notes.

## Licence

MIT. See [LICENSE](LICENSE).

## Who builds this

Built by [Kaamchor](https://bekaamchor.com/?utm_source=github&utm_medium=readme&utm_campaign=webm-opus-to-ogg),
a small team that connects the tools a business already uses to AI, with a person keeping the
final say. If this looks like a problem you have,
[book a free 30-minute call](https://bekaamchor.com/contact?utm_source=github&utm_medium=readme&utm_campaign=webm-opus-to-ogg)
or write to [hello@bekaamchor.com](mailto:hello@bekaamchor.com).
More: [demos](https://github.com/Kaamchor-Solutions/demos) ·
[all Kaamchor repos](https://github.com/Kaamchor-Solutions).
