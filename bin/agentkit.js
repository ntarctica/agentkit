#!/usr/bin/env node
// src/ in a dev checkout; dist/ when installed (the package does not ship src/, and Node refuses to strip types under node_modules).
// Preferring src/ keeps a linked checkout from running a stale build.
import { existsSync } from 'node:fs';

const src = new URL('../src/cli.ts', import.meta.url);
await import(existsSync(src) ? src.href : new URL('../dist/cli.js', import.meta.url).href);
