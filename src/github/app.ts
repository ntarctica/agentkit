// GitHub App authentication without dependencies: an RS256 JWT signed with the app's private key,
// exchanged for a repository installation token. Tokens are returned to the caller and never stored.
// The key comes from a 0600 file or, better, a 1Password reference read with `op` when needed.
import { execFile } from 'node:child_process';
import { createSign } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { apiBase, client } from './api.ts';

const execFileP = promisify(execFile);

export interface AppCredentials {
  appId?: number; // numeric App ID, or
  clientId?: string; // the app's Client ID (Iv...); GitHub accepts either as the JWT issuer
  privateKeyPath?: string; // a .pem file readable only by its owner, or
  privateKeyRef?: string; // a 1Password secret reference: op://vault/item/field
}

export const configDir = (): string => process.env.AGENTKIT_CONFIG_DIR ?? join(homedir(), '.config', 'agentkit');
const CREDENTIALS = 'github-app.json';
const SHAPE = '{"appId": <App ID> or "clientId": "<Client ID>", and "privateKeyRef": "op://..." or "privateKeyPath": "<.pem>"}';

export async function loadCredentials(): Promise<AppCredentials> {
  const path = join(configDir(), CREDENTIALS);
  let creds: AppCredentials;
  try {
    creds = JSON.parse(await readFile(path, 'utf8')) as AppCredentials;
  } catch {
    throw new Error(`no GitHub App credentials at ${path}; write ${SHAPE}`);
  }
  const hasId = Number.isInteger(Number(creds.appId)) && creds.appId !== undefined;
  if (!hasId && !(typeof creds.clientId === 'string' && creds.clientId))
    throw new Error(`${path}: needs appId or clientId; expected ${SHAPE}`);

  if (creds.privateKeyRef !== undefined) {
    if (typeof creds.privateKeyRef !== 'string' || !creds.privateKeyRef.startsWith('op://')) {
      throw new Error(`${path}: privateKeyRef must be a 1Password reference starting with op://`);
    }
    return creds;
  }
  if (typeof creds.privateKeyPath !== 'string') throw new Error(`${path}: needs privateKeyRef or privateKeyPath; expected ${SHAPE}`);
  // Paths are often written with ~; Node does not expand it.
  if (creds.privateKeyPath === '~' || creds.privateKeyPath.startsWith('~/'))
    creds.privateKeyPath = join(homedir(), creds.privateKeyPath.slice(1));
  const mode = (await stat(creds.privateKeyPath)).mode & 0o777;
  if (mode & 0o077) {
    throw new Error(
      `${creds.privateKeyPath} has mode ${mode.toString(8)}; the private key must be mode 0600 (chmod 600 "${creds.privateKeyPath}")`,
    );
  }
  return creds;
}

// The key, read at the moment of use. With 1Password the app may ask for Touch ID; nothing is written to disk.
export async function privateKey(creds: AppCredentials): Promise<string> {
  if (creds.privateKeyRef) {
    try {
      const { stdout } = await execFileP(process.env.AGENTKIT_OP ?? 'op', ['read', creds.privateKeyRef], { maxBuffer: 1024 * 1024 });
      return stdout;
    } catch (e) {
      const detail = ((e as { stderr?: string }).stderr ?? (e as Error).message).trim();
      throw new Error(
        `could not read the app key from 1Password (${creds.privateKeyRef}): ${detail}. Unlock 1Password, and check the CLI is signed in (op whoami).`,
      );
    }
  }
  return readFile(creds.privateKeyPath as string, 'utf8');
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');

// Valid for at most 10 minutes, the GitHub maximum; issued a minute early for clock skew.
// The issuer is the numeric App ID or the Client ID string. A numeric ID sent as a string is read as a
// client ID by GitHub ("Integration not found"), so it stays a number.
export function appJwt(issuer: number | string, privateKeyPem: string, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: issuer }));
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKeyPem);
  return `${header}.${payload}.${b64url(signature)}`;
}

export const issuer = (c: AppCredentials): number | string => c.clientId ?? Number(c.appId);

export async function installationToken(owner: string, repo: string, creds?: AppCredentials): Promise<string> {
  const c = creds ?? (await loadCredentials());
  const jwt = appJwt(issuer(c), await privateKey(c));
  const app = client(jwt, apiBase());
  const { data: inst } = await app.request<{ id: number }>('GET', `/repos/${owner}/${repo}/installation`);
  const { data } = await app.request<{ token: string }>('POST', `/app/installations/${inst.id}/access_tokens`, {});
  return data.token;
}
