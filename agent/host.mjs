#!/usr/bin/env node
// Offview native messaging host: the entry the installed launchers start (agent/install.mjs). The bridge itself is
// agent/host-run.mjs; this entry runs it as shipped, with the person's real windows.
import { HIDDEN_ENV } from './paths.mjs';

// A browser Offview opened for an agent finds the same registration as the person's own. It gets no bridge: the bridge
// leads to the person's recordings and accounts.
if (!process.env[HIDDEN_ENV]) (await import('./host-run.mjs')).runHost();
