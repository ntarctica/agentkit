// GitHub App authentication without dependencies: an RS256 JWT signed with the app's private key,
// exchanged for a repository installation token. Tokens are returned to the caller and never stored.
import { createSign } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { apiBase, client } from './api.ts';

export interface AppCredentials {
  appId: number;
  privateKeyPath: string;
}

export const configDir = (): string => process.env.AGENTKIT_CONFIG_DIR ?? join(homedir(), '.config', 'agentkit');
const CREDENTIALS = 'github-app.json';

export async function loadCredentials(): Promise<AppCredentials> {
  const path = join(configDir(), CREDENTIALS);
  let creds: AppCredentials;
  try {
    creds = JSON.parse(await readFile(path, 'utf8')) as AppCredentials;
  } catch {
    throw new Error(`no GitHub App credentials at ${path}; write {"appId": <id>, "privateKeyPath": "<path to .pem>"}`);
  }
  if (!Number.isInteger(Number(creds.appId)) || typeof creds.privateKeyPath !== 'string') {
    throw new Error(`${path}: expected {"appId": number, "privateKeyPath": string}`);
  }
  const mode = (await stat(creds.privateKeyPath)).mode & 0o777;
  if (mode & 0o077) {
    throw new Error(
      `${creds.privateKeyPath} has mode ${mode.toString(8)}; the private key must be mode 0600 (chmod 600 "${creds.privateKeyPath}")`,
    );
  }
  return creds;
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');

// Valid for at most 10 minutes, the GitHub maximum; issued a minute early for clock skew.
export function appJwt(appId: number, privateKey: string, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKey);
  return `${header}.${payload}.${b64url(signature)}`;
}

export async function installationToken(owner: string, repo: string, creds?: AppCredentials): Promise<string> {
  const c = creds ?? (await loadCredentials());
  const jwt = appJwt(Number(c.appId), await readFile(c.privateKeyPath, 'utf8'));
  const app = client(jwt, apiBase());
  const { data: inst } = await app.request<{ id: number }>('GET', `/repos/${owner}/${repo}/installation`);
  const { data } = await app.request<{ token: string }>('POST', `/app/installations/${inst.id}/access_tokens`, {});
  return data.token;
}
