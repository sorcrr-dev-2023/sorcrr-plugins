// The operator's Sorcrr sign-in as the connector and the login helper share
// it: one default token file, one reading of a JWT's expiry, and the silent
// refresh (owner 2026-12-03, "Yes, silent refresh"). Token values are never
// printed or logged here.
//
// Files, owner-only (0600 in a 0700 folder; Windows keeps them in the
// operator's own profile):
//   <token file>          the access token (12 hours), e.g. ~/.config/sorcrr/gtm.jwt
//   <token file>.refresh  {refreshToken, refreshedAt}: the rotating refresh token
//   <token file>.lock     held only while one process refreshes
//
// Near expiry the connector trades the refresh token at POST /auth/refresh
// for a new pair. Backend rotates it: the old one stops working, so two
// clients must never send the same one. The lock, and re-reading the pair
// under it, make one process refresh and the others use its result. A refresh
// token unused for 60 days is not used again: the operator signs in.

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where `sorcrr-gtm-login.mjs` writes the token and the connector reads it:
 * `~/.config/sorcrr/gtm.jwt`, also on Windows (`%USERPROFILE%`, where
 * PowerShell sets no HOME).
 */
export const DEFAULT_TOKEN_FILE = join(homedir(), ".config", "sorcrr", "gtm.jwt");

/** The login helper beside this file, as the operator runs it. */
export const LOGIN_HELPER_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "sorcrr-gtm-login.mjs",
);

/** The command the operator runs to sign in again (never an agent). */
export const LOGIN_COMMAND = `node "${LOGIN_HELPER_PATH}"`;

/** Refresh when the access token has less than this left. */
export const REFRESH_BEFORE_SECONDS = 300;
/** The owner's bound: a refresh token idle this long is not used again. */
export const REFRESH_MAX_IDLE_DAYS = 60;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 20_000;
// Long enough that a slow answer is rarely lost: a refresh Backend completed
// but this client never heard has already spent the old token.
const REFRESH_TIMEOUT_MS = 20_000;
const WRITE_RETRIES = 3;

export const refreshFileFor = (tokenFile) => `${tokenFile}.refresh`;
const lockFileFor = (tokenFile) => `${tokenFile}.lock`;

export function parseJwtPayload(token) {
  try {
    const payload = token.split(".")[1];
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

export function jwtExpiresAt(token) {
  const payload = parseJwtPayload(token);
  return typeof payload?.exp === "number"
    ? new Date(payload.exp * 1000).toISOString()
    : null;
}

export function isJwtExpiring(token, withinSeconds) {
  const payload = parseJwtPayload(token);
  if (typeof payload?.exp !== "number") return true;
  return payload.exp * 1000 <= Date.now() + withinSeconds * 1000;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Write one secret file owner-only and atomically (temp file, then rename),
 * retrying a busy or briefly locked file (Windows antivirus) a few times.
 * Only the helper's own folder is narrowed to 0700, never a folder the
 * operator named (their home, say).
 */
export async function writeSecretFile(path, content) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  if (dir === dirname(DEFAULT_TOKEN_FILE)) await chmod(dir, 0o700).catch(() => {});
  for (let attempt = 1; ; attempt++) {
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, content, { mode: 0o600 });
      await rename(tmp, path);
      await chmod(path, 0o600).catch(() => {});
      return;
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      if (attempt >= WRITE_RETRIES || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
      await sleep(150 * attempt);
    }
  }
}

/**
 * Store a signed-in pair. The refresh token is written first: if the process
 * stops between the two writes, the newest refresh token is kept and the old
 * access token still works until it expires. A pair without a refresh token
 * (a sign-in that returned none) removes any older one, so a refresh never
 * switches back to a previous account.
 */
export async function writeSession(tokenFile, { accessToken, refreshToken }) {
  if (refreshToken) {
    await writeSecretFile(
      refreshFileFor(tokenFile),
      JSON.stringify({ refreshToken, refreshedAt: new Date().toISOString() }),
    );
  } else {
    await rm(refreshFileFor(tokenFile), { force: true });
  }
  await writeSecretFile(tokenFile, accessToken);
}

/** A new sign-in, stored under the same lock refreshes take. */
export function saveSignIn(tokenFile, pair) {
  return withLock(lockFileFor(tokenFile), () => writeSession(tokenFile, pair));
}

async function readText(path) {
  return (await readFile(path, "utf8").catch(() => "")).trim();
}

async function readRefresh(tokenFile) {
  try {
    const stored = JSON.parse(await readFile(refreshFileFor(tokenFile), "utf8"));
    return typeof stored?.refreshToken === "string" && stored.refreshToken
      ? stored
      : null;
  } catch {
    return null;
  }
}

/**
 * Run `fn` holding the lock file, which names its holder. A lock left behind
 * (older than LOCK_STALE_MS) is taken over by moving it aside under a unique
 * name, so two waiters never both remove it; the holder removes the lock only
 * while it still names that holder.
 */
async function withLock(lockPath, fn) {
  const owner = `${process.pid}.${randomBytes(8).toString("hex")}`;
  const started = Date.now();
  for (;;) {
    try {
      await writeFile(lockPath, owner, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const seen = await stat(lockPath).catch(() => null);
      if (seen && Date.now() - seen.mtimeMs > LOCK_STALE_MS) {
        const aside = `${lockPath}.stale.${owner}`;
        const moved = await rename(lockPath, aside).then(() => true, () => false);
        if (moved) {
          const took = await stat(aside).catch(() => null);
          if (took && took.mtimeMs !== seen.mtimeMs) {
            // Another waiter replaced the stale lock first: put its live lock back.
            await rename(aside, lockPath).catch(() => {});
          } else {
            await rm(aside, { force: true });
          }
        }
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error("another Sorcrr client is still refreshing the sign-in");
      }
      await sleep(150);
    }
  }
  try {
    return await fn();
  } finally {
    if ((await readText(lockPath)) === owner) await rm(lockPath, { force: true });
  }
}

function pairFrom(body) {
  const data = body?.data ?? body;
  const tokens = data?.tokens ?? data;
  const accessToken = tokens?.accessToken;
  const refreshToken = tokens?.refreshToken;
  return typeof accessToken === "string" && typeof refreshToken === "string"
    ? { accessToken, refreshToken }
    : null;
}

/**
 * The access token in `tokenFile`, refreshed first when it has less than
 * REFRESH_BEFORE_SECONDS left and a refresh token is stored beside it.
 * Answers `{ token, refreshed?, refreshNote? }`; `refreshNote` says, without
 * any token, why a needed refresh did not happen.
 */
export async function freshAccessToken({ tokenFile, apiBaseUrl, fetchImpl = fetch }) {
  const current = await readText(tokenFile);
  if (current && !isJwtExpiring(current, REFRESH_BEFORE_SECONDS)) {
    return { token: current };
  }
  const stored = await readRefresh(tokenFile);
  if (!stored) return { token: current };
  const idleMs = Date.now() - Date.parse(stored.refreshedAt ?? 0);
  if (!(idleMs < REFRESH_MAX_IDLE_DAYS * 86_400_000)) {
    await rm(refreshFileFor(tokenFile), { force: true });
    return { token: current, refreshNote: `unused for over ${REFRESH_MAX_IDLE_DAYS} days` };
  }
  return withLock(lockFileFor(tokenFile), async () => {
    // Another client may have refreshed while this one waited.
    const latest = await readText(tokenFile);
    if (latest && !isJwtExpiring(latest, REFRESH_BEFORE_SECONDS)) {
      return { token: latest };
    }
    const pair = await readRefresh(tokenFile);
    if (!pair) return { token: latest };
    let res;
    try {
      res = await fetchImpl(`${apiBaseUrl.replace(/\/+$/, "")}/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: pair.refreshToken }),
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
    } catch {
      return { token: latest, refreshNote: "Sorcrr could not be reached to refresh it" };
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      // A refused refresh token is dead; never send it again. Remove the file
      // only while it still holds the token that was refused: a client that
      // refreshed meanwhile (one whose lock went stale) wrote a newer one.
      const now = await readRefresh(tokenFile);
      if (now?.refreshToken === pair.refreshToken) {
        await rm(refreshFileFor(tokenFile), { force: true });
      }
      return { token: await readText(tokenFile), refreshNote: "the refresh was refused" };
    }
    if (!res.ok) {
      return { token: latest, refreshNote: `the refresh failed (${res.status})` };
    }
    const next = pairFrom(await res.json().catch(() => null));
    if (!next) return { token: latest, refreshNote: "the refresh answer had no tokens" };
    try {
      await writeSession(tokenFile, next);
    } catch {
      // The old refresh token is already spent; this call still has a valid
      // access token, and the next one will ask the operator to sign in.
      return { token: next.accessToken, refreshed: true, refreshNote: "the new sign-in could not be saved" };
    }
    return { token: next.accessToken, refreshed: true };
  });
}
