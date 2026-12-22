# RF Toolbench

RF analysis inside VS Code. Open an IQ recording and get a zoomable, full-resolution waterfall and spectrum, with playback
through time. Measure signals, mark them, mask the spectrum to find new energy, overlay boxes from your own detector, and
extract any time × frequency box to a narrowband SigMF file. Everything runs inside the extension: no Python, no external tools.

![The waterfall and spectrum of a 1 Msps test recording, with its SigMF annotations drawn as boxes](marketplace-media/01-waterfall-annotations.jpg)

## Screenshots

**Zoom, pan and play back:** the mouse wheel zooms time, Ctrl + wheel zooms frequency, Shift + wheel pans, and playback
follows through the recording.

![Zooming into a 16QAM burst, panning in frequency and playing it back](marketplace-media/rftoolbench-explore-zoom-playback.gif)

**Measure a box, then look inside it:** drag a box for channel power, C/N, occupied bandwidth and peak. *Time / IQ* then
shows its band power, I/Q, constellation, eye diagram, line spectrum, cyclic spectrum and CCDF, with a symbol-rate estimate.

![Selecting a QPSK burst, reading its measurements and stepping through the Time / IQ views](marketplace-media/rftoolbench-select-measure-time-iq.gif)

**Find new energy:** a *Flat* mask (or one learned from a quiet stretch), then *Find new energy* lists each signal once,
and *Occupancy* shows how much of each frequency rises above the mask.

![Setting a Flat mask, running Find new energy and turning on Occupancy](marketplace-media/rftoolbench-flat-mask-new-energy-occupancy.gif)

| | |
|---|---|
| ![Box measurements: centre, bandwidth, channel power, C/N, occupied bandwidth](marketplace-media/02-box-measurements.jpg) | ![Time / IQ of a QPSK burst: band power, I/Q and constellation, at 50 kBd](marketplace-media/03-time-iq-qpsk-constellation.jpg) |
| **Measurements** for any box you drag | **Time / IQ** of a QPSK burst: 50 kBd found from the envelope |
| ![Time / IQ of a 16QAM burst at 25 kBd](marketplace-media/04-time-iq-16qam.jpg) | ![Eye diagram, line spectrum, cyclic spectrum and CCDF of a 16QAM burst](marketplace-media/08-analysis-views-eye-lines-cyclic-ccdf.jpg) |
| **16QAM** at 25 kBd | **Eye, line spectrum, cyclic spectrum, CCDF** |
| ![A broadcast FM station with persistence and max hold on the spectrum](marketplace-media/05-fm-persistence-maxhold.jpg) | ![Flat mask, Find new energy and Occupancy on the test recording](marketplace-media/06-mask-new-energy.jpg) |
| **Persistence and max hold** on a real broadcast FM capture | **Find new energy**: one event per signal, the raised mask line dashed |
| ![Two overlapping candidates from a detector, their labels stacked](marketplace-media/09-candidates-stacked-labels.jpg) | ![The selection panel moved to the opposite corner, clear of the selected burst](marketplace-media/10-selection-panel-moves-off-selection.jpg) |
| **Candidates** from your own detector, overlapping ones labelled on separate lines | The **selection panel** keeps clear of the box it describes |
| ![Symbol-rate notes: a two-tone test marked as possibly two beating tones; a 1200 Bd FSK burst found cleanly](marketplace-media/11-symbol-rate-hints.jpg) | ![Keyboard and mouse shortcuts](marketplace-media/07-shortcuts.jpg) |
| **Symbol-rate estimates** say when a rate may be something else (here, two beating tones) | **Shortcuts**: press `?` in the viewer |

## Opening recordings

Open a recording from the Explorer:

- **Opens in the viewer by default:** `.sigmf-meta` / `.sigmf-data`, `.cu8`, `.cs8` / `.ci8`, `.cs16` / `.ci16` / `.sc16`,
  `.cf32` / `.fc32` / `.cfile`, SDRangel `.sdriq`, and NumPy `.npy` / `.npz`.
- **Via right-click → *Open in RF Toolbench IQ Viewer*:** `.wav` (2-channel IQ WAV), `.raw`, `.iq`, `.bin`, `.dat`.

| Format | Sample rate / centre / start time from |
|---|---|
| SigMF | `.sigmf-meta` (first capture segment). Annotations are drawn as boxes. |
| `.sdriq` | its 32-byte header (16- or 24-bit) |
| IQ WAV (RIFF / RF64; 8/16/24/32-bit PCM, float32) | rate from the header; centre / time from the `auxi` chunk, SDR# / SDR++ file names, or the sidecar |
| raw (`.cu8 .cs8 .cs16 .cf32 …`) | the sidecar `<file>.meta.json`, else the file name |
| NumPy `.npy` | sample format from its header; rate / centre from the sidecar or file name |
| NumPy `.npz` (`np.savez`) | as `.npy`; scalars saved beside the samples give the rate and centre: `np.savez("cap.npz", iq=x, fs=2.4e6, fc=433.92e6)` |

NumPy arrays are read in place, without conversion:
- **Shapes and types:** a 1-D `complex64` / `complex128` array, or real `(N, 2)` pairs (I, Q) of `float32`, `float64`, `int8`,
  `uint8`, `int16` or `int32`. A 1-D real array is shown as a real signal.
- **Not supported:** `(2, N)`, Fortran-order `(N, 2)` and `np.savez_compressed` archives. Each is refused with the fix to apply.
- **Several arrays in an `.npz`:** the viewer asks which one to show, the one viewed last first. Each array keeps its own
  markers, view and sidecar (`<file>.npz.<array>.meta.json`, else the whole file's). To switch, run **RF Toolbench: Show
  Another Array of the .npz**: the open viewer shows the array picked, in place.
- **Recognised scalar names** (any case):
  - sample rate: `fs`, `sample_rate`, `samp_rate`, `sample_rate_hz`, `samplerate`, `sr`;
  - centre frequency: `fc`, `center_freq`, `centre_freq`, `center_frequency`, `centre_frequency`, `center_frequency_hz`.
  - `rate`, `freq` and `f0` are not used, as they often mean a symbol rate or a tone. A scalar that can't be used (negative,
    complex, text) is listed in a note.
  - A sidecar (from *Metadata…*) overrides them.
- **Real 1-D arrays** (time axes, filter taps) are offered only when the `.npz` holds no complex or `(N, 2)` array.
- **Candidates files** belong to the whole `.npz`, since they name the recording file. Extractions are named after the array
  (`cap_iq_100.0000MHz_…`).

The sidecar is a JSON file `<file>.meta.json` next to the recording (`sample_rate_hz`, `center_frequency_hz`, `datetime` (ISO 8601),
plus `datatype` such as `ci16_le` for extension-less raw files). File-name patterns recognised: `…_855.7000MHz_10Msps.cs8`, rtl_433
(`g001_912.6M_2359.3k.cs16`), gqrx (`gqrx_YYYYMMDD_HHMMSS_<f>_<rate>_fc.raw`), SDR# and SDR++.

If the sample rate (or, for `.raw`, the sample format) is unknown, the viewer asks for it and offers to save the answer as a sidecar.
*Metadata…* (or the gear button in the editor title bar, or the command **RF Toolbench: Edit Recording Metadata**) changes
it later. In a sidecar, rates and frequencies may be numbers or strings such as `"2.4M"` or `"433.92 MHz"`.

If a recording cannot be read (a broken `.sigmf-meta`, an `.sdriq` with a bad header, an empty file…), the editor shows what
went wrong with likely fixes, a *Try again* button, and *Reopen with…* for another editor. A raw file whose size is not a whole
number of samples opens with a note suggesting the datatype may be wrong.

## Using the viewer

- **Waterfall:** time runs down, frequency across, with absolute RF on the axis.
  - Wheel zooms time around the cursor; **Ctrl/⌘+wheel** zooms frequency; **Shift+wheel** pans frequency.
  - Right-drag, middle-drag or **Alt+drag** pans. Double-click resets the view.
  - Click to move the playhead. Drag to select a time × frequency box.
- **Resolution follows the zoom:**
  - **FFT size:** each view is computed fresh at device-pixel resolution. *Auto* picks the largest FFT that still fits one bin
    per pixel, up to `rftoolbench.maxFftSize` (262144). A fixed FFT larger than that is max-pooled, so narrow signals aren't dropped.
  - **Colour range:** it moves with the bin width, so the noise floor keeps its colour as you zoom.
- **Detail:**
  - *full* averages every sample of each row.
  - *sparse* averages 32 adjacent frames from the middle of each row, which is fast for long recordings but can miss a short
    burst. *auto* chooses full whenever a view covers ≤ 134 M samples.
  - **Row = peak** shows the per-bin maximum over a row's frames instead of the mean. It's good for spotting bursts.
- **Spectrum** (top): the line at the playhead.
  - While paused it averages the waterfall row under the playhead. While playing it averages one display frame's worth of recording.
  - Wheel / drag on the spectrum zooms and pans frequency.
- **Markers** (green):
  - Shift+click (spectrum or waterfall) or **M** at the cursor adds one, snapped to the local peak. **P** or *Peak* marks the
    strongest point in view.
  - Drag a marker along the spectrum to move it.
  - The *Markers & bands* panel lists each marker's frequency and level, plus Δf / ΔdB against M1. Delete removes the last one.
- **Band labels** (magenta bars across the top of spectrum and waterfall):
  - SigMF annotations with frequency edges and a label show as bands. *Label…* (**L**) in the selection panel names the box's
    frequency span.
  - Clicking a bar zooms to that band.
  - Markers and your bands are kept per recording in the workspace, not written next to the recording.
- **Changes on disk reload in place:** when the recording, its `.sigmf-meta` or its sidecar changes, for example because your
  script wrote it again, the viewer reads it again.
  - **Kept:** zoom, playhead, selection, markers and an open Time / IQ view, clamped to the new length.
  - **A growing file** (a capture still being written) updates every 2 s. If the view was showing the end, it follows the new
    end; the whole recording stays whole.
  - **An unreadable file** (deleted, emptied, half written) keeps showing the last version, with a note in the info bar. It
    reloads when the file is readable again.
  - `rftoolbench.autoReload: false` turns this off.
- **Reopening a recording** brings back its zoom, playhead and colour range, also kept per recording in the workspace.
  - They are skipped when the recording's sample rate or length has changed since (edited metadata), so an old view is never
    forced onto different data.
  - **0** or a double-click on the waterfall shows the whole recording again. `rftoolbench.rememberView: false` turns this off.
- **Time axis:** *relative* seconds, or *UTC* wall clock (HH:MM:SS with the fraction under it) when the start time is known.
  The selection's start and end follow the same choice.
- **Overview:** a minimap of the whole recording in the waterfall's top-right corner, with the current view boxed and the
  playhead marked. Drag the box or click to move. It hides at full view. The transport bar shows the view span
  (`View 7.2 s × 540 kHz`).
- **Shortcuts:** press **?** (or the *?* button in the toolbar) for a list of every keyboard and mouse shortcut.
- **Playback:** Space plays / pauses at 0.01×–100×. *Follow* pages the view to keep the playhead visible.
  - Keys: Home / End, ← / →, `+` / `-` zoom time, `0` resets, `F` toggles follow, Esc clears the selection (or closes Time / IQ).
  - Box and marker keys: `X` extract, `T` Time / IQ, `L` label, `M` / `P` markers, Delete removes the last marker.
- **Selection panel:** shows centre, bandwidth, low / high, start, end and duration. It also measures the box from its samples:
  - **Channel power** (dBFS, window ENBW removed, so it doesn't depend on FFT size).
  - **Peak** level and frequency.
  - **Noise floor** (dBFS/Hz): the span's median bin, bias-corrected.
  - **C/N** of the box, and **peak SNR** per bin.
  - **99% occupied bandwidth.**
- **Time / IQ** (**T**): a window for working out what the signal in the box is.
  - **Top:** band power against time over the whole box.
  - **Middle:** *I / Q*, *Amplitude*, *Frequency* (instantaneous, from the phase step between samples) or *Phase*
    (unwrapped) against time. Wheel zooms, double-click shows the whole window, and samples are marked once you are zoomed in
    far enough to see them. FSK shows its tones in *Frequency*; OOK / ASK its keying in *Amplitude*.
  - **Symbol rate:** opening the window estimates it from the strongest spectral line of the power envelope |x|² (filtered
    PSK, QAM, ASK) or of the frequency transitions |Δf| (FSK). A signal filling under half the box (and holding most of what
    is in it) is first filtered to its own band. No rate much wider than that band (1.5×), nor wider than the box, is taken,
    and an unmodulated carrier has none, so the box can be loose. A very wide box around a slow signal (a thousand times its
    rate) can still give a wrong, low rate: draw the box closer. Analog modulation (FM voice or broadcast, AM) mostly gives
    none, but some still gives a rate (FM voice: see [Known limitations](#known-limitations)). A rate that may be an FM
    tone's (the frequency is mostly one sine, at half the rate or at it, as a 1010 preamble's is: a test tone, CTCSS, a
    quiet station's stereo pilot) or two tones' beat (an SSB two-tone test; a preamble cut to two lines), or broadcast FM's
    19 kHz stereo pilot, mostly says so in the note. Or type it, or drag across N symbols on the middle plot (N in *drag
    =*). *Grid* draws the symbol boundaries over the plot, aligned by maximum-energy timing; a click aligns them by hand.
  - **Right:** one of
    - **Constellation:** the raw I/Q density.
    - **Eye diagram:** the middle plot's series (I for I/Q and phase) folded two symbols wide at the symbol rate, the
      sampling instant at 0.5 T and 1.5 T.
    - **Line spectrum:** the spectrum of |x|² or |Δf| (a line at the symbol rate), or of x², x⁴, x⁸ (a clean carrier line
      for BPSK, QPSK, 8PSK respectively, at that multiple of the carrier offset: the order with the clean line is the
      modulation order). It switches to the transform the symbol-rate estimate used, |Δf| for FSK and |x|² otherwise, so
      its line is the one in the note, until you pick a transform yourself. A rate found with the DC offset taken out,
      or no rate, leaves it as it was.
    - **Folded:** the box power (whole box) or the amplitude (I/Q window) cut into one-period rows and stacked, so
      what repeats at that period (a beacon, a TDMA frame, a preamble) lines up in a column; a lean means the period is a
      little off. The period is estimated from the autocorrelation, or typed in ms.
    - **Cyclic spectrum:** the cyclic domain profile, the strongest spectral coherence (0–1) at each cycle frequency α
      (FFT accumulation method). Stationary noise has none; a digital signal shows its symbol rate and multiples even
      when filtering or noise hide the |x|² line. The lowest strong α is picked and its multiples dashed.
    - **Power CCDF:** how often the instantaneous power exceeds its average by x dB, with the peak-to-average ratio and
      the Gaussian-noise curve. Constant-envelope signals (FM, FSK, GMSK) hug 0 dB; OFDM and noise follow the curve.

  The I/Q is the box's bins cut out of one FFT and inverse-transformed: a brick-wall band filter, for looking at.
  - It covers up to 2²¹ input samples (0.21 s at 10 Msps). For a longer box, the window sits on the playhead if it's in the box,
    else on the box's strongest stretch. Click the power plot to move it.
  - Nothing is demodulated: there is no carrier recovery, and the timing grid is a view, not a symbol decoder.
  - *Zoom* fits the view to the box. *Play* plays just that span.
  - *Run tool…* (or **E**) runs your own program on the box. Add tools in your user settings:
    ```json
    "rftoolbench.tools": [
      { "name": "inspectrum", "command": "inspectrum -r ${rate} ${data}" },
      { "name": "my decoder", "command": "python3 ~/decode.py ${meta} --centre ${frequency}" },
      { "name": "my filter", "command": "python3 ~/filt.py ${data} ${output}", "output": "cf32" }
    ]
    ```
    The box is extracted to a temporary SigMF (cf32_le at the decimated rate) and the command runs in a terminal there.
    Placeholders, each quoted for your terminal's shell (POSIX, PowerShell or cmd), so write them bare, never inside quotes of your own: `${meta}`, `${data}`, `${base}`, `${rate}`, `${frequency}`, `${bandwidth}`,
    `${start}`, `${end}`, `${recording}`, `${output}`. The setting is user-only: a workspace's settings cannot add commands.
    - **`${output}`** is a path for your tool to write a result to. Its type comes from the entry's `output` (default `cf32`;
      also `cs16`, `cs8`, `cu8`, `npy`, `wav`, `sigmf-meta`…).
      - **Opening:** once written, the result opens beside the recording, and each later run reloads it in place.
      - **Metadata:** raw, `.npy` and `.npz` results get a sidecar with the box's rate and centre (a WAV the centre), so they
        open ready to view. A tool that changes the rate can write its own `${output}.meta.json`, which is then left alone.
      - **SigMF:** with `"output": "sigmf-meta"` the tool writes `${output}` and the matching `.sigmf-data` beside it; the
        pair opens once both are there.
      - **Waiting:** a one-off run waits 30 minutes for its result; a bound one (below) waits as long as it is bound.
    - **Rerun on save:** after a run, *Rerun on save* binds the tool, the box and the recording to a file you pick (your
      script), or to any file you save.
      - **Each save** reruns it in the same terminal. The extraction is reused while the recording file is unchanged, and
        made again (under a new name, so a run still reading the last is not disturbed) when it changes.
      - **A save while the tool is still running** (a GUI, a long job) stops it with Ctrl+C and starts the new run; a tool
        that ignores Ctrl+C has its terminal closed after 3 s, and the run starts in a new one. This needs VS Code's
        terminal shell integration (VS Code 1.93+ with bash, zsh, fish or PowerShell; a new terminal is given up to 3 s to
        start it). With `rftoolbench.rerunStopsRunning` off, the rerun waits for the last run to end or its terminal to
        close (saves meanwhile make one more run; stopping the binding drops it). Without shell integration (cmd.exe, or
        turned off), each save types its command into the terminal, which runs them one after another.
      - **Stopping:** the status bar shows the binding; click it (or run **RF Toolbench: Stop Rerunning the Tool on Save**) to
        stop.
      - **Edit, save, look:** with `${output}` and auto-reload, the result redraws after every save.
  - *Listen* (or **A**) demodulates the box as FM, AM, USB or LSB and plays it as audio, from the playhead if it is inside
    the box; the playhead follows what you hear. The box's width is the receiver bandwidth: for USB / LSB put the box's
    lower / upper edge on the suppressed carrier. Levels are automatic (slow AGC). **A** or **Esc** stops.
  - *Extract…* (or **X**) channelizes the box out to its own file. See *Extracting signals* below.
  - *Copy candidate* copies the box as a candidates-file entry (absolute `frequency_hz`, `bandwidth_hz`, `start_time_s`,
    `end_time_s`; see [Candidates file format](#candidates-file-format)), ready to paste into a list of your own.
  - *Copy as code…* (or **C**, which repeats the language used last) copies code that loads exactly the box's samples:
    - **Languages:** Python / NumPy, C, or MATLAB / Octave.
    - **What the code does:** it reads the same bytes the viewer does, at the box's byte offset in the data file. Integers are
      scaled to full scale as shown here. The box centre is then mixed to 0 Hz, and comments give the rate and frequency span.
    - **Reading:** every format, NumPy files included, is read at the array's byte offset with `np.fromfile`, `fread` or
      `fseeko`, with the byte order handled. That works for an `.npz` member without loading the whole array, and for a `.npy`
      cut shorter than its header.
    - **The box's edges** round to samples exactly as *Extract* and Time / IQ do.
    - **Checked by the tests:** the generated code is run in Python, C and Octave, and its output matched against the viewer
      for every sample format.
- **Colour:** the default map is *nightfire*. It runs from a navy noise floor through blue, purple, crimson, red and orange to
  gold, so the noise stays dark and signals burn bright. A dB colour bar sits right of the waterfall. turbo, viridis, inferno and gray are in the menu; `rftoolbench.colormap` sets the default.
- **Spectrum traces** (the *Traces* row):
  - A blue averaged trace over a white live one. The average is exponential in linear power, each new line weighing 1/N;
    the depth menu sets N, from 2 to 128.
  - *Max hold* (orange) and *Min hold* (cyan) are optional.
  - *Persistence* draws, behind the traces, how often each level occurred at each frequency over the visible time span
    (hot = often), as a real-time analyser's density display does. The workers count every FFT frame in the view (up to
    65,536, evenly spaced beyond that); while they work, the waterfall rows stand in. A weak burst that an average hides, or two signals
    sharing a frequency at different levels, stand out as separate bands.
  - Markers, mask and reference work from the average when it's shown, else the live line.
- **Reference:**
  - *Freeze* (**R**) keeps the current trace as a dashed grey reference. It stays put by frequency while you zoom, and moves
    with the bin width like the noise floor.
  - *Live − ref* plots the difference in dB on a ±30 dB axis, to see what changed.
- **Mask and new energy** (the *Mask* row): spectrum masking and new-energy detection.
  - **Learn from view** sets the mask to the per-frequency peak of the visible waterfall plus the margin. Zoom onto a quiet
    stretch first; everything on screen then becomes the baseline. **Flat** sets a level line at the trace's median plus margin.
    The trace is an average (or, with *Average* off, a short one), and noise in a scan's cells peaks well over it: each
    cell's power is exponential. So a scan raises a flat line to where noise alone would make about one event (over a
    million cells, about 9.5 dB), says so, and draws the raised line dashed on the spectrum: the margin is over the noise's
    peaks, as a learned mask's is. A flat mask saved by an earlier version is read the same way.
  - The mask is drawn only over its own span. The trace's excess over it is filled red.
  - *Edit*: drag points, click to add one, right- or Alt-click to delete.
  - The mask is saved with the recording's markers and bands.
  - *Occupancy* (with a mask) plots, in green on a 0–100 % scale, the share of the visible waterfall rows in which each
    frequency is above the mask: a channel's duty cycle, with its mean over the mask's span. Against a flat mask it cuts
    over the line where noise reaches in one cell (a row at one frequency) in a thousand, for what the rows hold (one frame
    or an average of many; the mean or the per-bin peak), so noise alone reads about 0 %. The caption gives that level. It
    is not a scan's: a scan raises the line to where noise would make about one event in the whole scan, usually higher,
    so a weak but lasting signal can show occupancy and give no event.
  - **Find new energy** scans the whole recording over the mask's span:
    - Every sample is used, at the mask's bin width, with each row the per-bin peak of its frames.
    - Cells above the mask are joined into events when within 3 columns and 10 ms (at least 2 rows, at most 64) of each
      other: a burst's skirts, a keyed carrier's pulses and a noise-like signal's speckle stay one event. FSK whose tones
      are far apart, with nothing over the mask between them, gives one event per tone.
    - Every region is listed with start, duration, centre, width, peak and how far it rose over the mask, and boxed in red on
      the waterfall.
    - Clicking a row selects and measures that event and brings it into view.
  - **Measured on the 60 s, 10 Msps P25 recording:** a mask learned over 856.0–856.6 MHz from a quiet 14–25 s stretch.
    - The scan found exactly the three voice bursts on 856.488 MHz (4.3–11.0 s, 26.1–33.7 s, 45.4–55.5 s), plus one
      0.5 dB, 15 ms blip.
    - It took 46 s cold from the USB disk and 3.3 s cached.
- **Candidates** (*Candidates…* in the toolbar) shows a list of boxes over the recording: the output of your own detector,
  classifier or decoder, written in the [candidates file format](#candidates-file-format).
  - Every candidate is boxed in cyan with its id (and label) on the waterfall, and listed (the first 2000; all are drawn). Click a
    row or a box to select it, measure it and bring it into view; Extract…, Time / IQ and the rest then work on it. When the
    file gives labels, the filter shows one label at a time.
  - A warning appears when the file names another recording, a different sample rate or centre, or when candidates fall
    outside this recording.
  - The file is remembered per recording and reloads with it; *Clear* forgets it.
  - From the explorer, right-click a `.json` → **Show Candidates on Their Recording** opens the recording the file names, with
    the candidates on it (asking for the recording if the file names none, or it has moved).

## Candidates file format

A candidates file is JSON: an object with a `candidates` array, or just the array. Each candidate is a time × frequency box.
A JSON Schema is in [`docs/candidates.schema.json`](docs/candidates.schema.json).

```json
{
  "recording": "capture_855.7000MHz_10Msps.cs8",
  "capture": { "sample_rate_hz": 10000000, "center_frequency_hz": 855700000 },
  "candidates": [
    { "id": "c1", "frequency_hz": 856487500, "bandwidth_hz": 12500, "start_time_s": 4.31, "end_time_s": 11.02, "label": "P25", "records": 12 },
    { "id": "c2", "frequency_hz": 855212500, "bandwidth_hz": 25000, "start_time_s": 20.5, "end_time_s": 20.9 }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `candidates[].frequency_hz` | yes | Absolute centre frequency (Hz), on the same scale as the recording's centre frequency (use offsets from 0 for a recording with no centre frequency). |
| `candidates[].bandwidth_hz` | yes | Width of the box (Hz). |
| `candidates[].start_time_s` | yes | Start, seconds from the recording's first sample. |
| `candidates[].end_time_s` | yes | End, seconds from the recording's first sample. |
| `candidates[].id` | no | Shown on the box and in the list. Default `#1`, `#2`, … in file order. Also appended to file names by *Extract all…*. |
| `candidates[].label` | no | What the signal is (protocol, class, note). Shown with the id; the list can be filtered by it. |
| `candidates[].records` | no | A number shown in the list's *Records* column (for example, messages decoded). |
| `recording` | no | The recording the boxes belong to (absolute, or relative to the candidates file). Lets the explorer command open it, and warns when the boxes are shown over a different recording. |
| `capture.sample_rate_hz`, `capture.center_frequency_hz` | no | Warn when the recording the boxes are shown on differs. |

Entries missing one of the four required numbers are skipped (and counted in a warning); other fields are ignored, so a
detector can keep its own extra data in the same file. At most 20 000 candidates are loaded. *Copy candidate* in the selection
panel produces an entry in this format.

## Extracting signals

*Extract…* does three things:
1. Asks for the output rate:
   - the decimated rate (bandwidth × `extract.bandwidthMargin`, integer decimation), or
   - an exact rate (48 k, 96 k, or custom).
2. Asks where to save, starting in the last folder used, else `<workspace>/extracts/`.
3. Extracts with cancellable progress, then opens the new recording beside the original.

*Extract all…* in the candidates panel does the same for every listed candidate (respecting the filter): one rate prompt (the
decimated rate follows each candidate's own bandwidth, or an exact rate for all), one folder, one cancellable progress bar.
Files are named like single extractions plus the candidate id. A candidate that fails is reported at the end and the rest carry on.

The DSP is plain JavaScript on worker threads (`src/dsp/channelize.js`), so the editor never blocks:
- **Mix and decimate:** the box's centre is shifted to 0 Hz and low-pass filtered and decimated by
  q = ⌊rate / (bandwidth × margin)⌋ with a 20q + 1 tap Hamming-windowed sinc (cutoff at the new Nyquist), zero-phase. The
  work is split across up to 8 threads.
- **Exact rate:** a polyphase rational resampler (up/down, denominator ≤ 4096) with a Kaiser (β = 5) windowed sinc.
- Both stages stream, so the selection's length is limited by disk space, not memory. Results match `scipy.signal.decimate`
  (`ftype="fir"`) and `scipy.signal.resample_poly` to float32 precision.

The reader takes the recording as it is (raw, WAV, `.sdriq`, NumPy or SigMF), so nothing is converted first. The output is a
cf32 SigMF pair with:
- the box's centre as `core:frequency`,
- the start time offset to the box,
- a description of the source and settings.

Measured: 5 s of a 12.5 kHz channel out of a 10 Msps cs8 recording, resampled to 48 ksps, took 1 s (32-core machine, file in
page cache).

| Setting | Default | |
|---|---|---|
| `rftoolbench.extract.bandwidthMargin` | 2.0 | output rate = bandwidth × margin |
| `rftoolbench.extract.guardSeconds` | 0 | padding either side of the box |
| `rftoolbench.extract.directory` | last used | where the save dialog starts |

## Filter response

**RF Toolbench: Show Filter Response** plots an FIR filter's magnitude, phase and group delay.

- **Where the taps come from:**
  - **Selected text:** select them in any editor and right-click. Accepted forms:
    - a Python list or `np.array([...])`, or a NumPy repr;
    - a C / C++ initialiser (`{...}`, `{{re, im}, ...}` pairs, `std::complex<float>(1, 2)`, `CMPLXF(1, 2)`, `1.0f + 2.0f*I`);
    - a MATLAB vector (`[a b c]`, `...` continuations), or MATLAB's console output;
    - a plain list, one per line or comma-separated; a table with a header line, with columns `value`, `index, value` or
      `re, im`;
    - a Xilinx `.coe` (`radix` 10 or 16).
  - **Several arrays:** when the text holds more than one array (`lfilter(b, a, x)`, a header with two filters), select the
    one you mean: the command will not guess. Arithmetic such as `1 - 2` is refused rather than guessed at.
  - **Complex values:** written as `1+2j`, `1+2i` or `complex(1, 2)`.
  - **A file:** right-click a `.npy`, `.npz`, `.txt`, `.csv`, `.taps`, `.fir` or `.coe` in the explorer.
  - **Pasted:** with nothing selected, the active document is used if it is just a list of taps; otherwise you are asked to
    paste them.
- **Sample rate:** the frequency axis is at the open recording's rate; with none open, the last rate you typed in the panel
  (SI suffixes, `1` for cycles / sample).
- **The plot:**
  - real taps are plotted from 0 to fs/2; complex taps from -fs/2 to fs/2, so an asymmetric response shows both sides;
  - magnitude is relative to the peak, in dB or linear;
  - group delay is hidden where the response is 40 dB under its peak.
- **Measurements:**
  - the peak, and the gain at DC;
  - the -3 dB edges of the passband around the peak;
  - on each side, the stopband: its attenuation (the peak over the highest lobe beyond the first null) and its edge (where the
    response first falls to that lobe's level);
  - for a band-stop, the notch: its depth and its -3 dB edges;
  - whether the filter is linear phase, and its delay.
- **Passband ripple:** dips deeper than 3 dB count as part of the passband if the response comes back up before falling 20 dB.
- **Values:** edges and lobes are refined on the exact response, not just read off the plotted grid, so they are accurate to
  well under 0.1 dB.
- **Overlay on a recording:** with a recording open, *Overlay on* draws the response (at that recording's rate) on its
  spectrum, centred on the frequency you give (negative allowed), with 0 dB at the top of the plot. This shows what the filter would keep.
  Click the green *filter* chip in the viewer to remove it.

## Comparing two recordings

**Compare…** (in the Traces bar), or **RF Toolbench: Compare With Another Recording…**, puts another recording's spectrum
over this one as a pink trace. Use it for before and after: a filter's input against its output, or yours against a
reference.

- **Frequency:** absolute. A decimated, shifted output (an extraction, or your DSP's output with its centre in the SigMF) lands
  where it came from. Outside its band there is no pink trace.
- **Time:** the trace follows the playhead, at the matching time in the other recording. They are lined up by, in order:
  - where an extraction came from: extractions record their source and start (`rftoolbench:source`);
  - both recordings' `core:datetime`, keeping fractions of a microsecond;
  - their starts, with a note.
  - Click the **vs** chip to set the offset by hand.
  - Before the other recording starts, or after it ends, the label says it is not recording at that time.
- **Levels:**
  - The trace is in dBFS per bin, at about this spectrum's bin width (capped by the FFT size setting and the other recording's
    length). Where its bins are narrower, each column shows the peak of those under it, as the waterfall does, so tones
    compare.
  - When the other recording is too narrow for bins that wide, the label says how much its noise level differs.
- **Which recording:** a recording open in a viewer is compared as it is shown there: its `.npz` array, and metadata
  entered for the session. Otherwise, an `.npz` file's first I/Q array is used.
- **Extractions of extractions:** these are followed back to the source when each one is still beside the one made from it.
  An extraction records its source's name, rate and length, so a different file of the same name does not count.
  - **Live − ref** plots the difference.
- **Linked viewers:**
  - **Open beside, linked playhead** opens the other recording beside this one. Moving either playhead (clicking, scrubbing,
    playing) moves the other, which scrolls to keep it in view.
  - **…and zoom** links the view too: time span and absolute frequency.
- **Notes:** recordings that do not overlap in time or frequency get a note saying where each one lies. **✕** stops comparing,
  in both viewers.

## Generating test signals

**RF Toolbench: Generate Test Signal** writes a SigMF recording from a recipe, for testing DSP code against known signals.

- **Recipes:** a JSON file. Run the command with nothing open to save an example to start from.
- **Generating:** run it with the recipe open (saved or not: an unsaved one asks where to write the recording), or
  right-click a `*.recipe.json` file in the explorer.
- **Output:** the recording goes beside the recipe (`bursts.recipe.json` gives `bursts.sigmf-meta` / `.sigmf-data`, or set
  `"output"`) and opens in the viewer.
- **Overwriting:** a recording of the same name that the command did not make is never overwritten without asking.
- **From a terminal or CI** (in a clone of this repository: `tools/` is not in the packaged extension):
  `node tools/synth.js recipe.json [--out base] [--force]`, or `node tools/synth.js --example`. As the command, it refuses
  to overwrite a recording it did not make unless given `--force`.

```json
{
  "sample_rate": 1e6, "duration": 1, "center_frequency": 433.92e6, "seed": 1, "noise_dbfs": -50, "datatype": "cf32_le",
  "signals": [
    { "type": "psk", "order": 4, "symbol_rate": 50e3, "frequency": 100e3, "start": 0.1, "duration": 0.3, "snr_db": 20 },
    { "type": "fsk", "order": 2, "symbol_rate": 10e3, "deviation": 10e3, "frequency": -100e3, "start": 0.5, "snr_db": 15 }
  ]
}
```

- **Signals** (`frequency` is the offset from the centre, Hz; `start` and `duration` in s):
  - `tone`: a single frequency;
  - `chirp`: a linear sweep from `frequency` to `to`;
  - `noise`: band-limited noise, `bandwidth` wide;
  - `psk`: `order` 2 / 4 / 8;
  - `qam`: `order` 4 / 16 / 64 / 256;
  - `ook`: on / off keying.
  - `fsk`: `order` 2 / 4 / 8, continuous phase. The outermost tones sit ±`deviation` either side of centre (default:
    `symbol_rate` / 2), the others evenly between, 2·`deviation` / (`order` − 1) apart.
  - **Pulses and timing:** PSK, QAM and OOK use root-raised-cosine pulses (`rolloff`, default 0.35). `timing` offsets the
    first symbol, in symbols. `phase` fixes the starting phase; otherwise it is random.
- **Levels:**
  - `noise_dbfs` is the background noise's total power across the band (`null` for none).
  - A signal's `snr_db` is its power over the noise in its own bandwidth: the symbol rate (PSK, QAM, FSK, OOK), the sweep (a
    chirp), the band (noise), or the whole band (a tone).
  - `power_dbfs` sets a level directly instead: at most +20 (0 is full scale; above it a `ci16_le` file clips).
- **Truth:**
  - each signal becomes a SigMF annotation (shown as a band in the viewer);
  - its `rftoolbench:truth` holds the true parameters: type, order, symbol rate, frequency, timing, SNR and power;
  - the recipe itself is kept in the global `rftoolbench:recipe`.
- **Repeatable:** the same recipe and `seed` give byte-identical files. Each signal has its own random stream (seeded by its
  place in the list), so appending a signal leaves the others as they were; inserting one earlier changes those after it.
- **Datatypes:** `cf32_le`, or `ci16_le` (full scale = 1.0; values that clip are counted and reported).
- **Errors:** unknown fields and impossible values (a signal outside the band, a burst past the end) are refused, with the
  reason.

## Command line

`bin/rftoolbench.js` (`npx rftoolbench` in a checkout) renders and measures with the viewer's own DSP code. Use it in CI,
reports, or tests of DSP code that check its output against stored values.

```sh
rftoolbench render  capture.sigmf-meta --time 0.1:0.4 --freq 433.8M:434.1M --out burst.png
rftoolbench render  capture.sigmf-meta --kind spectrum --offset -200k:200k --range -100:-20 --out spectrum.png
rftoolbench measure capture.sigmf-meta --time 0.1:0.4 --offset 50k:150k > burst.json
rftoolbench measure raw.bin --datatype ci16_le --sample-rate 2.4M --center 100M
```

- **The box:** `--time T0:T1` (s; `250ms` and `40us` work too), and `--freq LO:HI` (absolute Hz, so the centre frequency must
  be known) or `--offset LO:HI` (from the centre). The default is the whole recording. Frequencies take SI suffixes (`2.4M`,
  `500k`). `--opt=value` works as well as `--opt value`; `--help` prints the usage.
- **`render`** writes a PNG and prints its details (range, FFT size) as JSON.
  - **What:** a spectrogram (time downward, as in the viewer) or the box's average spectrum (`--kind spectrum`).
  - **Options:** `--width` / `--height` (pixels), `--fft auto|N` (a power of two from 64; `64k` = 65536), `--window`, `--colormap`,
    `--range LO:HI` (dBFS; automatic by default).
  - **Output:** `--out`, or beside the recording, named for it (and for the `.npz` array drawn), its size and kind.
  - **Deterministic:** the same input and options give the same bytes.
- **`measure`** prints JSON.
  - **The selection panel's measurements:** channel power, peak, noise floor and density, C/N, occupied bandwidth.
  - **Time / IQ's estimates:** symbol rate, CCDF / PAPR, and the x², x⁴, x⁸ carrier lines.
  - **The same numbers as the viewer,** because they come from the same functions. `--no-time-domain` skips the Time / IQ part.
  - **Which samples Time / IQ uses:** a long box is cut to a window of samples. The viewer centres it on the playhead when
    that lies inside the box; `measure` has no playhead, so it takes the box's strongest stretch unless given `--focus T` (s).
    To match a viewer reading, give the playhead's time as `--focus`.
  - Absolute frequencies are `null` when the recording's centre frequency is unknown; the `offset_` ones are always given.
- **Metadata:** `--sample-rate`, `--center`, `--datatype` and `--member` give what a file lacks, as in the dev server. Notes
  on the file (several channels, a short file) go to stderr.
- **Exit codes:** 0 on success (also when a reader such as `head` stops early), 1 on an error, said in one line on stderr
  (a full disk included), 3 when `score` falls below a minimum. Output closed with `>&-` cannot be told from
  `> /dev/null` (Node opens `/dev/null` in its place), so it exits 0 with nothing written.

## Scoring a detector

Measure how good a detector is on a capture: label the ground truth once, load the detector's output as a candidates file,
and score it.

- **Ground truth:**
  - Draw a box and click **Add to truth** (selection panel).
  - For a SigMF recording you choose once where labels go:
    - **into its `.sigmf-meta` as annotations:** text is only inserted, so everything else in the file stays byte for byte as
      it was;
    - **or a truth file beside it:** `capture.truth.json` for `capture.sigmf-meta`, and the whole file name plus
      `.truth.json` for others (`capture.cf32.truth.json`). A truth file is a candidates file, so a script can write one
      too. A new one starts with the recording's SigMF annotation boxes, since scoring then reads the file instead.
    - If a label can't be written, nothing is remembered and you're asked again next time. Boxes are cut to the
      recording's time span and band.
  - Other recordings use the truth file.
  - Scoring reads the truth file if there is one, else the recording's SigMF annotations that are boxes (with a sample
    count and both frequency edges). Recordings from **Generate Test Signal** come with their truth this way.
- **Score** (in the candidates panel) matches the candidates to the truth.
  - **Matching:** a candidate matches a truth box when they overlap by at least **IoU ≥** the threshold (default 0.5). IoU
    is the intersection over union of the two time-frequency boxes, and an overlap equal to the threshold matches.
    Matching is one to one and optimal: the most hits possible, then the most overlap in all. (Taking the best overlap
    first can cost a hit when boxes overlap several others.) Boxes that overlap form groups, each solved on its own; a
    group too large to solve within its budget (a crowd of several thousand mutually overlapping boxes, or a chain of
    about 5000 neighbours overlapping each other), and every group once all of them together have used a larger budget,
    is matched best overlap first; the score's `matching` field (in the saved and command-line JSON) says so. Matches are
    listed best overlap first.
  - **One to one:** each box counts once. Boxes are told apart by position, so a
    detector may repeat ids.
  - **What is scored:** the candidates file as it is when you click Score (reloaded, in case the detector has rerun), and
    all of it: the waterfall draws at most 20 000, and the summary says so when there are more.
  - **On the waterfall:** hits are drawn in green, false alarms in red, and missed truth boxes dashed in orange.
  - **The summary line:** hits, misses, false alarms, precision, recall, F1, and the rms start-time and centre-frequency
    errors of the hits.
  - **Save score…** writes everything as JSON: each match with its IoU and its start, end, centre and bandwidth errors, plus
    the lists of misses and false alarms.
- **In CI:**
  - Run `rftoolbench score capture.sigmf-meta --candidates detector_out.json [--truth truth.json] [--threshold 0.5]
    [--min-precision 0.9] [--min-recall 0.8]`.
  - It prints the same JSON, and exits with 3 when the score is below a minimum. With no candidates, precision is
    undefined (`null`), which meets only `--min-precision 0`; likewise recall with no truth.

## Viewing an array from the Python debugger

While a Python program is paused under the debugger (debugpy), right-click a variable in **Variables** and pick **View in
RF Toolbench**. In the editor, select an expression, right-click and pick **View in RF Toolbench**.

- **Arrays:**
  - 1-D complex arrays (complex64 / complex128; an (N, 1) column too);
  - real (N, 2) arrays of I, Q pairs. Integer pairs are scaled to full scale as the viewer reads them (int16 / 32768).
  - Anything else gets a message saying what it is.
  - A masked array is viewed as its data: the mask is dropped.
- **Sample rate:**
  - It is asked for, offered from a number (not a flag) above 0 in a variable named like `fs`, `sample_rate`, `samp_rate`,
    `sampling_rate`, `sr` or `rate` (in that order; a local wins over a global of the same name). Write `M` for mega: a lower-case `m` is refused.
  - Once given, it is remembered for that expression.
  - A variable like `fc` or `center_freq` sets the centre frequency.
- **How it works:**
  - The array is written by the program itself, through the debugger, as a cf32 SigMF recording in a temporary folder. It
    then opens beside the editor.
  - The expression is passed as a string, so nothing in it can break the code around it. It sees the frame's locals and
    globals as one namespace, as code typed at that line would (a comprehension can use the locals).
  - The folder is private to you (`0700`); a folder of that name made by someone else is refused.
  - It needs NumPy in the program, and the program running on this machine. A program in a container or on another
    machine writes where this window cannot see, and is told so.
- **Update at each stop** (offered after opening) writes the array again whenever the program stops. The open viewer then
  reloads with auto-reload. An expression not in scope at a stop is skipped, with a status-bar note. The sample rate and
  centre stay as first chosen.
- **Cleanup:** the files are removed when the debug session ends, and the folder when the window closes. Folders left by
  windows that crashed are removed at the next start.

## Jupyter notebooks

`show(x, fs, fc)` draws a complex array as a waterfall and spectrum below the cell, in VS Code's notebooks.

- **Setup:** run **RF Toolbench: Insert Notebook Helper**. It adds the helper (`python/rftoolbench_show.py`, about 100
  lines of NumPy) as the notebook's first cell, so it works with any kernel. Run that cell once.
- **Use:** `show(iq, fs=2.4e6, fc=433.92e6)`. `x` can be 1-D complex, 1-D real, or (N, 2) I/Q pairs. `name=` labels it.
- **Small notebooks:** the array is written to a cf32 SigMF file and the output holds only its name, so a notebook full of
  waterfalls stays small. By default the file goes in a private temporary folder (named after the data, so a rerun
  rewrites it). Pass `path=` to keep it beside the notebook.
- **In the output:**
  - drag across the waterfall to zoom; double-click or **Reset zoom** to see it all;
  - the spectrum below is the view's average;
  - **Open in viewer** opens the recording in the full IQ viewer, for everything else.
- **Limits:**
  - The rows are computed by the extension's worker pool, so the kernel must run where VS Code's extensions do (with
    VS Code Remote, the remote machine). An output written on another machine says so, naming both; one whose file
    is merely gone (a restart) says to run the cell again. A kernel in a container or WSL may share this machine's
    name: then the message gives both causes.
  - Temporary files don't outlive a restart: run the cell again. Ones not shown for a week are removed.
  - An output only names a file, and the extension reads only plain `.sigmf-meta` / `.sigmf-data` pairs tagged as
    written by `show()` (no links, pipes or devices), never echoing their contents in errors. The tag is a sanity check,
    not a guarantee: a notebook and recording from someone else can still have a waterfall of their own data drawn.

## How it works

```
webview (media/viewer.js)         extension host (src/)                       worker_threads (src/dsp/worker.js)
 canvas waterfall + spectrum  ->  session.js: planView() for the viewport  ->  SampleReader positioned reads
 asks for {t0,t1,f0,f1,rows,cols} pool.js: rows split coarse-to-fine       ->  window + radix-2 FFT, mean / peak per row
 <- rows stream in (dBFS)     <-  batched every 30 ms                      <-  (one shared read lock: HDD-friendly)
```

- **Nothing is precomputed or cached on disk.** Each viewport is computed fresh, so a 6 GB capture opens as fast as a small one.
- **Coarse to fine:** rows arrive every 64th first, then every 16th, every 4th, and the rest. The whole time span appears
  almost at once and then sharpens. Until then each row shows the nearest computed one, and on a zoom or pan the previous image
  is redrawn at the new mapping straight away.
- **Measured on 10 Msps cs8 recordings on a USB hard disk:**
  - 1.5 GB file, cold cache: the full time span is visible after 0.9 s and complete after 26 s.
  - The same view from page cache: 0.65 s.
  - A 10 s × 200 kHz zoom at 131k-point FFTs: 1.4 s.
- **Levels are dBFS:** a full-scale complex tone reads 0 dB. Integers are scaled to full scale (int8 / 128, int16 / 32768;
  cu8 is centred on 127.5).
- **No dependencies or build step:** plain CommonJS on VS Code's own Node. No npm is needed.

## Development

No build step and no dependencies: the tests use Node's built-in runner (Node 18 or later; VS Code's own bundled Node works).

```bash
node --test test/*.test.js                               # ~300 unit tests, about a minute (see below)
node --test test/ui/*.test.js                            # the viewer in headless Chrome: draws, no errors, no text over text (npm run test:ui)
node tools/devserver.js <recording> [--candidates FILE]  # the viewer in a browser, same host code (UI work)
node tools/symrate-sweep.js [--seed 1] [--count 40]      # symbol-rate estimator accuracy and false alarms (before / after a change)
node tools/make-examples.js [folder]                     # example recordings, one folder per feature (default test/workspace/)
python3 tools/package_vsix.py                            # -> dist/rftoolbench-<version>.vsix (no Node tooling needed)
npx @vscode/vsce package                                 # or the standard packager (honours .vscodeignore)
code --install-extension dist/rftoolbench-<version>.vsix # then: Developer: Reload Window
```

The tests use synthetic recordings written to a temporary folder, so they need no sample data. Real captures go in
`sample/` (git ignores it): `test/sample.test.js` describes, measures and renders every recording there, and holds one
with a `<name>.expect.json` beside it to what it says, for example
`{"symbol_rate": null, "occupied_bandwidth_hz": [100000, 250000], "box": {"time": "0:5", "freq": "99.8M:100M"}}`
(no symbol rate expected: analog FM). It is skipped when `sample/` holds no recordings.

`test/ui/` runs the viewer in a real browser: headless Chrome or Chromium, driven over its DevTools protocol (Node 22+'s
own WebSocket, still no dependencies), showing `tools/devserver.js`. The page records every piece of canvas text with its
box, so the tests catch labels drawn over each other. A browser is found from `RFTB_CHROME`, the PATH, or Playwright's
download cache (`npx playwright install chromium`); without one the tests are skipped. They launch it with
`--no-sandbox`, as Playwright does (Ubuntu 23.10+ withholds the user namespaces its sandbox needs); the page is only the
local devserver.

| File | Covers |
|---|---|
| `util`, `datatypes` | SI parsing / formatting; every sample datatype, both byte orders, aligned and unaligned |
| `formats`, `formats_edge` | SigMF, `.sdriq`, WAV / RF64, raw, sidecars, file-name metadata, and broken or odd files |
| `codegen` | *Copy as code*: offsets for every format; the Python, C and Octave snippets run and checked against the viewer's reader (each skipped if that language is not installed; `RFTB_PYTHON` picks a Python with NumPy) |
| `runner` | `${output}` and its sidecar, rerun-on-save bindings, and the whole Run tool flow through the editor with a stand-in `vscode` module whose terminal runs the command |
| `filter` | filter taps parsed from Python, NumPy, C, C++, MATLAB and plain lists (and `.npy`); the response of a moving average and of windowed-sinc low-passes against closed forms and the exact response (within 0.1 dB); complex taps; the panel and overlay through the `vscode` stand-in |
| `compare` | an extraction (decimated, shifted) lines up with its source: the tone at the same absolute frequency and level, the burst at the same time; alignment by extraction, start times (sub-millisecond) or by hand; recordings that do not overlap; the command, linked playhead and zoom, offset, stopping |
| `synth` | test signals: each type's SNR, centre and symbol rate measured back from the file (the symbol rate by Time / IQ's estimator, within 1 %), the annotations, byte-identical repeats, recipe checking, the command and the CLI |
| `score` | matching at the IoU threshold exactly (constructed overlaps), one to one, totals that add up (also over random boxes); labels inserted into `.sigmf-meta` files of several layouts leaving every other byte; truth files; Score in the session; Add to truth and Save score in the editor; `rftoolbench score` and its exit code |
| `cli` | `render` gives byte-identical PNGs with signals in the right place; `measure` equals the viewer's numbers (through the worker pool) and stored values within tolerances; errors and exit codes |
| `debugview` | the generated Python expression run for real (NumPy) in a stand-in debug session: complex64 / complex128 / (N, 2) float and int16 pairs written as cf32, quoting (quotes, backslashes, comments, new lines), the sample rate and centre found by name, messages for other types; the command (rate offered or remembered, opened beside, updated at each stop, files removed when the session ends); stale folders |
| `notebook` | the helper run for real (NumPy): the recording written, only a small reference in the output, pairs / real arrays, refusals; the bridge on a real worker pool (the tone in the right column, zoom, newer requests win, only the helper's recordings read); the renderer's round trip against a stand-in DOM; Insert Notebook Helper |
| `watch` | auto-reload: settled rewrites, atomic replacements, growth, files appearing; workers read the new file after a reload |
| `numpy` | `.npy` header versions, dtypes and shapes, `.npz` members (zip64, compressed refused), scalar metadata |
| `npzswitch` | Show Another Array: the viewer switched in place to that array's metadata, marks and view; dismissing, cancelling; the old page's last messages ignored |
| `tools` | shell quoting (round-tripped through /bin/sh), placeholders, validation of the tools setting |
| `demod` | FM, AM, USB, LSB demodulation of known tones; sideband rejection; audio made in chunks matching audio made whole |
| `signal` | symbol rate, timing, eye, line spectra, CCDF, persistence and occupancy on synthetic BPSK / QPSK / FSK / noise |
| `dsp`, `analysis`, `mask` | FFT, windows, view planning, spectrogram rows, measurements, Time / IQ, masks and new-energy search |
| `channelize`, `extract`, `extract_plan` | the decimator and resampler against direct reference implementations, extraction end to end, refusals |
| `pool`, `session` | worker pool (including a worker dying mid-job), the host side of the viewer message by message, the error page |
| `candidates` | the candidates file format and its checks |
| `package` | `package.json` against the code (commands, editors, settings), every element the webview uses exists in the page, shortcuts in the help are handled |

If `node` is not on your PATH, a VS Code remote server's bundled one works: `~/.vscode-server/cli/servers/*/server/node`.

To debug: open this folder in VS Code and press F5 (*Run RF Toolbench*). That starts an Extension Development Host on
`test/workspace/` (VS Code won't open this folder in a second window). Put recordings there (git ignores them), or run
*RF Toolbench: Generate Test Signal* and choose *Create example recipe*, then run it again with that recipe open.

To fill that window with something to try, run `node tools/make-examples.js` first (about 35 s, about 160 MB). It writes
twelve numbered folders into `test/workspace/`, one per feature, each with a `README.md` saying what to try:

| Folder | For |
|---|---|
| `01-viewer-basics` | zoom, markers, selection measurements, playback; short bursts for *Row = peak* |
| `02-time-iq` | one clean BPSK, QPSK, 8PSK, 16QAM, 64QAM, 2FSK, 4FSK and OOK burst each, a low-SNR QPSK, and a 4FSK the symbol-rate estimate misreads |
| `03-listen-demod` | WFM, NBFM, AM, USB and LSB stations playing tones |
| `04-extract` | six narrow channels in 2 MHz, with a candidates file for *Extract all…* |
| `05-mask-new-energy` | signals that are always on, then new ones to find |
| `06-candidates-scoring` | ten bursts (the truth), a good detector's candidates and a noisy one's |
| `07-compare` | a channel filter's input and its decimated output |
| `08-filter-response` | taps as text, `.npy`, NumPy, C, `.coe`, MATLAB, complex, and two arrays at once |
| `09-formats` | the same capture in every format, plus files that are refused or noted |
| `10-auto-reload` | a script that grows or rewrites a recording while it is open |
| `11-generate-test-signal` | a recipe to generate from, and one that is refused |
| `12-python-debugger-notebook` | a script to debug and a notebook (both need NumPy) |

Every signal is synthetic and the files are the same at each run, so they are not committed: run the script again after
a change to the generator or the readers. Give another folder to write them elsewhere (`node tools/make-examples.js
/tmp/rftb-examples`); it replaces only its own numbered folders there.

## Known limitations

### Symbol-rate estimate

The estimate looks at one window at a time and reports the strongest periodic line it finds. Some signals put a line where a
symbol rate would be, and nothing in a single window tells them apart from digital data. When this happens the rate is still
shown. Treat it as a hint, not as an identification.

- **Voice gives a rate now and then.** FM voice can make a line in its envelope or frequency transitions, and so can AM
  voice or voice with a CTCSS tone, more often in wide boxes and at high SNR. You then get a confident-looking rate of a few
  hundred hertz to a few kilohertz with no caveat in the note. On a real broadcast FM capture, 4 of 462 test boxes still
  give a rate: 1 of them is marked as possibly the stereo pilot, and 3 are not marked (88 Hz in one box beside the station,
  and two 0.1-0.2 s windows near 19 kHz but outside the pilot's tolerance). On the 48 kHz audio extracted from it, 1 of 72
  boxes gives a rate (174 Hz). Listen to the signal (*Listen*) or look at *Frequency* in Time / IQ before trusting a rate on
  something that may be analog.
- **Some rates are ambiguous by nature.** A 1010 preamble looks the same as an FM tone at half its rate, and cut down by a
  box it looks the same as two beating tones. The rate is kept and the note adds what else it may be (*or an FM tone*, *or
  two tones*, *or broadcast FM's 19 kHz stereo pilot*). Tones with little deviation and very short windows are not always
  marked.
- **DC offsets.** A receiver's DC spike in the box can halve the rate found for GFSK. That is corrected when the offset is
  up to a few times stronger than the signal (the note then says the DC offset was taken out). A much stronger offset still
  hides the rate, and FSK at a whole modulation index (deviation = rate / 2) under DC is not corrected. Draw the box off the
  spike when you can.
- **Very wide boxes:** a box a thousand times wider than a slow signal can still give a wrong, low rate. Draw the box close.
- **FSK at a whole modulation index** (deviation a whole multiple of rate / 2), at low SNR (under about 15 dB) or in a box
  much wider than the signal, can still give 2 to 5 times its rate: its tones make lines the box filter turns into ripple at
  those multiples. Look at *Frequency* in Time / IQ: the symbols show as steps there.

These limits were investigated in [issue #17](https://github.com/MichaelG922/rftoolbench/issues/17) and
[issue #24](https://github.com/MichaelG922/rftoolbench/issues/24).

## Roadmap

See [ROADMAP.md](ROADMAP.md).

## License

[MIT](LICENSE)
