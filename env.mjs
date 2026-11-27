// Shared .env.local loader for the Node side of this project.
// Reads key=value lines from .env.local next to this file. Never prints values.
// Usage: import { loadEnv } from './env.mjs'; const env = loadEnv();
// Values already present in process.env win over the file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function loadEnv(file = '.env.local') {
  const env = {};
  const p = path.resolve(path.dirname(fileURLToPath(import.meta.url)), file);
  let raw = '';
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch {
    // No file (e.g. on Render, where vars come from the environment):
    // still return process.env so hosted deploys work.
    return { ...process.env };
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const i = trimmed.indexOf('=');
    if (i <= 0) continue;
    const key = trimmed.slice(0, i).trim();
    let value = trimmed.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) env[key] = value;
  }
  return { ...env, ...process.env };
}
