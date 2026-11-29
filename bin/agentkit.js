#!/usr/bin/env node
// dist/ when installed (Node refuses to strip types under node_modules); src/ in a dev checkout.
import { existsSync } from 'node:fs';

const dist = new URL('../dist/cli.js', import.meta.url);
await import(existsSync(dist) ? dist.href : new URL('../src/cli.ts', import.meta.url).href);
