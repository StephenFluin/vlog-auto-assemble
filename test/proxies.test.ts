import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existingProxies, externalProxyFor, planProxies, proxyArgs } from '../src/proxies.ts';
import type { Clip } from '../src/discover.ts';

function clip(path: string, hash: string, width = 3840): Clip {
  return { path, name: path.split('/').pop()!, device: 'x', start: new Date(0), timeSource: 'metadata', durationSec: 10, hasVideo: true, hasAudio: true, width, height: 2160, size: 1, hash };
}

test('GoPro clips use their .LRV when it exists', () => {
  const exists = (p: string) => p === '/staging/d/GL012311.LRV';
  assert.equal(externalProxyFor('/staging/d/GX012311.MP4', exists), '/staging/d/GL012311.LRV');
  assert.equal(externalProxyFor('/staging/d/GX012312.MP4', exists), undefined);
  assert.equal(externalProxyFor('/staging/d/A_0001C786A261023_101250EJ_R5M2V.MP4', exists), undefined);
});

test('only clips Kdenlive would proxy, without a cached or camera proxy, are planned, in order', () => {
  const clips = [
    clip('/s/A_1.MP4', 'aaa'),
    clip('/s/GX012311.MP4', 'bbb'),
    clip('/p/PXL_1.nut', 'ccc'),
    clip('/p/small.mp4', 'ddd', 640),
    clip('/s/A_2.MP4', 'eee'),
  ];
  const exists = (p: string) => p === '/s/GL012311.LRV' || p === '/cache/eee.mkv';
  assert.deepEqual(planProxies(clips, '/cache', exists), [
    { source: '/s/A_1.MP4', dest: '/cache/aaa.mkv' },
    { source: '/p/PXL_1.nut', dest: '/cache/ccc.mkv' },
  ]);
});

test('proxy encodes use Kdenlive\'s parameters, with GPU decode and scale when enabled', () => {
  assert.deepEqual(proxyArgs('/in.MP4', '/out.part', null), [
    '-v', 'error', '-nostdin', '-y', '-i', '/in.MP4',
    '-fps_mode', 'cfr', '-vf', 'yadif,scale=640:-2', '-qscale', '3', '-c:v', 'mjpeg', '-c:a', 'pcm_s16le',
    '-f', 'matroska', '/out.part',
  ]);
  const gpu = proxyArgs('/in.MP4', '/out.part', 'cuda');
  assert.deepEqual(gpu.slice(4, 8), ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda']);
  assert.ok(gpu.includes('scale_cuda=640:-2:format=yuv420p,hwdownload,format=yuv420p,yadif'));
});

test('existing camera or cached proxies are found for linking into the project', () => {
  const clips = [clip('/s/A_1.MP4', 'aaa'), clip('/s/GX012311.MP4', 'bbb'), clip('/p/PXL_1.nut', 'ccc'), clip('/p/small.mp4', 'ddd', 640)];
  const exists = (p: string) => ['/s/GL012311.LRV', '/cache/ccc.mkv', '/cache/ddd.mkv'].includes(p);
  assert.deepEqual([...existingProxies(clips, '/cache', exists)], [
    ['/s/GX012311.MP4', '/s/GL012311.LRV'],
    ['/p/PXL_1.nut', '/cache/ccc.mkv'],
  ]);
});
