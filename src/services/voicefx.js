/**
 * voicefx — pure-JS voice effects baked into a recorded WAV (LPCM) clip.
 *
 * The app records voice notes as 16-bit mono PCM WAV so the samples can be
 * processed here without any native DSP module. The chosen effect is baked
 * into the audio at send time, so every recipient hears it (mirrors the web
 * app, which rendered the effect with OfflineAudioContext before upload).
 *
 *   applyEffect(base64Wav, fx) -> { base64, duration }
 *
 * fx: 'none' | 'deep' | 'high' | 'robot'
 *   deep  — resample slower (rate 0.78): lower pitch, like the web's "deep".
 *   robot — ring modulation + light tremolo: metallic Dalek voice.
 *
 * decodeWav / encodeWav are exported for tests.
 */

import { b64 as encodeB64, unb64 as decodeB64 } from '../utils/helpers';

function b64ToBytes(str) {
  const buf = decodeB64(str); // ArrayBuffer
  return new Uint8Array(buf);
}

function bytesToB64(bytes) {
  return encodeB64(bytes);
}

// Parse a canonical 16-bit PCM WAV. Scans chunks so it tolerates extra headers.
export function decodeWav(base64) {
  const bytes = b64ToBytes(base64);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, false) !== 0x52494646 /* RIFF */) throw new Error('not RIFF');
  if (dv.getUint32(8, false) !== 0x57415645 /* WAVE */) throw new Error('not WAVE');
  let off = 12;
  let sampleRate = 16000, channels = 1, bitsPerSample = 16;
  let dataOff = -1, dataLen = 0;
  while (off + 8 <= bytes.length) {
    const id = dv.getUint32(off, false);
    const size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 0x666d7420 /* fmt  */) {
      channels = dv.getUint16(body + 2, true);
      sampleRate = dv.getUint32(body + 4, true);
      bitsPerSample = dv.getUint16(body + 14, true);
    } else if (id === 0x64617461 /* data */) {
      dataOff = body; dataLen = size;
    }
    off = body + size + (size & 1); // chunks are word-aligned
  }
  if (dataOff < 0) throw new Error('no data chunk');
  if (bitsPerSample !== 16) throw new Error('only 16-bit PCM supported');
  const total = Math.floor(dataLen / 2);
  const frames = Math.floor(total / channels);
  const mono = new Int16Array(frames);
  // Downmix to mono.
  for (let i = 0; i < frames; i++) {
    let acc = 0;
    for (let c = 0; c < channels; c++) acc += dv.getInt16(dataOff + (i * channels + c) * 2, true);
    mono[i] = Math.max(-32768, Math.min(32767, Math.round(acc / channels)));
  }
  return { sampleRate, channels: 1, samples: mono };
}

export function encodeWav({ sampleRate, samples }) {
  const n = samples.length;
  const buffer = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buffer);
  const wStr = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  wStr(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); wStr(8, 'WAVE');
  wStr(12, 'fmt '); dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);           // PCM
  dv.setUint16(22, 1, true);           // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true); // byte rate
  dv.setUint16(32, 2, true);           // block align
  dv.setUint16(34, 16, true);          // bits
  wStr(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, samples[i], true);
  return bytesToB64(new Uint8Array(buffer));
}

// Linear-interpolation resample by `rate` (output length = input / rate).
// rate < 1 → longer + lower pitch (deep); rate > 1 → shorter + higher.
function resample(samples, rate) {
  const outLen = Math.max(1, Math.floor(samples.length / rate));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i * rate;
    const i0 = Math.floor(src);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = src - i0;
    out[i] = Math.round(samples[i0] * (1 - frac) + samples[i1] * frac);
  }
  return out;
}

// Ring modulation + slow tremolo → classic robot voice.
function robotize(samples, sampleRate) {
  const out = new Int16Array(samples.length);
  const carrier = 2 * Math.PI * 55 / sampleRate;  // metallic buzz
  const tremolo = 2 * Math.PI * 18 / sampleRate;   // chopper
  for (let i = 0; i < samples.length; i++) {
    const ring = Math.sin(carrier * i);
    const trem = 0.6 + 0.4 * (Math.sin(tremolo * i) > 0 ? 1 : 0.3);
    let v = samples[i] * ring * trem;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v)));
  }
  return out;
}

export function applyEffect(base64Wav, fx) {
  if (!fx || fx === 'none') {
    const d = decodeWav(base64Wav);
    return { base64: base64Wav, duration: Math.round(d.samples.length / d.sampleRate) };
  }
  const { sampleRate, samples } = decodeWav(base64Wav);
  let out = samples;
  if (fx === 'deep') out = resample(samples, 0.78);
  else if (fx === 'high') out = resample(samples, 1.3);
  else if (fx === 'robot') out = robotize(samples, sampleRate);
  const base64 = encodeWav({ sampleRate, samples: out });
  return { base64, duration: Math.max(1, Math.round(out.length / sampleRate)) };
}

export default { decodeWav, encodeWav, applyEffect };
