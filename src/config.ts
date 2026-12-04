import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaultProxyDir, type ProxyConfig } from './proxies.ts';

export interface Config {
  /** Folder of per-day camera dumps; each day lives in `<stagingDir>/<YYYY-MM-DD>/`. */
  stagingDir: string;
  /** Pixel camera folder holding PXL_*.nut files (converted by process-phone-videos.sh). */
  phoneDir: string;
  /** Where projects are written. `{year}` is replaced with the vlog date's year. */
  projectsDir: string;
  /**
   * Hour (UTC) at which one vlog day ends and the next begins. Matches the filename
   * convention of Pixel clips: PXL_<date>_100000 is the first clip of <date>.
   */
  dayCutoffUtcHour: number;
  /**
   * Per-device clock corrections in seconds, added to the detected capture time.
   * Keys are device labels as printed in the report (e.g. "GoPro", "Canon R5").
   * Use this when a camera's clock was set wrong for a trip.
   */
  clockOffsets: Record<string, number>;
  /** Whether to add the daily date title and "Thanks!" outro on V2. */
  titles: boolean;
  /**
   * Two-pass EBU R128 normalisation applied to the audio of matching clips, like
   * Kdenlive's "Normalize 2 pass" effect with the analysis already done. `null` disables it.
   * -14 LUFS is where YouTube plays everything (it turns louder videos down, never quieter
   * ones up). Phone .nut files are included: process-phone-videos.sh leaves their level untouched.
   */
  loudness: {
    /** Target program loudness, LUFS. */
    target: number;
    /** File extensions (lowercase) to normalise. */
    extensions: string[];
    /** Kdenlive effect id; a custom effect from ~/.local/share/kdenlive/effects, or "loudness" for the built-in. */
    effectId: string;
    /**
     * Peak ceiling in dBFS. Clips whose peaks would exceed it once normalised (quiet clips
     * with a loud moment) also get a lookahead limiter at this level. `null` disables it.
     */
    ceiling?: number | null;
  } | null;
  /**
   * Wind / road rumble filter for clips that get loudness normalisation. Each is measured
   * with and without a `cutoffHz` high-pass; if that removes at least `minDropLu` of
   * loudness (GoPro clips outdoors or in the car), a High-pass effect goes before the
   * normalize effect, which is then based on the filtered audio. `null` disables it.
   */
  rumble: { cutoffHz: number; minDropLu: number } | null;
  /**
   * Speech clean-up and mastering for YouTube (about -14 LUFS program, peaks under -1 dBTP).
   * Every A1 audio clip gets a steep high-pass, and after the loudness normalisation a
   * soft gate (so pauses don't get noisier) and a 4:1 compressor (evens out quiet
   * and loud lines). The sequence gets a master limiter that restores the level the
   * compressor took and stops true-peak overs. `null` disables all of it.
   */
  mastering: Mastering | null;
  /**
   * Clips without an audio stream are taken to be timelapses (GoPro time lapse video) and
   * sped up on the timeline to last `targetSec`. Shorter ones are left alone. `null` disables it.
   */
  timelapse: { targetSec: number } | null;
  /**
   * Proxies Kdenlive would generate on open are rendered by a background worker right
   * after the project is written, into Kdenlive's cache. `null` disables (as does --no-proxies).
   */
  proxies: ProxyConfig | null;
  /** ffprobe executable. */
  ffprobe: string;
  /** ffmpeg executable (used for loudness analysis). */
  ffmpeg: string;
}

export interface Mastering {
  /** High-pass cutoff, Hz, on every A1 audio clip (in addition to the rumble filter). 0 disables. */
  highpassHz: number;
  /** Number of stacked 12 dB/octave high-pass stages (2 = 24 dB/octave). */
  highpassStages: number;
  /**
   * Soft gate after normalisation (Kdenlive's "Gate"): while the level is below
   * `thresholdDb`, it is turned down by `rangeDb`.
   */
  expander: { thresholdDb: number; rangeDb: number } | null;
  /**
   * Per-clip compressor after normalisation (Kdenlive's "SC4"). Values are clamped to its
   * sliders: threshold -30..0 dB, ratio 1..20, attack 1.5..400 ms, release 2..800 ms,
   * make-up 0..24 dB.
   */
  compressor: { thresholdDb: number; ratio: number; attackMs: number; releaseMs: number; makeupDb: number } | null;
  /**
   * Master limiter on the sequence: `gainDb` in, `ceilingDb` sample-peak ceiling
   * (-2.5 dBFS keeps true peaks under -1 dBTP with this much gain). `null` disables.
   */
  limiter: { ceilingDb: number; gainDb: number } | null;
}

// Tuned on a 2026-11-13 vlog against MKBHD/Fireship references; gate threshold and master
// gain calibrated with melt on the 2026-11-29 project so the program lands at -14 LUFS
// (see README "Mastering for YouTube").
export const DEFAULT_MASTERING: Mastering = {
  highpassHz: 90,
  highpassStages: 2,
  expander: { thresholdDb: -40, rangeDb: -8 },
  compressor: { thresholdDb: -26, ratio: 4, attackMs: 5, releaseMs: 100, makeupDb: 4 },
  limiter: { ceilingDb: -2.5, gainDb: 5.8 },
};

export const DEFAULT_CONFIG: Config = {
  stagingDir: '/staging',
  phoneDir: '/staging-phone/DCIM/Camera',
  projectsDir: '/super/video-projects/stephen/{year}/vlog',
  dayCutoffUtcHour: 10,
  clockOffsets: {},
  titles: true,
  loudness: { target: -14, extensions: ['.mp4', '.nut'], effectId: 'loudness', ceiling: -1 },
  rumble: { cutoffHz: 80, minDropLu: 1 },
  mastering: DEFAULT_MASTERING,
  timelapse: { targetSec: 4 },
  proxies: { dir: defaultProxyDir(), hwaccel: 'cuda', parallel: 2 },
  ffprobe: 'ffprobe',
  ffmpeg: 'ffmpeg',
};

export function configPath(): string {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'vlog-assemble', 'config.json');
}

/** Defaults overlaid with ~/.config/vlog-assemble/config.json, if present. */
export function loadConfig(path = configPath()): Config {
  if (!existsSync(path)) return { ...DEFAULT_CONFIG };
  const user = JSON.parse(readFileSync(path, 'utf8')) as Partial<Config>;
  const config = { ...DEFAULT_CONFIG, ...user };
  // Nested so a config.json that sets only e.g. {"proxies": {"hwaccel": null}} keeps the other defaults.
  if (user.proxies) config.proxies = { ...DEFAULT_CONFIG.proxies!, ...user.proxies };
  return config;
}
