#!/usr/bin/env node
// Offview native messaging host: the entry the installed launchers start (agent/install.mjs). The bridge itself is
// agent/host-run.mjs; this entry runs it as shipped, with the person's real windows.
import { runHost } from './host-run.mjs';

runHost();
