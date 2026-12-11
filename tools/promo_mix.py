#!/usr/bin/env python3
"""Mix and master the promo track from dry stems of tools/promo-funk.music.js.

Walzer renders each group of tracks dry (the song's STEM constant); this script mixes them:
equalizers and compressors per stem, three buses (drums, bass, music) and the horns, a plate
reverb and a ping-pong delay on sends, the bass and the chords ducked under the kick, filter
sweeps, risers and impacts at the cuts of the video, and a master chain (equalizer, glue
compressor, soft clipper, a look-ahead limiter at -1 dBTP) set to a loudness target.

Usage:
  tools/.venv/bin/python tools/promo_mix.py WALZER_REPO OUT.wav [--reuse] [--lufs -10.5] [--length 59.8]
WALZER_REPO is a clone of https://github.com/DominikScholz/walzer with `npm ci` done. --reuse
mixes the stems rendered before instead of rendering them again.
Needs numpy, scipy, pedalboard and pyloudnorm in the Python environment.
"""
import argparse
import concurrent.futures as cf
import pathlib
import re
import subprocess
import sys

import numpy as np
import pyloudnorm
from pedalboard import (Compressor, HighpassFilter, HighShelfFilter, LowpassFilter, LowShelfFilter,
                        Pedalboard, PeakFilter, Chorus)
from scipy.io import wavfile
from scipy.signal import butter, fftconvolve, resample_poly, sosfilt, sosfilt_zi

SR = 48000
BPM = 115
BAR = 60 / BPM * 4
SONG = pathlib.Path(__file__).with_name('promo-funk.music.js')
GROUPS = ['kick', 'snare', 'claps', 'hats', 'toms', 'cymbals', 'perc', 'bass', 'sub', 'clav', 'guitar',
          'keys', 'horns', 'sax', 'synbrass']
rng = np.random.default_rng(7)


# ---------- stems ----------
def render_stem(repo: pathlib.Path, group: str) -> pathlib.Path:
    src = SONG.read_text()
    src, n = re.subn(r'^const STEM = null;', f'const STEM = "{group}";', src, flags=re.M)
    if n != 1:
        sys.exit('promo-funk.music.js: no line "const STEM = null;"')
    (repo / 'promo').mkdir(exist_ok=True)
    song = repo / 'promo' / f'stem-{group}.music.js'
    song.write_text(src)
    run = subprocess.run(['npm', 'run', 'render', '--', str(song.relative_to(repo)), '--wasm', '--fetch-samples'],
                         cwd=repo, capture_output=True, text=True)
    out = repo / 'artifacts' / f'stem-{group}-wasm.wav'
    if run.returncode or not out.exists():
        sys.exit(f'stem {group}: render failed\n{run.stdout[-2000:]}\n{run.stderr[-2000:]}')
    warnings = [l for l in (run.stdout + run.stderr).splitlines() if 'warn' in l.lower()]
    if warnings:
        print(f'stem {group}: ' + '; '.join(warnings), file=sys.stderr)
    return out


def load(path: pathlib.Path) -> np.ndarray:
    sr, a = wavfile.read(path)
    assert sr == SR, f'{path}: {sr} Hz'
    x = a.astype(np.float64).T / 32768.0
    if np.abs(a).max() >= 32767:
        print(f'{path.name}: the stem clips; lower its gain in the song', file=sys.stderr)
    return x if x.ndim == 2 else np.stack([x, x])


# ---------- processing ----------
def fx(x, *plugins):
    """x through pedalboard plugins (float32 inside)."""
    return Pedalboard(list(plugins))(x.astype(np.float32), SR).astype(np.float64)


def db(v):
    return 10 ** (v / 20)


def rms_db(x):
    return 20 * np.log10(np.sqrt(np.mean(x ** 2)) + 1e-12)


def active_rms_db(x, floor=-60):
    """RMS over the 50 ms windows that are not silent: the level of a part while it plays."""
    w = int(0.05 * SR)
    m = x[:, : x.shape[1] // w * w].reshape(2, -1, w)
    e = np.sqrt((m ** 2).mean(axis=(0, 2)))
    on = e > db(floor)
    return 20 * np.log10(np.sqrt((e[on] ** 2).mean()) + 1e-12) if on.any() else -120.0


def saturate(x, drive_db, mix=1.0):
    """tanh soft clipping, 4x oversampled; unity gain for small signals."""
    g = db(drive_db)
    up = resample_poly(x, 4, 1, axis=1)
    y = np.tanh(up * g) / g
    y = resample_poly(y, 1, 4, axis=1)[:, : x.shape[1]]
    return (1 - mix) * x + mix * y


BLOCK = 48  # envelopes run at 1 kHz: one value per 1 ms block


def smooth_env(per_block, attack_ms, release_ms, n):
    """attack and release smoothing of a per-block envelope, back to n samples (linear)."""
    a, r = np.exp(-1 / attack_ms), np.exp(-1 / release_ms)
    out = np.empty_like(per_block)
    e = 0.0
    for i, v in enumerate(per_block):  # a recursion with two time constants: 1 kHz keeps it short
        e = a * e + (1 - a) * v if v > e else r * e + (1 - r) * v
        out[i] = e
    return np.interp(np.arange(n), np.arange(len(out)) * BLOCK + BLOCK / 2, out)


def follower(key, attack_ms, release_ms):
    """peak envelope of a mono key signal."""
    k = np.abs(key)
    blocks = np.pad(k, (0, -len(k) % BLOCK)).reshape(-1, BLOCK).max(axis=1)
    return smooth_env(blocks, attack_ms, release_ms, len(k))


def duck(x, env, depth_db):
    """lower x by up to depth_db while the kick's envelope (0..1) is up."""
    return x * db(-depth_db * env)[None, :]


def widen(x, side_db):
    m, s = (x[0] + x[1]) / 2, (x[0] - x[1]) / 2
    s = s * db(side_db)
    return np.stack([m + s, m - s])


def pan(x, p):
    """p from -1 (left) to 1 (right), constant power, on a stereo signal."""
    a = (p + 1) * np.pi / 4
    return np.stack([x[0] * np.cos(a) * np.sqrt(2), x[1] * np.sin(a) * np.sqrt(2)])


def double(x, ms, gain_db):
    """a double tracked part: copies delayed by ms on the left and 1.6 ms on the right."""
    y = np.zeros_like(x)
    for c, d in ((0, int(ms * SR / 1000)), (1, int(1.6 * ms * SR / 1000))):
        y[c, d:] = x[c, :-d]
    return x + db(gain_db) * y


def plate_ir(seconds=2.2, predelay=0.012, rt=(1.9, 1.5, 0.75)):
    """a dense stereo reverb tail: decorrelated noise that decays faster in the highs."""
    n = int(seconds * SR)
    t = np.arange(n) / SR
    out = np.zeros((2, n + int(predelay * SR)))
    bands = [butter(4, 500, 'lowpass', fs=SR, output='sos'), butter(4, [500, 4000], 'bandpass', fs=SR, output='sos'),
             butter(4, 4000, 'highpass', fs=SR, output='sos')]
    for c in range(2):
        noise = rng.standard_normal(n)
        y = sum(sosfilt(sos, noise) * np.exp(-6.91 * t / r) for sos, r in zip(bands, rt))
        y[: int(0.004 * SR)] *= np.linspace(0, 1, int(0.004 * SR))  # a soft onset
        out[c, int(predelay * SR):] = y
    return out / np.sqrt((out ** 2).sum() / 2)


def reverb(x, ir):
    return np.stack([fftconvolve(x[c], ir[c])[: x.shape[1]] for c in range(2)])


def ping_pong(x, seconds, feedback, n=8, lp=5000, hp=300):
    """echoes that alternate between the sides, each one darker than the last."""
    d = int(seconds * SR)
    lo, hi = butter(1, lp, 'lowpass', fs=SR, output='sos'), butter(1, hp, 'highpass', fs=SR, output='sos')
    mono = (x[0] + x[1]) / 2
    out = np.zeros_like(x)
    echo = mono
    for k in range(1, n + 1):
        echo = sosfilt(hi, sosfilt(lo, echo)) * (feedback if k > 1 else 1.0)
        shifted = np.zeros_like(echo)
        if k * d < len(echo):
            shifted[k * d:] = echo[: len(echo) - k * d]
        out[(k + 1) % 2] += shifted
    return out


def sweep(x, t0, t1, kind, fc_of_t, block=128):
    """a filter whose cutoff follows fc_of_t(t) (t in s) between t0 and t1; dry elsewhere (crossfaded)."""
    a, b = int(t0 * SR), min(int(t1 * SR), x.shape[1])
    y = x.copy()
    seg = x[:, a:b]
    out = np.empty_like(seg)
    zi = None
    for i in range(0, seg.shape[1], block):
        t = (a + i + block / 2) / SR
        sos = butter(2, float(np.clip(fc_of_t(t), 20, 20000)), kind, fs=SR, output='sos')
        if zi is None:
            zi = np.stack([sosfilt_zi(sos) * seg[c, 0] for c in range(2)])
        for c in range(2):
            out[c, i:i + block], zi[c] = sosfilt(sos, seg[c, i:i + block], zi=zi[c])
    fade = min(int(0.02 * SR), out.shape[1] // 2)
    ramp = np.linspace(0, 1, fade)
    out[:, :fade] = seg[:, :fade] * (1 - ramp) + out[:, :fade] * ramp
    out[:, -fade:] = out[:, -fade:] * (1 - ramp) + seg[:, -fade:] * ramp
    y[:, a:b] = out
    return y


def expo(f0, f1, t0, t1):
    return lambda t: f0 * (f1 / f0) ** np.clip((t - t0) / (t1 - t0), 0, 1)


def riser(length_s, f0=300, f1=9000):
    """noise through a rising band-pass, swelling to the downbeat."""
    n = int(length_s * SR)
    noise = rng.standard_normal((2, n)) * 0.25
    y = sweep(noise, 0, length_s, 'lowpass', expo(f0, f1, 0, length_s))
    y = sweep(y, 0, length_s, 'highpass', expo(f0 / 3, f1 / 6, 0, length_s))
    env = np.linspace(0, 1, n) ** 2.4
    env[-int(0.01 * SR):] *= np.linspace(1, 0, int(0.01 * SR))
    return y * env


def impact(seconds=1.6):
    """a boom on the downbeat: a sine that falls from 90 to 38 Hz, and a short dark noise burst."""
    n = int(seconds * SR)
    t = np.arange(n) / SR
    f = 38 + 52 * np.exp(-t / 0.06)
    boom = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / 0.45)
    burst = sosfilt(butter(2, 1800, 'lowpass', fs=SR, output='sos'), rng.standard_normal(n)) * np.exp(-t / 0.08) * 0.5
    y = boom * 0.9 + burst
    y[: int(0.002 * SR)] *= np.linspace(0, 1, int(0.002 * SR))
    return np.stack([y, y])


def place(dst, clip, at_s):
    a = int(at_s * SR)
    b = min(dst.shape[1], a + clip.shape[1])
    if 0 <= a < dst.shape[1]:
        dst[:, a:b] += clip[:, : b - a]


def limiter(x, ceiling_db=-1.0, lookahead_ms=4, release_ms=60):
    """look-ahead limiter on the 4x oversampled peaks (an estimate of the true peak)."""
    from scipy.ndimage import minimum_filter1d
    ceiling, n = db(ceiling_db), x.shape[1]
    peak = np.abs(resample_poly(x, 4, 1, axis=1)).max(axis=0)
    peak = np.pad(peak, (0, -len(peak) % 4)).reshape(-1, 4).max(axis=1)[:n]
    need = np.minimum(1.0, ceiling / np.maximum(np.pad(peak, (0, n - len(peak))), 1e-9))
    # per 1 ms block: the least gain any sample of it or of the look-ahead blocks after it needs
    blocks = np.pad(need, (0, -n % BLOCK), constant_values=1).reshape(-1, BLOCK).min(axis=1)
    la = max(1, round(lookahead_ms))
    ahead = minimum_filter1d(blocks, size=2 * la + 1, origin=-la)
    # instant attack per block, exponential release
    r = np.exp(-1 / release_ms)
    g = np.empty_like(ahead)
    cur = 1.0
    for i, v in enumerate(ahead):
        cur = v if v < cur else r * cur + (1 - r) * v
        g[i] = cur
    # the block gains drawn as a line through the block starts; then the samples' own need caps it
    gain = np.minimum(np.interp(np.arange(n), np.arange(len(g)) * BLOCK, g), need)
    return np.clip(x * gain[None, :], -ceiling, ceiling)


def true_peak_db(x):
    return 20 * np.log10(np.abs(resample_poly(x, 4, 1, axis=1)).max() + 1e-12)


def bands_db(x):
    """the level of each band of the mono mix, for the report."""
    m = (x[0] + x[1]) / 2
    spec = np.abs(np.fft.rfft(m)) ** 2
    f = np.fft.rfftfreq(len(m), 1 / SR)
    edges = [20, 60, 120, 250, 500, 1000, 2000, 4000, 8000, 16000]
    return {f'{lo}-{hi}': 10 * np.log10(spec[(f >= lo) & (f < hi)].sum() / len(m) ** 2 + 1e-20) for lo, hi in zip(edges, edges[1:])}


# ---------- the mix ----------
def mix(stems, length_s, lufs_target):
    n = int(length_s * SR)
    s = {k: v[:, :n] if v.shape[1] >= n else np.pad(v, ((0, 0), (0, n - v.shape[1]))) for k, v in stems.items()}
    # every stem to -20 dBFS RMS while it plays, so the compressors' thresholds mean the same for all;
    # after its own chain each part goes to its loudness (LUFS, gated: while it plays)
    for k in s:
        s[k] = s[k] * db(-20 - active_rms_db(s[k]))
    meter = pyloudnorm.Meter(SR)
    loud = {'kick': -15, 'snare': -16.5, 'claps': -21, 'hats': -24, 'toms': -19, 'cymbals': -25, 'perc': -24,
            'bass': -16.5, 'sub': -20, 'clav': -20, 'guitar': -23, 'keys': -21, 'horns': -15.5, 'sax': -16, 'synbrass': -24}

    def stage(x, k):
        return x * db(loud[k] - meter.integrated_loudness(x.T))

    # drums
    kick = stage(fx(s['kick'], HighpassFilter(28), PeakFilter(58, 2.5, 1.0), PeakFilter(330, -2.5, 1.2), PeakFilter(3800, 3, 1.0),
              Compressor(-14, 4, 3, 90)), 'kick')
    snare = stage(fx(s['snare'], HighpassFilter(110), PeakFilter(210, 2, 1.0), PeakFilter(900, -2.5, 1.5), HighShelfFilter(6000, 3),
               Compressor(-16, 4, 5, 110)), 'snare')
    claps = stage(fx(s['claps'], HighpassFilter(250), PeakFilter(1500, 2, 0.8), HighShelfFilter(8000, 2)), 'claps')
    hats = stage(fx(s['hats'], HighpassFilter(400), HighShelfFilter(9000, 2), Compressor(-20, 2.5, 2, 60)), 'hats')
    toms = stage(fx(s['toms'], HighpassFilter(60), PeakFilter(400, -2, 1.0), Compressor(-16, 3, 5, 120)), 'toms')
    cym = stage(fx(s['cymbals'], HighpassFilter(500)), 'cymbals')
    perc = stage(fx(s['perc'], HighpassFilter(180), HighShelfFilter(8000, 1.5)), 'perc')
    drums = kick + snare + claps + hats + toms + cym + perc
    # glue, then a crushed copy underneath for weight (parallel compression), then tape-like warmth
    glued = fx(drums, Compressor(-12, 2, 10, 120))
    crushed = fx(drums, HighpassFilter(60), Compressor(-32, 8, 1, 80)) * db(-9)
    drum_bus = saturate(glued + crushed, 4, 0.5)

    # the kick's envelope, 0..1, keys the ducking
    key = sosfilt(butter(2, 150, 'lowpass', fs=SR, output='sos'), (s['kick'][0] + s['kick'][1]) / 2)
    env = follower(key, 1, 140)
    env = np.clip(env / (np.percentile(env[env > 1e-4], 99) + 1e-9), 0, 1)

    # bass: the slap on top, the sub under 110 Hz
    slap = stage(fx(s['bass'], HighpassFilter(90), PeakFilter(160, -2, 1.0), PeakFilter(300, 2.5, 1.0), PeakFilter(800, 2.5, 1.0), PeakFilter(2600, 2, 1.2),
              Compressor(-18, 4, 4, 100)), 'bass')
    slap = saturate(slap, 6, 0.4)
    sub = stage(fx(s['sub'], LowpassFilter(110), LowpassFilter(110), Compressor(-16, 3, 10, 120)), 'sub')
    bass_bus = duck(fx(slap + sub, Compressor(-12, 2.5, 8, 100)), env, 4.5)

    # chords
    clav = stage(fx(s['clav'], HighpassFilter(160), PeakFilter(1200, 2, 1.0), Compressor(-18, 3, 3, 80),
              Chorus(rate_hz=0.6, depth=0.15, centre_delay_ms=7, feedback=0, mix=0.25)), 'clav')
    guitar = stage(fx(s['guitar'], HighpassFilter(220), PeakFilter(2400, 2, 1.0)), 'guitar')
    keys = stage(fx(s['keys'], HighpassFilter(180), HighShelfFilter(7000, -2),
              Chorus(rate_hz=0.8, depth=0.25, centre_delay_ms=8, feedback=0, mix=0.4)), 'keys')
    keys = widen(keys, 4)
    music_bus = duck(clav + guitar + keys, env, 2.5)

    # horns: double tracked and wide; the sax in its own place; the synth brass under them
    horns = stage(fx(s['horns'], HighpassFilter(200), PeakFilter(500, -1.5, 1.0), PeakFilter(3000, 2.5, 1.0), HighShelfFilter(9000, 1.5),
               Compressor(-18, 3, 8, 120)), 'horns')
    horns = widen(double(saturate(horns, 4, 0.35), 17, -5), 2)
    sax = stage(fx(s['sax'], HighpassFilter(150), PeakFilter(350, -1, 1.0), PeakFilter(2500, 2, 1.0), Compressor(-20, 3, 6, 120)), 'sax')
    sax = pan(saturate(sax, 3, 0.3), -0.25)
    synbrass = stage(fx(s['synbrass'], HighpassFilter(250), LowpassFilter(7000), Chorus(rate_hz=0.5, depth=0.3, centre_delay_ms=9, feedback=0, mix=0.5)), 'synbrass')
    horn_bus = fx(horns + sax + widen(synbrass, 5), Compressor(-14, 2, 15, 150))

    # sends: one plate, one ping-pong echo (a dotted eighth)
    plate = plate_ir()
    send = snare * db(-14) + claps * db(-9) + horns * db(-12) + sax * db(-10) + keys * db(-14) + perc * db(-14) + cym * db(-14) + toms * db(-16)
    plate_ret = fx(reverb(send, plate), HighpassFilter(280), LowpassFilter(9000))
    plate_ret = duck(plate_ret, env, 3)
    echo_send = horns * db(-14) + sax * db(-11) + clav * db(-20)
    echo_ret = fx(ping_pong(echo_send, BAR / 16 * 3, 0.38), HighpassFilter(350), LowpassFilter(6000))

    # risers into the downbeats of the demo, of the second demo and of the outro; impacts on them
    fx_bus = np.zeros((2, n))
    for bar in (10, 17, 24):
        r = riser(BAR)
        place(fx_bus, r * db(-15), bar * BAR - BAR)
        place(fx_bus, impact() * db(-11), bar * BAR)
    place(fx_bus, impact() * db(-14), 2 * BAR)
    place(fx_bus, impact(2.4) * db(-10), 28 * BAR)
    fx_ret = fx_bus + reverb(fx_bus, plate) * db(-12)

    # the band without the drums: builds and the break
    band = bass_bus + music_bus + horn_bus
    band = sweep(band, 9 * BAR, 10 * BAR, 'highpass', expo(20, 500, 9 * BAR, 10 * BAR))
    band = sweep(band, 16 * BAR, 17 * BAR, 'lowpass', lambda t: 900 if t < 16.6 * BAR else expo(900, 20000, 16.6 * BAR, 17 * BAR)(t))
    band = sweep(band, 23 * BAR, 24 * BAR, 'highpass', expo(20, 350, 23 * BAR, 24 * BAR))

    # sections: the how-to sits lower, the outro on top
    t = np.arange(n) / SR
    level = np.interp(t, [0, 2 * BAR, 9.9 * BAR, 10 * BAR, 23.9 * BAR, 24 * BAR, length_s],
                      [db(-1.5), db(-1.5), db(-1.5), db(0), db(0), db(0.8), db(0.8)])
    pre = (drum_bus + band + plate_ret + echo_ret + fx_ret) * level[None, :]

    # master: tone, glue, the soft clipper, loudness, the limiter
    m = fx(pre, HighpassFilter(24), LowShelfFilter(80, 0.8), PeakFilter(350, 1.5, 0.7), HighShelfFilter(11000, 1.5),
           Compressor(-14, 1.8, 25, 160))
    gain = 0.0
    for _ in range(4):
        y = limiter(saturate(m * db(gain), 3, 0.6), -1.0)
        loud = meter.integrated_loudness(y.T)
        gain += lufs_target - loud
    y = limiter(saturate(m * db(gain), 3, 0.6), -1.0)
    # the ending: the last hit rings, then a fade
    fade = int(0.9 * SR)
    y[:, -fade:] *= np.linspace(1, 0, fade) ** 2
    return y, {'drums': drum_bus, 'bass': bass_bus, 'music': music_bus, 'horns': horn_bus, 'plate': plate_ret, 'echo': echo_ret, 'fx': fx_ret}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('repo', type=pathlib.Path)
    ap.add_argument('out', type=pathlib.Path)
    ap.add_argument('--reuse', action='store_true')
    ap.add_argument('--lufs', type=float, default=-10.5)
    ap.add_argument('--length', type=float, default=59.8)
    a = ap.parse_args()
    repo = a.repo.resolve()
    if a.reuse:
        paths = {g: repo / 'artifacts' / f'stem-{g}-wasm.wav' for g in GROUPS}
    else:
        with cf.ThreadPoolExecutor(4) as pool:
            paths = dict(zip(GROUPS, pool.map(lambda g: render_stem(repo, g), GROUPS)))
    stems = {g: load(p) for g, p in paths.items()}
    y, buses = mix(stems, a.length, a.lufs)
    wavfile.write(a.out, SR, (np.clip(y, -1, 1) * 32767).astype(np.int16).T)
    meter = pyloudnorm.Meter(SR)
    print(f'{a.out}: {a.length:.1f} s, {meter.integrated_loudness(y.T):.1f} LUFS, true peak {true_peak_db(y):.1f} dBTP, '
          f'crest {true_peak_db(y) - rms_db(y):.1f} dB')
    print('buses (dB RMS before the master):', {k: round(rms_db(v), 1) for k, v in buses.items()})
    print('bands (dB):', {k: round(v, 1) for k, v in bands_db(y).items()})


if __name__ == '__main__':
    main()
