// An agent video started from extension/agent.html (the in-browser agent page, no native host installed) while Studio
// is a hidden background tab: the page gets a job id at once, polls video.status to done, and the background renderer
// produces a video whose decoded frames match the reported count with no black frames. Studio is never shown or
// focused. ABX_VIDEO_PAGE_LONG=1 renders a recording long enough for the job to outlive the idle worker timeout
// many times over, after a control showing that an idle worker is really stopped in this browser.
import { jobScenario } from './agent-video-jobs.mjs';

// The long run silences Offview pages' diagnostics so only the job can keep the worker up; with
// ABX_VIDEO_PAGE_NO_KEEPALIVE=1 it also switches the keepalive off and expects the job to be lost (negative control).
const long = process.env.ABX_VIDEO_PAGE_LONG === '1';
const noKeepalive = long && process.env.ABX_VIDEO_PAGE_NO_KEEPALIVE === '1';
await jobScenario({ transports: ['page'], label: noKeepalive ? 'page-no-keepalive' : long ? 'page-long' : 'page',
  repeats: long ? Number(process.env.ABX_VIDEO_JOBS_REPEATS || 30) : 1, minRenderMs: long && !noKeepalive ? 180000 : 0,
  idleControl: long, quietPages: long, noKeepalive });
