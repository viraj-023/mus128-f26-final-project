# Same Attack, Different Brightness

**Live app:** https://viraj-023.github.io/mus128-f26-final-project/

A MUS128 final project. The app lets you compare two sounds that **start the same way** (similar attack time)
but **differ in brightness** (spectral centroid). You listen first, guess which is brighter, then see whether
the measurements agree with your ear and what a single-number summary leaves out.

## What it does

For each clip the app:

1. Computes a **spectrogram** (short-time Fourier transform: 2048-sample Hann windows, 512-sample hop).
2. Computes the **spectral centroid** of every frame, the magnitude-weighted average frequency
   (Σ f·|X(f)| / Σ |X(f)|) over **40 Hz – 10 kHz**, and draws it as a line over the spectrogram. The 10 kHz cap
   keeps background hiss (and the high-frequency cut of MP3 files) from skewing the number.
3. Takes the **median centroid** over the *audible* frames (frames within N dB of the loudest frame, where you
   choose N with a slider). This is the "brightness" number.
4. Measures **attack time** from a 20 ms RMS loudness envelope: from the **onset** (first point at 10% of the
   first note's peak level) to the **peak** (first point at 90% of it), i.e. the 10–90% rise time. The 90% end
   keeps a held note that slowly swells from reading as a one-second attack. Rumble below 40 Hz is filtered out
   before any measurement.
5. **Warns** when a clip has loud background noise, when its treble doesn't fade with the note (a sign the
   treble is hiss), or when it seems to hold several notes, since all of these make the comparison less fair.

During playback a playhead moves across the plots and the current centroid is shown live.

## How to use

1. Pick a pair from the menu, or use **Upload** on slot A or B to analyse your own file (WAV, MP3, OGG or FLAC,
   first 10 s). Uploaded files are processed in your browser and never leave your computer.
   For a fair comparison, use **the same note** in both clips (a higher pitch alone raises the centroid),
   **one note per clip**, a **quiet room**, and WAV if possible.
2. With **Listen first** on, play both clips and answer *"Which sounds brighter?"* The plots and numbers appear
   after you answer.
3. Compare: watch how the centroid moves over time, toggle the log/linear frequency axis, and drag the
   *Audible part* slider to see how the median depends on which frames are counted.

The app also has a built-in "How to use" panel.

## Run it locally

You need a local web server, because browsers block the app's modules and audio files on `file://` pages.

```powershell
python -m http.server 8128
```

Then open http://localhost:8128.

## Add a sound pair

Put the audio files in `audio/` and add an entry to `audio/manifest.json`:

```json
{
  "pairs": [
    {
      "id": "piano-dynamics",
      "label": "Piano C4: soft vs. loud",
      "a": { "file": "piano_pp_C4.wav", "name": "Piano C4, pp", "desc": "Soft hammer strike." },
      "b": { "file": "piano_ff_C4.wav", "name": "Piano C4, ff", "desc": "Hard hammer strike.", "start": 0.0, "duration": 3.0 }
    }
  ]
}
```

`start` and `duration` (in seconds) are optional and trim the clip. `note` (optional) is shown under the
measurements once the listener has guessed. Use WAV, MP3 or M4A: Chrome can't decode AIFF, so the Iowa AIFF files
are cut into single-note WAVs first (the AIFF originals are git-ignored).

## Project structure

| File | Purpose |
| --- | --- |
| `index.html`, `css/style.css` | Page layout and styling |
| `js/fft.js` | Radix-2 FFT |
| `js/analysis.js` | STFT, centroid, envelope, attack time, median and percentiles |
| `js/render.js` | Spectrogram, centroid overlay, envelope markers, playhead |
| `js/timbre.js` | The "small timbre space" chart (attack time vs. median centroid) |
| `js/main.js` | Loading clips, upload, playback, listen-first mode, results |

No frameworks or build step. Everything is plain HTML, CSS and JavaScript using the Web Audio API.

## Credits

See the separate credits document. Code written with assistance from Claude (Anthropic) via Claude Code.
