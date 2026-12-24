// The first import of every program a person or an agent starts: an older Node.js would only show a stack trace about a
// module it does not have. Nothing here, and nothing loaded before this has run, may need a newer Node.js itself.
export const NODE_MAJOR = 24;

const found = process.versions.node;
if (Number(found.split('.')[0]) < NODE_MAJOR) {
  process.stderr.write(`offview: Offview needs Node.js ${NODE_MAJOR} or newer, and this is Node.js ${found}. Install it from https://nodejs.org, then run the command again.\n`);
  process.exit(1);
}
