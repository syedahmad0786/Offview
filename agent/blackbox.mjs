#!/usr/bin/env node
// The command before the rename to Offview. Launchers and shell aliases installed before it run this file; rerun
// node agent/install.mjs to switch them to agent/offview.mjs. Remove once no install uses it.
import { main } from './offview.mjs';

main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
