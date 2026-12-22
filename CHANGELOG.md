# Changelog

## Unreleased

### Documentation
- **Known limitations of the symbol-rate estimate** are now documented in the README: voice can still give an unmarked
  rate, some rates are ambiguous by nature and only marked, and strong DC offsets or whole-index FSK under DC are not
  corrected. (#17)

### Development
- **Example recordings for the development window:** `node tools/make-examples.js` writes twelve folders into
  `test/workspace/`, one per feature (viewer, Time / IQ, Listen, Extract, masks, scoring, Compare, filter response, file
  formats, auto-reload, Generate Test Signal, Python), each with a README saying what to try. All synthetic; git ignores
  them.
- **F5 opened the development window with No Folder Opened:** `.vscode/launch.json` asked it to open the checkout, which
  VS Code won't open while another window has it. It now opens `test/workspace/`, a committed folder whose recordings git
  ignores. (#22)
- **Browser test timing out when measurements arrive late:** *the selection panel moves off the selection* waited for the
  panel to return to its first position, which it never does when the measurements arrive later and make it taller. It
  now waits for the measurements, then for two readings in a row (each after two animation frames) that agree. It also
  checks boxes dragged up and to the left. `npm run test:ui` runs the browser tests. (#20)

### Fixed
- **4x the rate for FSK in a box a little wider than the signal:** the README example's 10 kBd 2FSK gave 40 kBd in a 50 kHz
  box (its Carson width is 40 kHz). FSK at a whole index (h = 2 there) has lines at its tones, which the box filter turns
  into |x|² ripple at 2 to 4 times the rate. The |Δf| line that should win missed, for two reasons: the window was
  oversampled twice over (a box past the decimation step doubles the rate, and the estimator doubled it again), and the
  line fell short of standing on its own. Now |Δf| is also taken at the window's own rate when that is twice the box's,
  and the better of the two lines kept. A rate from |x|² alone gives way to a clear |Δf| line at a half, third or quarter
  of it that shows in both halves of the window, unless a lower candidate stood as clear without doing so. On 90 FSK bursts
  each in 5 boxes 1 to 1.6 times their width (3 seeds), 13 more rates are right and 8 fewer wrong, with none lost. The
  symbol-rate sweep (4 seeds) is equal or better, digital2 improves (143 to 145 right), and false rates on the
  broadcast FM capture fall from 7 boxes to 4. In a 60 kHz box the example still gives 40 kBd. (#24)
- **Line spectrum on the wrong transform for FSK:** when the symbol rate came from the frequency transitions, the line
  spectrum still opened on |x|², which can show another, louder-looking line (3.6 kHz at 21 dB beside a 1200 Bd 2FSK
  rate). It now switches to the transform the estimate used (|Δf| for FSK, |x|² otherwise), until you pick one. A rate
  found with the DC offset taken out, or no rate, leaves it as it was: the line spectrum is of the I/Q as recorded,
  where that rate's line may not be. (#21)
- **Selection panel left over the selection once measured:** the measurements make the panel taller, and it was placed
  again only if the pointer happened to leave the waterfall. A box dragged up and to the left kept the panel over it. It
  is now placed again when the measurements arrive. (#20)
- **Broadcast FM's stereo pilot as a symbol rate:** on a real broadcast FM capture, 6 of 14 boxes still giving a rate gave
  the 19 kHz pilot (18999.5 Hz): its tone in the frequency sits at the rate, which the analog check lets by for BPSK's own
  tone there. A pilot tone standing alone (within 0.15 % of 19 kHz, held to +-2 Hz by the standard; not one of the tones
  PSK with a carrier offset puts at its rate's multiples, as 1000 Bd's 19th) in the frequency now means a broadcast
  station: no rate. A box on the station's sidebands without its carrier sees the pilot only as the spacing of their
  lines: a rate within 0.15 % of 19 or 38 kHz there is marked *or broadcast FM's 19 kHz stereo pilot* (CLI
  `or_fm_stereo_pilot`); no common symbol rate is that close (19.2 kBd is 1 % away). The real capture now gives a rate in
  7 of 462 boxes, 4 of them marked. (#17)
- **Half the symbol rate under a DC spike:** GFSK (h near 0.5) with a receiver's DC offset in the box, as strong as the
  signal or a few times stronger, gave half its rate: the offset makes |x + d|^2 swing with the signal's phase. When the
  window has a real mean and, without it, a flat envelope, the rate is estimated again with the mean taken out, and taken
  when that finds twice the rate (the note says the DC offset was taken out; CLI `dc_removed`). Never from nothing: FM
  voice under an offset passes the flat-envelope test too and then finds lines, so a stronger offset that hides the rate
  still gives none. Balanced on-off keying less its mean is BPSK at the same rate, so its rate is corrected too where half
  was found (a 1010 keying, Morse at its unit rate). Whole-index FSK under DC is not fixed. (#17)
- **Symbol rates on FM tones and two-tone tests:** an FM signal whose frequency is a single sine (a 1 kHz test tone, CTCSS
  alone, broadcast FM's stereo pilot alone) gave twice the tone (2000, 200, 500.6 Hz, 38 kHz), and an SSB two-tone test
  its beat note (1200 Hz), with no word of doubt. A window cannot tell these from a 1010 preamble: its frequency is a sine
  at half the rate too (at any modulation index: POCSAG's swings 17 times its frequency), and a box cutting it to its
  middle pair of lines leaves two beating tones. So the rate stays, and the estimate says what else it may be: *or an FM
  tone at 1000 Hz* (the instantaneous frequency's line at half the rate, or at it, holds over 70 % of its variance: in
  windows of a few milliseconds too) or *or two tones (700 and 1900 Hz from the box centre) beating* (two narrow lines
  holding 80 % of the power, whose sum swings in amplitude at their spacing, which FSK at a whole modulation index, also
  two lines, does not). The CLI reports them as `or_fm_tone_hz` / `or_two_tones_offset_hz`. Rates are as before. (#17)
- **Occupancy against a Flat mask:** noise alone read 8.5 % occupied (a pure-noise recording, at the default margin): the
  line is set against the averaged trace, but rows hold single frames or per-bin peaks. It is now raised to where noise
  reaches in one cell in a thousand for the rows' statistic (given in the caption): about 0.1-0.4 %, in either row mode.
  A Flat set at a large FFT (columns pooling several bins) no longer counts the pooling twice. (#19)
- **Text over text in the viewer:** candidates that start at the same corner (nested detector output) drew their labels on
  top of each other, and over SigMF annotation labels; the occupancy caption sat on the band bars. Labels on the waterfall
  now take the first free line in their box (left out when none is free; the selected box's always shows), and the
  spectrum's captions stack below the band bars. The selection panel moves to another corner when it would hide the
  selection. (#15)
- **Browser tests:** `tools/devserver.js` spoke of tests in `test/ui/` that did not exist. They do now: the viewer in
  headless Chrome, with no dependencies (skipped when no browser is found). (#16)
- **Find new energy after *Flat* flooded with noise:** on the README's example recording, 3196 events (11 182 reported
  in the issue), nearly all single noise cells. A flat line is set against the averaged trace, but each scan cell is a
  noise peak, which exceeds its average + 6 dB in about 2 % of cells. A scan now raises a flat mask to where noise alone
  would make about one event (about 9.5 dB for a million cells), says by how much and draws the raised line dashed. (#14)
- **Find new energy split bursts:** cells above the mask within 3 columns and 10 ms of each other are now one event (was:
  touching, bridging one row). A learned mask on the example: 9 events for its 7 signals (185 before): a keyed carrier,
  a burst's skirts and most of a noise burst come back as one. (#14)
- **Command line: large renders were slow:** a 4096 × 2048 spectrogram of a 5 s, 2 Msps capture took 11 s; now 3 s. The
  rows of a large box are computed on worker threads (as in the viewer), the level range found without sorting every
  value, and spectrograms written as palette PNGs (about 30 % smaller files). Pixels are unchanged. In-process callers:
  `cli.render()`, and `cli.main()` for `render`, now return a promise.
- **The view was never saved per recording:** a name clash in the editor made every *save view* fail (the zoom, playhead
  and colour range were kept only while the tab stayed open). It is now saved per recording (and per `.npz` array).
- **Rerun on save behind a running tool:** a save while the tool's last run was still going (a GUI, a long job) queued the
  rerun behind it in the terminal, so nothing happened until the tool was closed. With terminal shell integration
  (VS Code 1.93+) the rerun now stops the last run (Ctrl+C, or its terminal closed if that fails within 3 s) and starts at
  once. `rftoolbench.rerunStopsRunning` off makes it wait for the last run instead.
- **Filter response speed:** a 65536-tap filter took about 0.85 s to analyse; now about 0.4 s (real taps' response and
  group delay from one FFT instead of two; the exact measurements without a sine and cosine per tap). Results unchanged.
- **A sidecar centre frequency of 0** (what the Metadata dialog writes for "show baseband offsets") was read as unknown:
  the command line refused `--freq` and gave no absolute frequencies, and a frequency guessed from the file name won
  over it. It now means baseband. A sample rate of 0 is still unknown. The Metadata dialog's centre box starts empty
  when no centre is known and may be left empty (unknown, not saved); it used to be filled with 0 and need an answer.
- **Command line: output that cannot be written** (a full disk) ended in a stack trace; now one line and exit 1.
- **Compare With:** a change to the compared recording (its metadata edited, or its files rewritten, whether or not it is
  open in a viewer) now reaches the viewers comparing with it; before, they kept its old centre, rate and length until
  reopened. Linked zoom sends at most 20 updates a second while dragging, like the linked playhead. A compared recording is
  watched only while a viewer comparing with it is open and it is not open itself (then its own viewer's watcher is
  enough), and not at all with `rftoolbench.autoReload` off.

### Changed
- **Scoring matches optimally:** the most hits, then the most total overlap, per group of overlapping boxes (the Hungarian
  method for crowds, shortest augmenting paths for long chains). Best overlap first could lose a hit when one detection
  overlapped two truth boxes. Groups too large to solve within their budget fall back to best overlap first, noted in the
  score's `matching` field.

### Added
- **Show Another Array of the .npz:** switches the open viewer to another array of the file in place, with that array's
  metadata, markers and view; it used to take closing the tab and opening the file again. A Run tool bound to rerun on
  save keeps working on the array its box was drawn on.
- **Symbol rate on analog FM:** a broadcast FM station was given a confident "symbol rate" (76 kHz: four times its
  19 kHz stereo pilot, or audio turned into envelope ripple). A steady tone in a signal's frequency, holding a real part of
  its variation and within 8 times of a line found (and no whole multiple of it), now marks that line as analog modulation;
  so does a line under 1/50 of the signal's width (when the signal fills the box, the band holding 99 % of its power),
  with its multiples. A tone must be narrow (in a short window, random data's spectrum is not), and a square wave's
  family (a 1010 preamble) is no tone.
  Accuracy on digital signals is unchanged (`tools/symrate-sweep.js`); on synthetic NBFM / WFM / AM, false rates fall from
  43 of 70 boxes to 23; on a real broadcast FM capture (`sample/`), from 363 of 462 boxes to 14. Still given: a two-tone
  SSB test's beat note (700 + 1900 Hz gives 1200; now
  marked, #17). The check costs some 50 ms more per estimate. The signal's width is the
  narrower of its measured band and the band holding 99 % of its power: slow FSK at high SNR in a wide box (512 baud in
  100-200 kHz) stood its skirts over the noise far out and lost its rate. The cost: some analog signals in a wide box at high
  SNR, which the measured width had ruled out, now give a rate (FM voice or a test tone in 50-200 kHz, AM voice at 40 dB in
  100 kHz: about 15 of 776 synthetic cases). (#18)
- **Extraction at an output rate under the selection's bandwidth:** the picker offered 48 / 96 ksps for a 295 kHz signal
  without a word. Such rates now come last, marked as cutting the selection, and the file's description says only the
  middle was kept.

### Added
- `test/sample.test.js`: every recording in `sample/` (not in git) measured and rendered, held to `<name>.expect.json`.
- `tools/symrate-sweep.js`: the symbol-rate estimator's accuracy and false alarms over seeded random signals.
- **Jupyter notebooks:** `show(x, fs, fc)` draws a complex array as a zoomable waterfall and spectrum in the cell's output,
  computed by the worker pool from a temporary SigMF file (the notebook holds only a reference). **Insert Notebook Helper**
  adds the helper as a cell; **Open in viewer** opens the full viewer. An output from a kernel on another machine (whose
  file is not here) says so. (#10)
- **Compare With Another Recording:** its spectrum as a second trace, lined up in absolute frequency and in time (by the
  extraction's recorded origin, `core:datetime`, or an offset). It can also open beside this one with the playhead, and
  optionally the zoom, linked. Extractions now record where in their source they start (`rftoolbench:source`). (#4)
- **Detector scoring:** **Add to truth** labels ground truth, as SigMF annotations (only inserted: the rest of the file stays as
  it was) or as a truth file. **Score** matches the loaded candidates to the truth at an IoU threshold, colours them as
  hits, misses and false alarms, and reports precision, recall and timing and frequency errors. **Save score…** writes JSON,
  and `rftoolbench score` runs the same in CI with `--min-precision` / `--min-recall`. (#7)
- **Command line:** `rftoolbench render` writes a deterministic spectrogram / spectrum PNG, and `rftoolbench measure` prints the
  box measurements and Time / IQ estimates as JSON. Both use the viewer's DSP code. (#11)
- **Generate Test Signal:** a SigMF recording from a JSON recipe of tones, chirps, noise and PSK / QAM / FSK / OOK bursts, each
  annotated with its true parameters. It has a seed for byte-identical output, and `tools/synth.js` runs it from the command
  line. (#6)
- **View in RF Toolbench** from the Python debugger (debugpy): a complex (or (N, 2) I/Q) NumPy array in the paused program
  becomes a temporary SigMF recording in the viewer, optionally updated at each stop. The sample rate comes from a variable
  like `fs` or is asked for, and the files are removed when the session ends. (#9)
- **Show Filter Response:** an FIR filter's magnitude, phase and group delay, with its -3 dB and stopband edges and its
  stopband attenuation measured. The taps come from selected code (Python, NumPy, C, C++, MATLAB), a `.npy` or a text file.
  The response can be overlaid on an open recording's spectrum. (#5)
- **Copy as code** (selection panel, **C**): Python / NumPy, C or MATLAB / Octave that loads exactly the box's samples, scaled
  as the viewer shows them, with the box centre mixed to 0 Hz. (#3)
- **Run tool: `${output}` and rerun on save.** A tool can write a result to `${output}`, which opens beside the recording and
  reloads on every run. *Rerun on save* reruns the tool on the box whenever you save your script, shown in the status bar. (#8)
- **Auto-reload:** an open recording refreshes in place when its file, `.sigmf-meta` or sidecar changes on disk, keeping the
  view, selection and markers (restored if a slow rewrite passes through a shorter file). SigMF annotations follow the meta file;
  a scan in progress carries on. A growing capture updates every 2 s, and the view follows its end (`rftoolbench.autoReload`). (#1)
- **NumPy `.npy` / `.npz` files** open in the viewer, read in place:
  - complex arrays, or real `(N, 2)` I/Q pairs;
  - for an `.npz`, a choice of array, with the sample rate and centre frequency taken from scalars saved beside it
    (`np.savez(f, iq=x, fs=…, fc=…)`). (#2)
- **Reopen where you left off:** each recording's zoom, playhead and colour range are kept in the workspace and restored when
  it is opened again (`rftoolbench.rememberView`, on by default; skipped if the sample rate or length has changed).
- **Time / IQ signal identification:** amplitude, instantaneous frequency and unwrapped phase plots with zoom; a symbol rate
  estimated from spectral lines (power envelope for PSK / QAM / ASK, frequency transitions for FSK), typed, or measured by
  dragging across N symbols; a symbol timing grid aligned by maximum-energy timing; an eye diagram; line spectra of |x|²,
  |Δf|, x², x⁴ and x⁸ (symbol rate, PSK order and carrier offset); a power CCDF with PAPR.
- **Cyclic spectrum** (Time / IQ): spectral coherence against cycle frequency (FFT accumulation method), for the symbol
  rate of signals whose envelope line is weak.
- **Folded view** (Time / IQ): power or amplitude stacked one period per row, the period estimated from the autocorrelation.
- **External tools:** `rftoolbench.tools` commands run on the selected box (extracted to a temporary SigMF) in a terminal.
- **Listen:** FM, AM, USB and LSB demodulation of the selected box, streamed from the worker pool to Web Audio; the playhead
  follows the audio.
- **Persistence spectrum:** how often each level occurs at each frequency over the visible span, behind the traces, counted
  over every FFT frame by the worker pool.
- **Occupancy:** the share of time each frequency is above the mask, with its mean.
- Keyboard and mouse shortcut overlay: press **?** or the *?* toolbar button. A first-run tip points to it.
- A clear error page, with likely fixes, *Try again* and *Reopen with…*, when a recording cannot be read (before: a bare
  VS Code error).
- *Edit Recording Metadata* as a gear button in the editor title bar; the command is offered only when an IQ viewer is active.
- Sidecars accept SI strings (`"2.4M"`, `"433.92 MHz"`) for the sample rate and centre frequency.
- A note when a raw file's size is not a whole number of samples (often a wrong datatype).
- Settings carry ranges and descriptions (FFT sizes are powers of two, margin ≥ 1, guard ≥ 0, workers 0–16).
- About 70 more unit tests (110 in all): datatypes, format edge cases, the channelizer against reference implementations,
  extraction refusals, the worker pool, the viewer session protocol, and package / page consistency.

### Changed
- **Time / IQ's symbol-rate estimate is more reliable** (measured on 240 generated PSK / QAM / FSK / OOK bursts, within 1 %:
  tight boxes 51 → 92 %, boxes twice the signal's width 58 → 92 %, five times 60 → 97 %). It works at twice the box's rate
  (|x|² and |Δf| are twice as wide as x, so a tight box folded the line), filters a signal filling little of the box to its
  own band, uses the whole window rather than a power of two of it, and finds the line of band-limited on / off keying
  that a broad low-frequency hump used to hide. It takes no rate wider than the signal, and no filter's band edge for a
  line, so a tone no longer gives one. (#6)
- **Listen keeps up with high-rate recordings:** the box is decimated in stages (short, wide-transition filters first, the same
  final filter as before) and the mixer uses a table instead of a running oscillator. A 250 ms audio chunk from a 20 Msps
  recording took ~500–650 ms; now ~170–280 ms per worker, with three chunks in flight. Extraction's mixer is faster too.
- A new persistence request stops the one before it on the workers (zooming quickly no longer queues stale work).

### Fixed
- A worker thread that died mid-job left its view, measurement or spectrum waiting for ever; the job now fails with a
  message and a new worker takes its place. Closing the pool settles running jobs as well as queued ones.
- Extraction of a zero-width box crashed with a RangeError; it is now refused with a message, as are boxes outside the
  recording's band, invalid output rates, and an output path that would overwrite the recording being read.
- A bandwidth margin below 1 (which aliases the signal) is raised to 1.
- Each extraction removed its abort listener only on cancel; with *Extract all…* they piled up on the shared signal.
- A `rftoolbench.maxFftSize` or FFT size that is not a power of two made the FFT throw; both are rounded down.
- A sidecar holding `null`, an array or a string crashed opening the recording; an invalid `datatype` in it made the file
  unopenable. Both are now ignored with a note.
- A SigMF recording with a missing, unparsable or datatype-less `.sigmf-meta`, and an empty recording, gave raw Node errors;
  the messages now name the file and the problem.
- Candidates with a negative bandwidth were drawn inside out; they are skipped and counted. Invalid JSON names the file.
- *Find new energy* with a malformed mask, or one outside the recording's band, now says so.
- *Show Candidates on Their Recording* on a recording that cannot be read shows an error instead of failing silently.

## 1.0.0

First standalone release.

- IQ viewer for SigMF, SDRangel `.sdriq`, IQ WAV and raw `.cu8/.cs8/.cs16/.cf32/...` recordings: zoomable waterfall and spectrum,
  playback, markers, band labels, box measurements (channel power, noise floor, C/N, occupied bandwidth), Time / IQ view.
- Spectrum traces (average, max/min hold), frozen reference and difference, spectrum mask with new-energy search.
- Candidates overlay from any tool, in a documented JSON format (`docs/candidates.schema.json`).
- Extraction of a box (or every candidate) to a narrowband cf32 SigMF file, in pure JavaScript on worker threads.
- Default colour map *nightfire*.
- Extension icon (`media/icon.png`, drawn by `tools/make_icon.py`).
