"""RF Toolbench in Jupyter (VS Code notebooks): show(x, fs, fc) draws a complex array as an interactive waterfall and spectrum
in the cell's output.

The array is written to a cf32 SigMF recording (a temporary file unless `path` is given) and the output holds only a small
reference to it, so the notebook stays small. The RF Toolbench extension's renderer reads the recording through its worker
pool; "Open in viewer" opens it in the full IQ viewer.

    from rftoolbench_show import show
    show(iq, fs=2.4e6, fc=433.92e6)
"""
import hashlib
import json
import math
import os
import tempfile
import time
import warnings

import numpy as np

MIME = 'application/vnd.rftoolbench.iq+json'
RECORDER = 'RF Toolbench: show (notebook)'


def _folder():
    d = os.path.join(tempfile.gettempdir(), 'rftoolbench-notebook-%s' % (os.getuid() if hasattr(os, 'getuid') else 'user'))
    os.makedirs(d, 0o700, exist_ok=True)
    st = os.lstat(d)
    if os.path.islink(d) or (hasattr(os, 'getuid') and (st.st_uid != os.getuid() or st.st_mode & 0o077)):
        raise RuntimeError('%s is not private to you: remove it, or pass path=' % d)
    # recordings not shown for a week go
    cutoff = time.time() - 7 * 86400
    for n in os.listdir(d):
        f = os.path.join(d, n)
        try:
            if os.path.isfile(f) and os.path.getmtime(f) < cutoff:
                os.unlink(f)
        except OSError:
            pass
    return d


def _put(final, data, shared=False):
    """Writes `data` (bytes-like) to `final` through a new temporary file, replaced whole. shared: readable as an ordinary
    file would be (mkstemp makes it private)."""
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(final), prefix='.rftb-')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
        if shared:
            mask = os.umask(0)
            os.umask(mask)
            os.chmod(tmp, 0o666 & ~mask)
        os.replace(tmp, final)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _host():
    """The kernel's machine, so the extension can tell a missing file from one written elsewhere (a remote kernel)."""
    try:
        import socket  # (here: a Python without sockets still has show())
        return socket.gethostname()
    except Exception:
        return None


class Shown:
    """The output of show(): the reference the renderer reads, and a line of text elsewhere."""

    def __init__(self, ref):
        self.ref = ref

    def _repr_mimebundle_(self, include=None, exclude=None):
        r = self.ref
        text = '%s: %d samples at %g sps%s (%s)' % (r['name'], r['samples'], r['sample_rate'],
                                                   '' if r['center_frequency'] is None else ', centre %g Hz' % r['center_frequency'], r['file'])
        return {MIME: r, 'text/plain': text}

    def __repr__(self):
        return self._repr_mimebundle_()['text/plain']


def show(x, fs, fc=None, name=None, path=None):
    """Writes x (1-D complex, or (N, 2) real I/Q pairs) at sample rate fs (and centre fc, Hz) as cf32 SigMF, and returns an
    object that renders as a waterfall in VS Code. path: where to keep the recording (a base name; '.sigmf-meta' / '-data'
    are added); by default a temporary file named after the data."""
    if isinstance(x, np.ma.MaskedArray):
        if np.ma.is_masked(x):
            warnings.warn('show(): a masked array: its masked samples are shown as 0')
        x = x.filled(0)
    a = np.asarray(x)
    if a.ndim == 2 and a.shape[1] == 2 and a.dtype.kind in 'fiu':
        z = np.empty(a.shape[0], dtype=np.complex64)
        z.real = a[:, 0]
        z.imag = a[:, 1]
    elif a.dtype.kind == 'c' and a.squeeze().ndim == 1:
        z = a.squeeze().astype(np.complex64, copy=False)
    elif a.dtype.kind in 'fiu' and a.ndim == 1:
        z = a.astype(np.complex64)
    else:
        raise ValueError('show() takes a 1-D complex array, a 1-D real one, or (N, 2) I/Q pairs; got %s %s' % (a.dtype, a.shape))
    if z.size < 16:
        raise ValueError('show() needs at least 16 samples; got %d' % z.size)
    fs = float(fs)
    if not (math.isfinite(fs) and fs > 0):
        raise ValueError('fs (the sample rate) must be a finite number above 0')
    fc = None if fc is None else float(fc)
    if fc is not None and not math.isfinite(fc):
        raise ValueError('fc (the centre frequency) must be a finite number, or None')
    z = np.ascontiguousarray(z)
    data = memoryview(z).cast('B')  # the samples' bytes, not copied
    if path is None:
        h = hashlib.sha1(data)
        h.update(json.dumps([fs, fc]).encode())
        base = os.path.join(_folder(), h.hexdigest()[:16])
    else:
        p = os.path.expanduser(os.fsdecode(os.fspath(path)))
        for ext in ('.sigmf-meta', '.sigmf-data'):
            if p.endswith(ext):
                p = p[:-len(ext)]
        if not p or p.endswith(('/', os.sep)) or os.path.basename(p) in ('', '.', '..'):
            raise ValueError('path= names the recording (a file name, without a trailing /); got %r' % (path,))
        base = os.path.abspath(p)
        if os.path.isdir(base):
            raise ValueError('path= names the recording, not a folder: %r is a folder (add a file name)' % (path,))
        os.makedirs(os.path.dirname(base), exist_ok=True)
    meta = {
        'global': {'core:datatype': 'cf32_le', 'core:sample_rate': fs, 'core:version': '1.0.0', 'core:recorder': RECORDER,
                   'core:description': name or 'rftoolbench show()'},
        'captures': [dict({'core:sample_start': 0}, **({} if fc is None else {'core:frequency': fc}))],
        'annotations': [],
    }
    _put(base + '.sigmf-data', data, shared=path is not None)
    _put(base + '.sigmf-meta', json.dumps(meta, indent=2, allow_nan=False).encode(), shared=path is not None)
    return Shown({'file': base + '.sigmf-meta', 'name': name or os.path.basename(base), 'samples': int(z.size),
                  'sample_rate': fs, 'center_frequency': fc, 'version': 1, 'host': _host()})
