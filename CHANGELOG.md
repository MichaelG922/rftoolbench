# Changelog

## 1.0.0

First standalone release.

- IQ viewer for SigMF, SDRangel `.sdriq`, IQ WAV and raw `.cu8/.cs8/.cs16/.cf32/...` recordings: zoomable waterfall and spectrum,
  playback, markers, band labels, box measurements (channel power, noise floor, C/N, occupied bandwidth), Time / IQ view.
- Spectrum traces (average, max/min hold), frozen reference and difference, spectrum mask with new-energy search.
- Candidates overlay from any tool, in a documented JSON format (`docs/candidates.schema.json`).
- Extraction of a box (or every candidate) to a narrowband cf32 SigMF file, in pure JavaScript on worker threads.
- Default colour map *nightfire*.
- Extension icon (`media/icon.png`, drawn by `tools/make_icon.py`).
