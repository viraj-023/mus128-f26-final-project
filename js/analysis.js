// Audio analysis: STFT, per-frame spectral centroid, loudness envelope,
// attack time (onset -> peak), and median centroid over the audible part.
import { fft } from './fft.js';

export const FFT_SIZE = 2048;
export const HOP = 512;
export const MAX_SECONDS = 10;

const ONSET_FRACTION = 0.1;   // onset = first point where envelope reaches 10% of its peak
const SILENCE_DB = 80;        // frames this far below the loudest frame get no centroid at all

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

function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

/**
 * Run the expensive part once per clip: STFT + centroid + envelope.
 * Threshold-dependent numbers are computed separately in summarize().
 */
export function analyze(samples, sr) {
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

    let num = 0, den = 0;
    for (let k = 0; k < bins; k++) {
      const mag = Math.hypot(re[k], im[k]);
      specDb[f * bins + k] = 20 * Math.log10(mag + 1e-10);
      num += k * binHz * mag;
      den += mag;
    }
    centroid[f] = den > 0 ? num / den : NaN;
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
    envelope: envelope(samples, sr),
  };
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
  return {
    times,
    values,
    peak,
    onsetTime: times[onsetIdx],
    peakTime: times[peakIdx],
    attackMs: (times[peakIdx] - times[onsetIdx]) * 1000,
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
