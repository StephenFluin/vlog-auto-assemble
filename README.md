# vlog-assemble

Builds a ready-to-edit Kdenlive project for one vlog day: every clip from
`/staging/<date>/` plus the day's Pixel clips from `/staging-phone/DCIM/Camera/`,
laid out on the timeline in true chronological order across all cameras.

```bash
vlog-assemble                  # oldest /staging day without a project yet
vlog-assemble 2026-10-12       # a specific day
vlog-assemble yesterday -n     # dry run: just print the clip order
vlog-assemble 2026-10-10 -o ./output --force
```

Output: `<projectsDir>/<date>.kdenlive` (refuses to overwrite without `--force`,
and refuses to write anywhere inside the source folders). Source footage is only
ever opened read-only.

## What goes in

- **`/staging/<date>/`**: every video file (`.MP4`, `.mov`, `.mp4`, `.nut`, ...).
  GoPro `.LRV`/`.THM`, Insta360 `.insv`/`.lrv` and photos are ignored. Insta360
  `.insv` files with no exported `.mp4` are reported.
- **Phone**: `PXL_*.nut` whose filename time falls in the day window
  `<date> 10:00 UTC` → `<date+1> 10:00 UTC` (about 4-5AM Central). Pixel `.mp4`s in the
  window that haven't been converted to `.nut` yet are reported.

## How clips are ordered

The projects place clips directly, so Kdenlive's bin sort (which uses file mtime)
doesn't matter, and the `touch` hack in `fix-pixel-date.py` is no longer needed for ordering.
Capture time comes from:

| Device | Source | Notes |
| --- | --- | --- |
| Pixel | `PXL_YYYYMMDD_HHMMSSmmm` filename | UTC start time. The `.nut` `creation_time` is the *end* time. |
| Canon R5, GoPro, Insta360 | container `creation_time` | True UTC start time on all of these. |
| OBS | `obs-YYYY-MM-DD hh-mm-ss` filename | Local start time on the recording machine; OBS MKVs carry no `creation_time`. Text after the timestamp (renames) is fine. |
| anything else | `creation_time`, else file mtime | mtime is flagged `[mtime!]`. |

If a camera clock was wrong (e.g. GoPro not synced after a DST change), add a
correction in seconds to `~/.config/vlog-assemble/config.json`:

```json
{ "clockOffsets": { "GoPro": -3600 } }
```

Other config keys (with defaults): `stagingDir` (`/staging`), `phoneDir`,
`projectsDir` (`/super/video-projects/stephen/{year}/vlog`), `dayCutoffUtcHour` (10),
`titles` (true), `loudness`, `rumble`, `mastering`, `timelapse`, `proxies`, `ffprobe`, `ffmpeg`.

## What comes out

Same layout as the hand-made daily projects: 4K UHD 60fps, A1-A3 / V1-V3,
all clips back to back on A1/V1 with audio and video grouped, a 5s date title with
fade-out at the start of V2 and a 7s "Thanks!" with fade-in ending at the end.
Every clip with audio (R5, GoPro, Insta360 `.mp4` and Pixel `.nut`) gets Kdenlive's
**Normalize (2 pass)** effect at -14 LUFS on its A1 audio, with the analysis pass already done: the tool measures each
clip with ffmpeg's EBU R128 `ebur128` filter (matches the values Kdenlive's own
analysis stored in past projects) and writes the `results`, so the gain to -14 LUFS
is applied as soon as the project opens. If you trim a clip heavily, click
"Analyse" on the effect to re-measure just the trimmed part. Normalising a quiet clip can push its loud moments past 0 dBFS (R5 audio often
already peaks at 0), which would clip on export, so those clips also get a **Limiter**
right after the normalize effect, holding peaks at `loudness.ceiling` (-1 dBFS; `null`
disables). The dry run marks them `+limiter`.

Wind and road rumble: each of those clips is also measured through an 80 Hz high-pass
in the same ffmpeg pass. If that removes at least 1 LU of loudness, the clip's sound is
mostly rumble (typically the GoPro outdoors or in the car; R5 clips lose ~0), so it
gets a **High-pass** (80 Hz, 2-pole) *before* the normalize effect, whose analysis is
then of the filtered audio. Voices are unaffected. Marked `+highpass (rumble N LU)` in the
dry run; tune or disable via `rumble` (`cutoffHz`, `minDropLu`; `null` disables). -14 LUFS matches YouTube,
which turns louder videos down but never turns quieter ones up. Pixel `.nut` files are
included: `process-phone-videos.sh` leaves their level untouched, so this is the only
normalisation they get. Configure via
`loudness` (`target`, `extensions`, `effectId`, `ceiling`; `null` disables). Use a custom effect
instead with `--effect-id "Normalize 2 pass -16"` or `loudness.effectId`.

**Mastering for YouTube.** On top of that, every A1 audio clip gets:
- a **24 dB/octave high-pass at 90 Hz** (two stacked stages), before the normalisation
- a **soft gate** after the normalisation (Kdenlive's *Gate*: 8 dB down while the level is under -40 dB), so pauses don't get noisier
- a **4:1 compressor** (Kdenlive's *SC4*: threshold -26 dB, +4 dB make-up)

Both are LADSPA effects on purpose. Kdenlive excludes ffmpeg's `agate` and `acompressor`, and a project that uses them opens with a "Clip Problems" dialog that removes them.

The sequence gets a **master limiter**: +5.8 dB in, with a -2.5 dBFS ceiling. The settings were tuned on a 2026-11-13 vlog against MKBHD and Fireship reference videos. Rendered with melt on 6 minutes of the 2026-11-29 project:

| | Without mastering | With mastering |
|---|---|---|
| Loudness (LUFS) | -14.4 | -13.7 |
| True peak (dBTP) | -0.8 | -2.1 |
| Level swing while talking | 10.6 dB | 4.1 dB |
| Rumble below 80 Hz | -13.5 dB | -25.5 dB |

Tune or disable it with `mastering` (`highpassHz`, `highpassStages`, `expander`, `compressor`, `limiter`; `null` turns it all off). Don't normalise again on export: the master limiter sets the final level.

Proxy settings match the existing projects; Kdenlive reuses cached proxies in
`~/.cache/kdenlive/proxy` (the tool computes the same file hash) and GoPro `.LRV`s.

### Proxies rendered in the background

Right after writing the project, a detached worker renders every proxy Kdenlive would
otherwise generate on open (R5 and Pixel clips; GoPros use their `.LRV`) straight into
that cache, in timeline order, so you can open the project immediately and each clip
switches to its proxy as soon as it's done. Same format as Kdenlive's own (640px MJPEG +
PCM `.mkv`, its `proxyparams`), but decoded and scaled on the GPU (`-hwaccel cuda`),
about 1.7x real time for R5 4K60 and 3.5x for Pixel clips using ~1 CPU core; falls back
to Kdenlive's CPU command if the GPU path fails. Files are written as `<hash>.mkv.part`
and renamed when complete, so Kdenlive never picks up half a proxy. The dry run says how
many are needed; progress goes to `~/.cache/vlog-assemble/proxies-<date>.log`.

Proxies that already exist (GoPro `.LRV`s, cached ones) are written into the project the
way Kdenlive saves a proxied clip, and the worker links the ones it renders in the same way
once it finishes, unless the project has been saved since. Left to Kdenlive, an existing
proxy gets swapped in right after load, which cancels the clip's thumbnail jobs and leaves
the timeline without thumbnails. If you open the project before the worker is done,
Kdenlive proxies the rest itself as before.
Skip with `--no-proxies`; configure via `proxies` (`dir`, `hwaccel` - `null` for CPU
only, `parallel` - default 2; `null` disables).

Clips without an audio stream are taken to be timelapses (GoPro time lapse video) and are
sped up on V1 to last 4 seconds, the same as setting a speed on the clip in Kdenlive; the
bin clip keeps its full length, so the speed can be changed or removed there. Shorter
silent clips are left alone. The dry run marks them `timelapse -> 4.0s`; change the length
or disable via `timelapse` (`targetSec`; `null` disables).

## Install

Needs Node ≥ 23.6 (runs the TypeScript directly, no build step) and `ffmpeg`/`ffprobe`
(on macOS: `brew install ffmpeg`).

```bash
npm install                    # dev tools only (typescript, types)
ln -s "$PWD/bin/vlog-assemble" ~/bin/vlog-assemble
npm test && npm run typecheck
```

## License

Copyright © 2026 Stephen Fluin

This program is free software: you can redistribute it and/or modify it under the
terms of the GNU General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version. It comes with no warranty. See [LICENSE](LICENSE) for the full text.
