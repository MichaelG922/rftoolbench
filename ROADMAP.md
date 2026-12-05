# RF Toolbench roadmap

What is built is in [README.md](README.md) (v1.0.0: waterfall/spectrum with playback, markers, bands, measurements, Time / IQ,
trace math, mask and new-energy search, candidates overlay, extraction to SigMF).

1. **Batch extraction from SigMF annotations:** *Extract all…* works on a candidates file; SigMF annotations as a source are open.
2. **Deep zoom:** a DDC to the view band instead of very large FFTs for deep frequency zoom; a WebGL renderer.
3. **Audio monitor:** FM / AM / USB / LSB demodulation of the selection, played in the viewer.
4. **Persistent view state** per recording (zoom, playhead, colour range).
