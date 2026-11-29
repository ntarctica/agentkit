import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// src/ and dist/ both sit one level below the package root.
export const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const KIT_DIR = join(PKG_ROOT, 'kit');
export const UI_DIR = join(PKG_ROOT, 'ui');
export const defaultEvalsDir = () => process.env.AGENTKIT_EVALS ?? join(PKG_ROOT, 'evals');
