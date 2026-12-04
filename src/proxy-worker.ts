// Background proxy renderer started by vlog-assemble: `proxy-worker.ts <jobs.json>`.
import { readFile, unlink } from 'node:fs/promises';
import { linkFinishedProxies, renderProxies, type ProxyConfig, type ProxyJob, type ProxyProject } from './proxies.ts';

const jobsFile = process.argv[2];
const { jobs, config, ffmpeg, project } = JSON.parse(await readFile(jobsFile, 'utf8')) as { jobs: ProxyJob[]; config: ProxyConfig; ffmpeg: string; project: ProxyProject };
await unlink(jobsFile);

const stamp = () => new Date().toLocaleTimeString('sv-SE', { hour12: false });
console.log(`${stamp()} rendering ${jobs.length} proxies into ${config.dir}`);
await renderProxies(jobs, config, ffmpeg, (line) => console.log(`${stamp()} ${line}`));
console.log(`${stamp()} ${await linkFinishedProxies(project, jobs)}`);
console.log(`${stamp()} finished`);
