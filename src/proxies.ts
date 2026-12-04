import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Clip } from './discover.ts';
import { linkProxies } from './kdenlive.ts';

const run = promisify(execFile);

/**
 * Pre-renders Kdenlive's proxy clips so a freshly assembled project is editable as soon
 * as it opens. Proxies go where Kdenlive itself puts them (`<cache>/<file hash>.mkv`) in
 * the same format it makes (640px MJPEG + PCM in Matroska); Kdenlive reuses any proxy
 * already in its cache instead of generating it.
 */

// Shared with the project's docproperties so both describe the same proxies.
export const PROXY_WIDTH = 640;
/** Matches the projects' kdenlive:docproperties.proxyminsize. */
export const PROXY_MIN_WIDTH = 1000;
export const PROXY_PARAMS = '-fps_mode cfr -vf yadif,scale=%width:-2 -qscale 3 -c:v mjpeg -c:a pcm_s16le';
/** Kdenlive's camera-made proxies, as groups of six: proxy dir;prefix;ext then source dir;prefix;ext. */
export const EXTERNAL_PROXY_PARAMS = './;GL;.LRV;./;GX;.MP4;./;GP;.LRV;./;GP;.MP4;./;GOPR;.LRV;./;GOPR;.MP4;./;GL;.LRV;./;GH;.MP4';

/** A `.part` file younger than this belongs to a worker that's still running. */
const STALE_PART_MS = 10 * 60_000;

export interface ProxyConfig {
  /** Kdenlive's proxy cache. */
  dir: string;
  /** ffmpeg -hwaccel for decoding and scaling on the GPU (`cuda`); `null` for CPU only. */
  hwaccel: string | null;
  /** Proxies rendered at once. */
  parallel: number;
}

export interface ProxyJob {
  source: string;
  dest: string;
}

function cacheHome(): string {
  return process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
}

export function defaultProxyDir(): string {
  return join(cacheHome(), 'kdenlive', 'proxy');
}

/** Where the background worker logs its progress for a vlog day. */
export function proxyLogPath(date: string): string {
  return join(cacheHome(), 'vlog-assemble', `proxies-${date}.log`);
}

export function needsProxy(c: Clip): boolean {
  return c.hasVideo && (c.width ?? 0) > PROXY_MIN_WIDTH;
}

/** The camera-made proxy Kdenlive will use for this file (e.g. GoPro GX*.MP4 -> GL*.LRV), if it exists. */
export function externalProxyFor(path: string, exists: (path: string) => boolean = existsSync): string | undefined {
  const p = EXTERNAL_PROXY_PARAMS.split(';');
  const name = basename(path);
  for (let i = 0; i + 5 < p.length; i += 6) {
    const [proxyDir, proxyPrefix, proxyExt, , srcPrefix, srcExt] = p.slice(i, i + 6);
    if (!name.startsWith(srcPrefix) || !name.endsWith(srcExt)) continue;
    const candidate = join(dirname(path), proxyDir, proxyPrefix + name.slice(srcPrefix.length, -srcExt.length) + proxyExt);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/** Proxies Kdenlive would have to generate for these clips, in timeline order. */
export function planProxies(clips: Clip[], dir: string, exists: (path: string) => boolean = existsSync): ProxyJob[] {
  return clips
    .filter((c) => needsProxy(c) && !externalProxyFor(c.path, exists))
    .map((c) => ({ source: c.path, dest: join(dir, `${c.hash}.mkv`) }))
    .filter((j) => !exists(j.dest));
}

/** Source path -> proxy for clips whose proxy (camera-made or cached) already exists. */
export function existingProxies(clips: Clip[], dir: string, exists: (path: string) => boolean = existsSync): Map<string, string> {
  const found = new Map<string, string>();
  for (const c of clips.filter(needsProxy)) {
    const proxy = externalProxyFor(c.path, exists) ?? join(dir, `${c.hash}.mkv`);
    if (exists(proxy)) found.set(c.path, proxy);
  }
  return found;
}

/** The project the worker links its finished proxies into, unless it changed since assembly. */
export interface ProxyProject {
  path: string;
  mtimeMs: number;
}

/** Links the finished jobs' proxies into the project if nobody has saved over it. Returns a log line. */
export async function linkFinishedProxies(project: ProxyProject, jobs: ProxyJob[]): Promise<string> {
  const done = new Map(jobs.filter((j) => existsSync(j.dest)).map((j) => [j.source, j.dest]));
  if (!done.size) return 'no proxies to link into the project';
  if ((await stat(project.path)).mtimeMs !== project.mtimeMs) {
    return `${basename(project.path)} was saved since assembly; leaving its proxies to Kdenlive`;
  }
  await writeFile(project.path, linkProxies(await readFile(project.path, 'utf8'), done));
  return `linked ${done.size} proxies into ${basename(project.path)}`;
}

/** ffmpeg arguments for one proxy: Kdenlive's own parameters, or the same output with GPU decode and scale. */
export function proxyArgs(source: string, out: string, hwaccel: string | null): string[] {
  const kdenlive = PROXY_PARAMS.replace('%width', String(PROXY_WIDTH)).split(' ');
  const params = hwaccel
    ? kdenlive.map((a) => (a.startsWith('yadif,scale=') ? `scale_${hwaccel}=${PROXY_WIDTH}:-2:format=yuv420p,hwdownload,format=yuv420p,yadif` : a))
    : kdenlive;
  const hw = hwaccel ? ['-hwaccel', hwaccel, '-hwaccel_output_format', hwaccel] : [];
  return ['-v', 'error', '-nostdin', '-y', ...hw, '-i', source, ...params, '-f', 'matroska', out];
}

/** Renders the jobs, skipping any that exist or another worker is on. Logs one line per proxy. */
export async function renderProxies(jobs: ProxyJob[], config: ProxyConfig, ffmpeg = 'ffmpeg', log = console.log): Promise<void> {
  await mkdir(config.dir, { recursive: true });
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      if (existsSync(job.dest)) continue;
      const part = `${job.dest}.part`;
      if (!(await claim(part))) {
        log(`skip ${basename(job.source)}: another worker is rendering it`);
        continue;
      }
      const started = Date.now();
      try {
        try {
          await run(ffmpeg, proxyArgs(job.source, part, config.hwaccel));
        } catch (e) {
          if (!config.hwaccel) throw e;
          log(`GPU encode failed for ${basename(job.source)}, retrying on CPU (${(e as Error).message.split('\n')[0]})`);
          await run(ffmpeg, proxyArgs(job.source, part, null));
        }
        // Kdenlive may have made it meanwhile (project opened early); keep whichever landed first.
        if (existsSync(job.dest)) await unlink(part);
        else await rename(part, job.dest);
        log(`done ${basename(job.source)} -> ${basename(job.dest)} in ${((Date.now() - started) / 1000).toFixed(0)}s`);
      } catch (e) {
        await unlink(part).catch(() => {});
        log(`FAILED ${basename(job.source)}: ${(e as Error).message.split('\n')[0]}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(config.parallel, jobs.length)) }, worker));
}

/** Creates `part` exclusively; a leftover from a crashed worker is taken over once stale. */
async function claim(part: string): Promise<boolean> {
  try {
    await (await open(part, 'wx')).close();
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const age = Date.now() - (await stat(part)).mtimeMs;
    if (age < STALE_PART_MS) return false;
    await unlink(part);
    return claim(part);
  }
}

/** Starts a detached worker for the jobs that keeps going after vlog-assemble exits, then links them into the project. */
export async function renderInBackground(jobs: ProxyJob[], config: ProxyConfig, ffmpeg: string, logPath: string, project: ProxyProject): Promise<void> {
  await mkdir(dirname(logPath), { recursive: true });
  const jobsFile = join(tmpdir(), `vlog-assemble-proxies-${process.pid}-${Date.now()}.json`);
  await writeFile(jobsFile, JSON.stringify({ jobs, config, ffmpeg, project }));
  const logFile = await open(logPath, 'a');
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'proxy-worker.ts'), jobsFile],
    { detached: true, stdio: ['ignore', logFile.fd, logFile.fd] },
  );
  child.unref();
  await logFile.close();
}
