import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** EBU R128 measurement, as stored by MLT's `loudness` filter in its `results` property. */
export interface Loudness {
  /** Integrated loudness, LUFS. */
  integrated: number;
  /** Loudness range, LU. */
  range: number;
  /** Sample peak, linear amplitude (1.0 = 0 dBFS). */
  peak: number;
}

/**
 * Runs the analysis pass of Kdenlive's "Normalize 2 pass" effect with ffmpeg's ebur128
 * filter instead (same EBU R128 algorithm as MLT's libebur128; verified to match the
 * results Kdenlive stored in past projects). Kdenlive analyses the timeline entry's
 * in/out range; the generated entries span the whole clip, so the whole file is measured.
 */
export async function measureLoudness(path: string, ffmpeg = 'ffmpeg'): Promise<Loudness | undefined> {
  const { stderr } = await run(
    ffmpeg,
    ['-nostats', '-hide_banner', '-i', path, '-vn', '-sn', '-dn', '-af', 'ebur128=peak=sample:framelog=quiet', '-f', 'null', '-'],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  return parseEbur128Summary(stderr);
}

/**
 * Measures the clip as is and after a `cutoffHz` high-pass in one decode. Wind and road
 * rumble live below ~100 Hz, so the loudness the high-pass removes says how much of what
 * you hear is rumble; voices lose almost nothing.
 */
export async function measureLoudnessWithHighpass(
  path: string,
  cutoffHz: number,
  ffmpeg = 'ffmpeg',
): Promise<{ raw?: Loudness; highpassed?: Loudness }> {
  const { stderr } = await run(
    ffmpeg,
    [
      '-nostats', '-hide_banner', '-i', path, '-filter_complex',
      `[0:a]asplit[a][b];[a]ebur128=peak=sample:framelog=quiet[ao];[b]${highpassFilter(cutoffHz)},ebur128=peak=sample:framelog=quiet[bo]`,
      '-map', '[ao]', '-f', 'null', '-', '-map', '[bo]', '-f', 'null', '-',
    ],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  // Filters are numbered in graph order: asplit 0, ebur128 1, highpass 2, ebur128 3.
  return { raw: parseEbur128Summary(summaryOf(stderr, 1)), highpassed: parseEbur128Summary(summaryOf(stderr, 3)) };
}

/** The same 2-pole high-pass Kdenlive's "High-pass" (avfilter.highpass) applies. */
export function highpassFilter(cutoffHz: number): string {
  return `highpass=f=${cutoffHz}:p=2`;
}

/** The part of ffmpeg's log from the summary of filter instance `Parsed_ebur128_<n>`. */
export function summaryOf(output: string, n: number): string {
  const start = output.search(new RegExp(`\\[Parsed_ebur128_${n} @ [^\\]]*\\] Summary:`));
  if (start < 0) return '';
  const next = output.indexOf('[Parsed_ebur128_', start + 1);
  return output.slice(start, next < 0 ? undefined : next);
}

export function parseEbur128Summary(output: string): Loudness | undefined {
  // The summary is printed last; earlier lines may contain per-frame logs.
  const summary = output.slice(output.lastIndexOf('Summary:'));
  const num = (re: RegExp) => {
    const m = re.exec(summary);
    if (!m) return undefined;
    return m[1] === '-inf' ? -Infinity : Number(m[1]);
  };
  const integrated = num(/I:\s+(-?[\d.]+|-inf) LUFS/);
  const range = num(/LRA:\s+(-?[\d.]+|-inf) LU\b/);
  const peakDb = num(/Peak:\s+(-?[\d.]+|-inf) dBFS/);
  if (integrated === undefined || range === undefined || peakDb === undefined) return undefined;
  return { integrated, range, peak: peakDb === -Infinity ? 0 : 10 ** (peakDb / 20) };
}

/** ebur128 reports -70 LUFS (its gate) for silence; normalising that would apply absurd gain. */
export function isSilent(l: Loudness): boolean {
  return !Number.isFinite(l.integrated) || l.integrated <= -69.9;
}

/** Sample peak in dBFS once the clip's gain has been moved from its measured loudness to `target`. */
export function normalisedPeakDb(l: Loudness, target: number): number {
  return 20 * Math.log10(l.peak) + (target - l.integrated);
}

/** MLT's `results` string: "L: <integrated>\tR: <range>\tP <peak>". */
export function mltResults(l: Loudness): string {
  return `L: ${l.integrated.toFixed(6)}\tR: ${l.range.toFixed(6)}\tP ${l.peak.toFixed(6)}`;
}
