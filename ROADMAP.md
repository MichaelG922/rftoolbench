# RF Toolbench roadmap

What is built is in [README.md](README.md), release by release in [CHANGELOG.md](CHANGELOG.md):

- **v1.0.0:** waterfall / spectrum with playback, markers, bands, measurements, Time / IQ, trace math, mask and new-energy
  search, candidates overlay, extraction to SigMF.
- **v1.1.0:** signal-identification views (folded view, cyclic spectrum), persistence and occupancy, Listen, Run tool with
  `${output}` and rerun on save, reopening where you left off, auto-reload, NumPy `.npy` / `.npz`, Copy as code, Show
  Filter Response, the Python debugger view, Generate Test Signal, Compare With, detector scoring, Jupyter notebooks, and
  the `rftoolbench` command line.

1. **Batch extraction from SigMF annotations:** *Extract all…* works on a candidates file; SigMF annotations as a source are open.
2. **Deep zoom:** a DDC to the view band instead of very large FFTs for deep frequency zoom (the staged decimator Listen uses,
   `channelize.cascadeBlock`, is the starting point); a WebGL renderer.
