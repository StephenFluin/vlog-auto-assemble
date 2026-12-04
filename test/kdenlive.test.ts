import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildProject, limiterCeiling, linkProxies, timelapseFrames, timelapseSpeed } from '../src/kdenlive.ts';
import { detectDevice, type Clip } from '../src/discover.ts';

function clip(name: string, start: string, durationSec: number, hasAudio = true): Clip {
  return {
    path: `/staging/2026-10-10/${name}`,
    name,
    device: detectDevice(name),
    start: new Date(start),
    timeSource: 'metadata',
    durationSec,
    hasVideo: true,
    hasAudio,
    width: 3840,
    height: 2160,
    size: 1234,
    hash: 'abc',
  };
}

const clips = [
  clip('PXL_20261010_124722740.nut', '2026-10-10T12:47:22Z', 2),
  clip('GX012263.MP4', '2026-10-10T17:11:18Z', 3, false),
  clip('A_0001C771A261010_110349EJ_R5M2V.MP4', '2026-10-10T16:03:49Z', 10),
];

test('devices are recognised from filenames', () => {
  assert.equal(detectDevice('PXL_20261010_124722740.nut'), 'Pixel');
  assert.equal(detectDevice('A_0001C771A261010_110349EJ_R5M2V.MP4'), 'Canon R5');
  assert.equal(detectDevice('GX012263.MP4'), 'GoPro');
  assert.equal(detectDevice('VID_20261010_110542_00_001.mp4'), 'Insta360');
  assert.equal(detectDevice('DJI_20261010120000_0001_D.MP4'), 'DJI');
});

test('project places clips back to back on A1/V1 and groups A/V', () => {
  const xml = buildProject({ date: '2026-10-10', clips, root: '/out', titles: true });
  assert.match(xml, /<profile [^>]*frame_rate_num="60" height="2160"[^>]*width="3840"/);
  // V1 has one entry per clip in the given order.
  const v1 = /<playlist id="playlist6">([\s\S]*?)<\/playlist>/.exec(xml)![1];
  assert.deepEqual([...v1.matchAll(/out="(\d+)"/g)].map((m) => m[1]), ['119', '179', '599']);
  // A1 skips the silent GoPro clip with a blank of the same length.
  const a1 = /<playlist id="playlist4">([\s\S]*?)<\/playlist>/.exec(xml)![1];
  assert.match(a1, /<blank length="180"\/>/);
  assert.equal([...a1.matchAll(/<entry /g)].length, 2);
  // Groups reference V1 (3) and A1 (2) at the clip start positions.
  assert.match(xml, /&quot;data&quot;: &quot;3:0:-1&quot;/);
  assert.match(xml, /&quot;data&quot;: &quot;2:300:-1&quot;/);
  assert.doesNotMatch(xml, /&quot;2:120:-1&quot;/);
  // Titles: date at the start, Thanks! ending at the end (total 900 frames).
  const v2 = /<playlist id="playlist8">([\s\S]*?)<\/playlist>/.exec(xml)![1];
  assert.match(v2, /<blank length="180"\/>/);
  assert.match(xml, /2026-10-10<\/property>/);
});

test('clips with a loudness measurement get the normalize effect on A1 only', () => {
  const measured = [{ ...clips[2], loudness: { integrated: -29.1, range: 7.2, peak: 0.42 } }, clips[0]];
  const xml = buildProject({ date: '2026-10-10', clips: measured, root: '/out', titles: false, loudness: { target: -16, effectId: 'Normalize 2 pass -16' } });
  const a1 = /<playlist id="playlist4">([\s\S]*?)<\/playlist>/.exec(xml)![1];
  assert.equal([...a1.matchAll(/mlt_service">loudness</g)].length, 1);
  assert.match(a1, /<property name="program">-16<\/property>/);
  assert.match(a1, /<property name="kdenlive_id">Normalize 2 pass -16<\/property>/);
  assert.match(a1, /<property name="results">L: -29.100000\tR: 7.200000\tP 0.420000<\/property>/);
  assert.equal([...xml.matchAll(/mlt_service">loudness</g)].length, 1);
});

test('a limiter follows the normalize effect only where the gain would push peaks past the ceiling', () => {
  // -29.1 LUFS -> -16 is +13.1 dB: a 0.42 (-7.5 dBFS) peak would land at +5.6 dBFS.
  const hot = { ...clips[2], loudness: { integrated: -29.1, range: 7.2, peak: 0.42 } };
  // -20 LUFS -> -16 is +4 dB: a 0.5 (-6 dBFS) peak lands at -2 dBFS.
  const fine = { ...clips[0], name: 'quiet.mp4', loudness: { integrated: -20, range: 5, peak: 0.5 } };
  const loudness = { target: -16, effectId: 'Normalize 2 pass -16' };
  assert.equal(limiterCeiling(hot, loudness), -1);
  assert.equal(limiterCeiling(fine, loudness), undefined);
  assert.equal(limiterCeiling(hot, { ...loudness, ceiling: null }), undefined);

  const xml = buildProject({ date: '2026-10-10', clips: [hot, fine], root: '/out', titles: false, loudness });
  const a1 = /<playlist id="playlist4">([\s\S]*?)<\/playlist>/.exec(xml)![1];
  assert.equal([...a1.matchAll(/mlt_service">loudness</g)].length, 2);
  assert.equal([...a1.matchAll(/mlt_service">avfilter.alimiter</g)].length, 1);
  assert.match(a1, /mlt_service">loudness<[\s\S]*?<\/filter>\s*<filter id="[^"]+">\s*<property name="mlt_service">avfilter.alimiter</);
  assert.match(a1, /<property name="av.limit">0.89<\/property>/);
});

test('bin clips above the proxy size threshold are flagged for proxy creation on open', () => {
  const small = { ...clip('small.mp4', '2026-10-10T12:00:00Z', 1), width: 640, height: 360 };
  const xml = buildProject({ date: '2026-10-10', clips: [...clips, small], root: '/out', titles: false });
  const bin = [...xml.matchAll(/<chain id="(chain\d+)"[^>]*>([\s\S]*?)<\/chain>/g)].slice(-4);
  assert.deepEqual(
    bin.map(([, , body]) => body.includes('<property name="_replaceproxy">1</property>')),
    [true, true, true, false],
  );
  // Only bin clips carry the flag, not the timeline instances.
  assert.equal([...xml.matchAll(/_replaceproxy/g)].length, 3);
});

test('titles use a concrete font family so Kdenlive does not rewrite them on open', () => {
  const xml = buildProject({ date: '2026-10-10', clips, root: '/out', titles: true });
  assert.equal([...xml.matchAll(/font=&quot;Noto Sans&quot;/g)].length, 2);
  assert.doesNotMatch(xml, /Sans Serif/);
});

test('titles can be disabled', () => {
  const xml = buildProject({ date: '2026-10-10', clips, root: '/out', titles: false });
  assert.doesNotMatch(xml, /kdenlivetitle/);
});

test('special characters in paths are escaped', () => {
  const xml = buildProject({ date: '2026-10-10', clips: [clip('a&b <c>.mp4', '2026-10-10T12:00:00Z', 1)], root: '/out', titles: false });
  assert.match(xml, /a&amp;b &lt;c&gt;\.mp4/);
});

test('rumbly clips get a high-pass before the normalize effect', () => {
  const windy = { ...clips[2], loudness: { integrated: -25.6, range: 5, peak: 0.36 }, rumble: { cutoffHz: 80, dropLu: 5.9 } };
  const calm = { ...clips[0], name: 'calm.mp4', loudness: { integrated: -20, range: 5, peak: 0.3 } };
  const xml = buildProject({ date: '2026-10-10', clips: [windy, calm], root: '/out', titles: false, loudness: { target: -16, effectId: 'Normalize 2 pass -16' } });
  const a1 = /<playlist id="playlist4">([\s\S]*?)<\/playlist>/.exec(xml)![1];
  assert.equal([...a1.matchAll(/mlt_service">avfilter.highpass</g)].length, 1);
  assert.match(a1, /activeeffect">0<\/property>\s*<filter id="[^"]+">\s*<property name="mlt_service">avfilter.highpass<[\s\S]*?av.f">80<[\s\S]*?mlt_service">loudness</);
});

test('clips with an existing proxy load it directly instead of being queued for one', () => {
  const xml = linkProxies(
    buildProject({ date: '2026-10-10', clips, root: '/out', titles: false }),
    new Map([['/staging/2026-10-10/GX012263.MP4', '/staging/2026-10-10/GL012263.LRV']]),
  );
  const chains = [...xml.matchAll(/<chain id="chain\d+"[^>]*>[\s\S]*?<\/chain>/g)].map((m) => m[0]);
  const gopro = chains.filter((c) => c.includes('GX012263'));
  // The bin clip and its V1 instance (it has no audio, so no A1 instance).
  assert.equal(gopro.length, 2);
  for (const c of gopro) {
    assert.match(c, /<property name="resource">\/staging\/2026-10-10\/GL012263.LRV<\/property>/);
    assert.match(c, /<property name="kdenlive:proxy">\/staging\/2026-10-10\/GL012263.LRV<\/property>/);
    assert.match(c, /<property name="kdenlive:originalurl">\/staging\/2026-10-10\/GX012263.MP4<\/property>/);
    assert.doesNotMatch(c, /_replaceproxy/);
  }
  // The others are still left for Kdenlive to proxy.
  assert.equal([...xml.matchAll(/_replaceproxy/g)].length, 2);
  assert.equal([...xml.matchAll(/kdenlive:proxy"/g)].length, 2);
});

test('timelapses (clips without audio) are sped up to the target length', () => {
  const lapse = clip('GX012421.MP4', '2026-10-10T17:11:18Z', 140.14, false);
  const short = clip('GX012422.MP4', '2026-10-10T17:20:00Z', 3, false);
  const timelapse = { targetSec: 4 };
  assert.equal(timelapseFrames(lapse, timelapse), 240);
  assert.equal(timelapseFrames(short, timelapse), undefined); // never slowed down
  assert.equal(timelapseFrames(clips[0], timelapse), undefined); // has audio
  assert.equal(timelapseFrames(lapse, null), undefined);
  // 8408 source frames: the sped-up length lands on 240 whether MLT truncates or rounds.
  const speed = timelapseSpeed(8408, 240);
  assert.equal(Math.floor(8408 / speed), 240);
  assert.equal(Math.round(8408 / speed), 240);

  const xml = buildProject({ date: '2026-10-10', clips: [clips[0], lapse, short, clips[2]], root: '/out', titles: false, timelapse });
  const v1 = /<playlist id="playlist6">([\s\S]*?)<\/playlist>/.exec(xml)![1];
  assert.deepEqual([...v1.matchAll(/out="(\d+)" producer="([a-z]+)\d+"/g)].map((m) => [m[1], m[2]]), [
    ['119', 'chain'], ['239', 'timewarp'], ['179', 'chain'], ['599', 'chain'],
  ]);
  const warp = /<producer id="timewarp0" in="0" out="239">[\s\S]*?<\/producer>/.exec(xml)![0];
  assert.match(warp, new RegExp(`<property name="resource">${speed}:/staging/2026-10-10/GX012421.MP4</property>`));
  assert.match(warp, new RegExp(`<property name="warp_speed">${speed}</property>`));
  assert.match(warp, /<property name="mlt_service">timewarp<\/property>/);
  // A1 keeps alignment with blanks of the timeline length, and later groups start after it.
  const a1 = /<playlist id="playlist4">([\s\S]*?)<\/playlist>/.exec(xml)![1];
  assert.match(a1, /<blank length="240"\/>\s*<blank length="180"\/>/);
  assert.match(xml, /&quot;data&quot;: &quot;3:540:-1&quot;/);
  // The bin clip keeps its full length.
  assert.match(xml, /<chain id="chain\d+" out="8407">/);

  const proxied = linkProxies(xml, new Map([[lapse.path, '/staging/2026-10-10/GL012421.LRV']]));
  const pw = /<producer id="timewarp0"[\s\S]*?<\/producer>/.exec(proxied)![0];
  assert.match(pw, new RegExp(`<property name="resource">${speed}:/staging/2026-10-10/GL012421.LRV</property>`));
  assert.match(pw, /<property name="warp_resource">\/staging\/2026-10-10\/GL012421.LRV<\/property>/);
  assert.match(pw, /<property name="kdenlive:originalurl">\/staging\/2026-10-10\/GX012421.MP4<\/property>/);
});

test('mastering: steep high-pass before normalize, expander + compressor after, master limiter on the sequence', () => {
  const windy = { ...clips[2], loudness: { integrated: -25.6, range: 5, peak: 0.36 }, rumble: { cutoffHz: 80, dropLu: 5.9 } };
  const mastering = {
    highpassHz: 90,
    highpassStages: 2,
    expander: { thresholdDb: -40, rangeDb: -8 },
    compressor: { thresholdDb: -26, ratio: 4, attackMs: 5, releaseMs: 100, makeupDb: 4 },
    limiter: { ceilingDb: -2.5, gainDb: 4 },
  };
  const xml = buildProject({ date: '2026-10-10', clips: [windy], root: '/out', titles: false,
    loudness: { target: -14, effectId: 'loudness' }, mastering });
  const a1 = /<playlist id="playlist4">([\s\S]*?)<\/playlist>/.exec(xml)![1];
  const services = [...a1.matchAll(/name="mlt_service">([^<]+)</g)].map((m) => m[1]);
  // rumble high-pass (80 Hz), the 2-stage speech high-pass, normalize, its peak limiter
  // (+11.6 dB of gain pushes this clip's peaks past the ceiling), gate (LADSPA 1410),
  // compressor (SC4, LADSPA 1882)
  assert.deepEqual(services.filter((s) => s !== 'avformat-novalidate'),
    ['avfilter.highpass', 'avfilter.highpass', 'avfilter.highpass', 'loudness', 'avfilter.alimiter', 'ladspa.1410', 'ladspa.1882']);
  const params = (service: string) => {
    const filter = new RegExp(`<filter id="[^"]+">\\s*<property name="mlt_service">${service}<[\\s\\S]*?</filter>`).exec(a1)![0];
    return Object.fromEntries([...filter.matchAll(/name="(\d)">([^<]+)</g)].map((m) => [m[1], Number(m[2])]));
  };
  // Gate: threshold and range in dB. SC4: attack, release, threshold, ratio, make-up.
  assert.deepEqual([params('ladspa.1410')[2], params('ladspa.1410')[6]], [-40, -8]);
  assert.deepEqual([1, 2, 3, 4, 6].map((i) => params('ladspa.1882')[i]), [5, 100, -26, 4, 4]);
  // Every high-pass states its width (Q 0.707, in Hz): Kdenlive would fill in 707 Hz otherwise.
  assert.deepEqual([...a1.matchAll(/av\.f">(\d+)<[\s\S]*?av\.t">(\w)<[\s\S]*?av\.w">([\d.]+)</g)].map((m) => m.slice(1, 4)),
    [['80', 'h', '113.137'], ['90', 'h', '127.279'], ['90', 'h', '127.279']]);
  // Kdenlive excludes these two ffmpeg filters: a project using them opens with "Clip Problems".
  assert.doesNotMatch(xml, /avfilter\.(agate|acompressor)/);
  const seq = /<tractor id="\{[^"]+\}"[\s\S]*?<\/tractor>/.exec(xml)![0];
  assert.match(seq, /mlt_service">avfilter.alimiter</);
  assert.match(seq, /av.limit">0.7499</);
});

test('mastering null leaves the original chain', () => {
  const calm = { ...clips[2], loudness: { integrated: -20, range: 5, peak: 0.3 } };
  const xml = buildProject({ date: '2026-10-10', clips: [calm], root: '/out', titles: false,
    loudness: { target: -14, effectId: 'loudness' }, mastering: null });
  assert.doesNotMatch(xml, /ladspa\.|avfilter\.highpass/);
  assert.doesNotMatch(/<tractor id="\{[^"]+\}"[\s\S]*?<\/tractor>/.exec(xml)![0], /alimiter/);
});
