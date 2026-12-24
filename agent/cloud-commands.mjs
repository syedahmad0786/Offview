import path from 'node:path';
import { cloud, cloudEnabled, cloudRenderEnabled } from './cloud.mjs';
import { agentDir } from './paths.mjs';
import { Offview } from './client.mjs';

const id = { type: 'string', description: 'Cloud ID returned by list or upload, not a local recording ID.' };
const renderId = { type: 'string', description: 'Cloud render ID returned by offview_cloud_render.' };
const tools = [
  ['list', 'List private exports. Pass next as page for older exports.', { page: { type: 'integer', minimum: 0 } }, []],
  ['upload', 'Preview a rendered MP4 and numeric timings locally. Show the preview to the person. Only after explicit approval, repeat with the returned confirmation to upload.', {
    video: { type: 'string', description: 'Absolute rendered MP4 path under Offview media, with matching .json sidecar.' },
    confirm: { type: 'string' },
  }, ['video']],
  ['link', 'Create five-minute download links. Anyone with a link can download that file; share only as requested.', { id }, ['id']],
  ['get', 'Save an MP4 (or timing JSON) to a new local file under Offview exports or the working directory.', {
    id, out: { type: 'string' }, timing: { type: 'boolean' },
  }, ['id', 'out']],
  ['delete', 'Delete only the cloud copy and timings. Requires explicit permission.', { id, confirm: { type: 'boolean' } }, ['id', 'confirm']],
  ['render', 'Render a saved local recording on the paired Offview Cloud Worker. The first call only reviews: it returns what would be uploaded, its size, the destination and a confirmation. ' +
    'The upload is the unblurred original, including all page text and typed text (window and screen video lanes are not uploaded). Show the review to the person. Repeating with the same id, mode, fps and confirm opens an approval in Offview; nothing is uploaded unless the person approves it there. Keyed tasks pass their sessionKey from the environment. Then poll offview_cloud_render_status.', {
    id: { type: 'string', description: 'Exact local recording ID, such as s1734567890123.' },
    mode: { type: 'string', enum: ['walkthrough', 'full'], description: 'Default walkthrough.' },
    fps: { type: 'integer', enum: [15, 30], description: 'Default 15.' },
    confirm: { type: 'string', description: 'The confirm of the review shown to the person.' },
  }, ['id']],
  ['render_status', 'State (uploading, queued, running, done, failed, cancelled), progress 0-100 and finished cloud video IDs of a cloud render. Use the video IDs with offview_cloud_link or offview_cloud_get.', { id: renderId }, ['id']],
  ['render_cancel', 'Cancel a cloud render. Requires explicit permission.', { id: renderId, confirm: { type: 'boolean' } }, ['id', 'confirm']],
].map(([op, description, properties, required]) => ({
  name: `offview_cloud_${op}`, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { openWorldHint: true, readOnlyHint: ['list', 'link', 'render_status'].includes(op), destructiveHint: ['delete', 'render_cancel'].includes(op) },
}));

export const cloudTools = dir => !cloudEnabled(dir) ? [] : cloudRenderEnabled(dir) ? tools : tools.filter(t => !t.name.startsWith('offview_cloud_render'));
export const cloudTool = name => tools.find(t => t.name === name);

const SETUP = { setup: 'setup', pair: 'pair', invite: 'inviteCode', teardown: 'teardown' };

// --dir DIR selects the bridge folder (and its cloud.json) for every cloud command, as for the other commands.
function bridgeDir(argv) {
  const args = [];
  let dir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--dir') { args.push(argv[i]); continue; }
    if (dir !== null || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('--dir needs one folder.');
    dir = path.resolve(argv[++i]);
  }
  return { args, dir: dir ?? agentDir() };
}

export function cloudCli([op, ...argv], client = dir => new Offview({ agent: process.env.OFFVIEW_AGENT || 'cli', sessionKey: process.env.OFFVIEW_SESSION_KEY || undefined, client: 'cli', dir })) {
  const { args, dir } = bridgeDir(argv);
  if (Object.hasOwn(SETUP, op)) return import('./cloud-setup.mjs').then(m => m[SETUP[op]](args, { dir }));
  if (op === 'list' && args.length <= 1) return cloud(op, { page: Number(args[0] || 0) }, { dir });
  const [id, flag, value, timing] = args;
  if (op === 'link' && args.length === 1) return cloud(op, { id }, { dir });
  if (op === 'delete' && flag === '--confirm' && args.length === 2) return cloud(op, { id, confirm: true }, { dir });
  if (op === 'upload' && (args.length === 1 || flag === '--confirm' && args.length === 3)) return cloud(op, { video: id, confirm: value }, { dir });
  if (op === 'render-status' && args.length === 1) return cloud('render_status', { id }, { dir });
  if (op === 'render-cancel' && flag === '--confirm' && args.length === 2) return cloud('render_cancel', { id, confirm: true }, { dir });
  if (op === 'render' && args.length % 2 === 1) {
    const options = { id };
    for (let i = 1; i < args.length; i += 2) {
      const key = { '--mode': 'mode', '--fps': 'fps', '--confirm': 'confirm' }[args[i]];
      if (!key || Object.hasOwn(options, key)) throw new Error('Run offview help for cloud commands.');
      options[key] = key === 'fps' ? Number(args[i + 1]) : args[i + 1];
    }
    const offview = client(dir);
    return cloud('render', options, { dir: offview.dir, client: offview });
  }
  if (op === 'get' && flag === '--out' && (args.length === 3 || timing === '--timing' && args.length === 4)) {
    return cloud(op, { id, out: value, timing: !!timing }, { dir });
  }
  throw new Error('Run offview help for cloud commands.');
}
