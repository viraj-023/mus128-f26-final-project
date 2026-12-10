// Audio analysis: STFT, per-frame spectral centroid, loudness envelope,
// attack time (onset -> peak), and median centroid over the audible part.
import { fft } from './fft.js';

export const FFT_SIZE = 2048;
export const HOP = 512;
export const MAX_SECONDS = 10;

const ONSET_FRACTION = 0.1;   // onset = first point where envelope reaches 10% of its peak
const SILENCE_DB = 80;        // frames this far below the loudest frame get no centroid at all
// The centroid only counts 40 Hz – 10 kHz. Background hiss spreads energy evenly up to the
// Nyquist frequency, and above 10 kHz it can outweigh the instrument and drag the centroid up.
// Capping the band also makes WAV and MP3 (which cuts above ~16 kHz) comparable.
export const CENTROID_MIN_HZ = 40;
const HIGHPASS_HZ = 40;       // rumble below this is removed before any measurement
export const CENTROID_MAX_HZ = 10000;
// Warn when background noise is louder than this, relative to the peak. Room noise is mostly low-pitched;
// in tests, pink-ish noise at -55 dB moved a dull tone's centroid by under 10%.
const NOISE_WARN_DB = -55;
const NOISE_FLATNESS = 0.1;   // quiet frames this flat (noise-like rather than tonal) count as background noise
const PEAK_END_FRACTION = 0.5; // the first note's peak search stops once loudness falls to half its running max
const ATTACK_END_FRACTION = 0.9; // attack ends when the note first reaches 90% of its peak (10–90% rise time)
const HF_MIN_HZ = 4000;        // "treble" band for the hiss check: 4 kHz up to CENTROID_MAX_HZ
const HF_MIN_LEVEL_DROP = 8;   // the hiss check needs the sound to fade by at least this many dB
const HF_DROP_FRACTION = 0.3;  // treble that fades less than 30% as much as the sound is treated as hiss

/** Mix an AudioBuffer down to mono and keep at most MAX_SECONDS. */
export function toMono(audioBuffer, maxSeconds = MAX_SECONDS) {
  const sr = audioBuffer.sampleRate;
  const len = Math.min(audioBuffer.length, Math.floor(maxSeconds * sr));
  const out = new Float32Array(len);
  const chans = audioBuffer.numberOfChannels;
  for (let c = 0; c < chans; c++) {
    const data = audioBuffer.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += data[i] / chans;
  }
  return { samples: out, sr };
}

/** 2nd-order Butterworth high-pass (biquad, RBJ cookbook). Returns a new array. */
function highpass(x, sr, fc) {
  const w = (2 * Math.PI * fc) / sr, cw = Math.cos(w), alpha = Math.sin(w) / (2 * Math.SQRT1_2), a0 = 1 + alpha;
  const b0 = (1 + cw) / 2 / a0, b1 = -(1 + cw) / a0, b2 = b0, a1 = (-2 * cw) / a0, a2 = (1 - alpha) / a0;
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v;
    y[i] = v;
  }
  return y;
}

function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

/**
 * Run the expensive part once per clip: STFT + centroid + envelope.
 * Threshold-dependent numbers are computed separately in summarize().
 */
export function analyze(input, sr) {
  // Remove sub-audible rumble (handling noise, air conditioning, mic stands) before measuring.
  // You can't hear it, but it is loud enough to swamp the loudness envelope of a soft note.
  const samples = highpass(input, sr, HIGHPASS_HZ);
  const n = FFT_SIZE;
  const bins = n / 2 + 1;
  const nFrames = Math.max(1, Math.floor((samples.length - n) / HOP) + 1);
  const win = hann(n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const binHz = sr / n;

  const specDb = new Float32Array(nFrames * bins); // row-major: frame * bins + bin
  const frameRms = new Float32Array(nFrames);
  const centroid = new Float32Array(nFrames);
  const flatness = new Float32Array(nFrames); // spectral flatness in the centroid band: ~0 tonal, ~0.5+ white noise
  const hfDb = new Float32Array(nFrames);     // level of the 4–10 kHz band, to tell real treble from hiss
  const kMin = Math.max(1, Math.ceil(CENTROID_MIN_HZ / binHz));
  const kMax = Math.min(bins - 1, Math.floor(CENTROID_MAX_HZ / binHz));
  const kHf = Math.min(kMax, Math.ceil(HF_MIN_HZ / binHz));

  for (let f = 0; f < nFrames; f++) {
    const off = f * HOP;
    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const s = samples[off + i] || 0;
      sumSq += s * s;
      re[i] = s * win[i];
      im[i] = 0;
    }
    frameRms[f] = Math.sqrt(sumSq / n);
    fft(re, im);

    let num = 0, den = 0, logSum = 0, powSum = 0, hfSum = 0;
    for (let k = 0; k < bins; k++) {
      const mag = Math.hypot(re[k], im[k]);
      specDb[f * bins + k] = 20 * Math.log10(mag + 1e-10);
      if (k >= kMin && k <= kMax) {
        num += k * binHz * mag;
        den += mag;
        const p = mag * mag + 1e-20;
        logSum += Math.log(p);
        powSum += p;
        if (k >= kHf) hfSum += p;
      }
    }
    centroid[f] = den > 0 ? num / den : NaN;
    const nb = kMax - kMin + 1;
    flatness[f] = Math.exp(logSum / nb) / (powSum / nb);
    hfDb[f] = 10 * Math.log10(hfSum / (kMax - kHf + 1) + 1e-20);
  }

  // Blank out centroids of near-silent frames (noise floor gives meaningless values).
  let maxRms = 0;
  for (const r of frameRms) if (r > maxRms) maxRms = r;
  const silence = maxRms * 10 ** (-SILENCE_DB / 20);
  for (let f = 0; f < nFrames; f++) if (frameRms[f] <= silence || maxRms === 0) centroid[f] = NaN;

  const frameTimes = new Float32Array(nFrames);
  for (let f = 0; f < nFrames; f++) frameTimes[f] = (f * HOP + n / 2) / sr; // frame center

  return {
    sr,
    duration: samples.length / sr,
    fftSize: n,
    hop: HOP,
    bins,
    nFrames,
    specDb,
    frameTimes,
    frameRms,
    maxRms,
    centroid,
    noise: noiseFloor(frameRms, flatness, maxRms, silence),
    hfIsNoise: trebleIsNoise(frameRms, hfDb, silence),
    envelope: envelope(samples, sr),
  };
}

/**
 * True when the 4–10 kHz band barely fades while the sound itself fades: the "treble" is then
 * background hiss, not part of the instrument, and it inflates the centroid. This catches noisy
 * recordings even when the clip is too short to contain any silence to measure the noise in.
 */
function trebleIsNoise(frameRms, hfDb, silence) {
  const idx = [];
  for (let f = 0; f < frameRms.length; f++) if (frameRms[f] > silence) idx.push(f);
  if (idx.length < 20) return false;
  idx.sort((p, q) => frameRms[q] - frameRms[p]); // loudest first
  const m = Math.max(2, Math.floor(idx.length * 0.1));
  const med = (arr) => arr.slice().sort((p, q) => p - q)[Math.floor(arr.length / 2)];
  const loud = idx.slice(0, m), quiet = idx.slice(-m);
  const db = (r) => 20 * Math.log10(r);
  const levelDrop = med(loud.map((f) => db(frameRms[f]))) - med(quiet.map((f) => db(frameRms[f])));
  const hfDrop = med(loud.map((f) => hfDb[f])) - med(quiet.map((f) => hfDb[f]));
  return levelDrop >= HF_MIN_LEVEL_DROP && hfDrop < HF_DROP_FRACTION * levelDrop;
}

/**
 * Estimate background noise from the quietest 10% of (non-silent) frames.
 * Only counts if those frames look like noise (flat spectrum), not like the quiet tail of a note.
 * Returns { db, noisy }: db relative to the loudest frame, or null if it can't be measured.
 */
function noiseFloor(frameRms, flatness, maxRms, silence) {
  const idx = [];
  for (let f = 0; f < frameRms.length; f++) if (frameRms[f] > silence) idx.push(f);
  if (idx.length < 10 || maxRms === 0) return { db: null, noisy: false };
  idx.sort((p, q) => frameRms[p] - frameRms[q]);
  const quiet = idx.slice(0, Math.max(1, Math.floor(idx.length * 0.1)));
  const rms = quiet.map((f) => frameRms[f]).sort((p, q) => p - q)[Math.floor(quiet.length / 2)];
  const flat = quiet.reduce((s, f) => s + flatness[f], 0) / quiet.length;
  if (flat < NOISE_FLATNESS) return { db: null, noisy: false }; // quiet frames are still tonal
  const db = 20 * Math.log10(rms / maxRms);
  return { db, noisy: db > NOISE_WARN_DB };
}

/**
 * Short-time RMS envelope: 20 ms window, 2.5 ms hop.
 * The window must span several periods of low notes, otherwise the envelope
 * ripples at the pitch period and the "peak" lands on a random ripple.
 */
function envelope(samples, sr) {
  const hop = Math.max(1, Math.round(sr * 0.0025));
  const win = hop * 8;
  const count = Math.max(1, Math.floor((samples.length - win) / hop) + 1);
  const values = new Float32Array(count);
  const times = new Float32Array(count);
  let peakIdx = 0;
  for (let j = 0; j < count; j++) {
    const off = j * hop;
    let s = 0;
    for (let i = 0; i < win; i++) {
      const x = samples[off + i] || 0;
      s += x * x;
    }
    values[j] = Math.sqrt(s / win);
    times[j] = (off + win / 2) / sr;
    if (values[j] > values[peakIdx]) peakIdx = j;
  }

  const peak = values[peakIdx];
  let onsetIdx = 0;
  for (let j = 0; j <= peakIdx; j++) {
    if (values[j] >= ONSET_FRACTION * peak) { onsetIdx = j; break; }
  }

  // Peak of the FIRST note: follow the envelope up from the onset and stop once it has fallen
  // to half of its running maximum. Using the loudest point of the whole clip instead would make
  // a clip with a quiet note followed by a loud one report a "1-second attack".
  let firstPeakIdx = onsetIdx;
  let j = onsetIdx;
  for (; j < count; j++) {
    if (values[j] > values[firstPeakIdx]) firstPeakIdx = j;
    else if (values[j] < PEAK_END_FRACTION * values[firstPeakIdx]) break;
  }

  // Count later notes: the envelope dips, then rises again by more than 2× (6 dB)
  // to a reasonably loud level. Slow tremolo or a decaying tail don't trigger this.
  let extraNotes = 0;
  let low = Infinity;
  for (; j < count; j++) {
    const v = values[j];
    if (v < low) low = v;
    if (v > 2 * low && v > 0.3 * peak) {
      extraNotes++;
      let top = v; // ride up this note, then wait for it to fall away before looking again
      while (j + 1 < count && values[j + 1] >= PEAK_END_FRACTION * top) { j++; top = Math.max(top, values[j]); }
      low = Infinity;
    }
  }

  // The attack ends when the first note first gets to 90% of its peak. A held note (clarinet, voice)
  // often keeps creeping louder for a second after it has really "started"; the last 10% of
  // loudness is not part of the attack you hear.
  let attackEndIdx = firstPeakIdx;
  for (let k = onsetIdx; k <= firstPeakIdx; k++) {
    if (values[k] >= ATTACK_END_FRACTION * values[firstPeakIdx]) { attackEndIdx = k; break; }
  }

  return {
    times,
    values,
    peak,
    onsetTime: times[onsetIdx],
    peakTime: times[attackEndIdx],
    attackMs: (times[attackEndIdx] - times[onsetIdx]) * 1000,
    extraNotes,
  };
}

/** Threshold-dependent summary: which frames count as "audible", and their median centroid. */
export function summarize(a, audibleDb) {
  const thresh = a.maxRms * 10 ** (-audibleDb / 20);
  const audible = new Uint8Array(a.nFrames);
  const vals = [];
  for (let f = 0; f < a.nFrames; f++) {
    if (a.frameRms[f] >= thresh && Number.isFinite(a.centroid[f])) {
      audible[f] = 1;
      vals.push(a.centroid[f]);
    }
  }
  const sorted = Float64Array.from(vals).sort();
  return {
    audible,
    audibleCount: vals.length,
    medianCentroid: percentile(sorted, 0.5),
    p10Centroid: percentile(sorted, 0.1),
    p90Centroid: percentile(sorted, 0.9),
    attackMs: a.envelope.attackMs,
  };
}

/** Linear-interpolated percentile of an already-sorted array (q in 0..1). */
function percentile(sorted, q) {
  if (!sorted.length) return NaN;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Index of the STFT frame whose center is closest to time t (seconds). */
export function frameAt(a, t) {
  const f = Math.round((t * a.sr - a.fftSize / 2) / a.hop);
  return Math.min(a.nFrames - 1, Math.max(0, f));
}
