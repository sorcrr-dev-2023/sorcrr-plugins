#!/usr/bin/env node

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import readline from "node:readline";
import { promisify } from "node:util";
import {
  DEFAULT_TOKEN_FILE,
  LOGIN_COMMAND,
  freshAccessToken,
  jwtExpiresAt,
} from "./sorcrr-token.mjs";

const execFileAsync = promisify(execFile);

const baseUrl = (
  process.env.SORCRR_API_BASE_URL || "https://api.sorcrr.com"
).replace(/\/+$/, "");
const staticToken = process.env.SORCRR_ACCESS_TOKEN || "";
const tokenFile = process.env.SORCRR_ACCESS_TOKEN_FILE || "";
const tokenCommand = process.env.SORCRR_ACCESS_TOKEN_COMMAND || "";
const tokenCommandArgs = parseCommandArgs(
  process.env.SORCRR_ACCESS_TOKEN_COMMAND_ARGS || "[]",
);
const tokenCommandTtlMs =
  Math.max(
    Number(process.env.SORCRR_ACCESS_TOKEN_COMMAND_TTL_SECONDS || 240),
    5,
  ) * 1000;

let commandTokenCache = { token: "", expiresAt: 0 };
// After a refresh that did not happen, wait before trying again, so a busy
// agent stays far under POST /auth/refresh's 10 a minute.
const REFRESH_BACKOFF_MS = 60_000;
let refreshBackoffUntil = 0;

// How long `initialize` waits for the hosted usage guide before answering
// without it, so a slow network never holds up an agent's start.
const guideTimeoutMs = Math.min(
  Math.max(Number(process.env.SORCRR_GUIDE_TIMEOUT_MS || 5000), 500),
  15_000,
);
const SIGN_IN_AGAIN = `The operator signs in again with: ${LOGIN_COMMAND} (an agent never signs in).`;

function response(id, result) {
  return JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result });
}

function errorResponse(id, code, message, data) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, data },
  });
}

async function sorcrrFetch(path, init = {}) {
  const { token, refreshNote } = await getAccessToken();
  if (!token) {
    throw new Error(
      `Sorcrr access token is required. Set SORCRR_ACCESS_TOKEN, SORCRR_ACCESS_TOKEN_FILE, or SORCRR_ACCESS_TOKEN_COMMAND, or sign in to write ${DEFAULT_TOKEN_FILE}. ${SIGN_IN_AGAIN}`,
    );
  }
  const expiresAt = jwtExpiresAt(token);
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    throw new Error(
      `Sorcrr sign-in expired at ${expiresAt}${refreshNote ? ` and ${refreshNote}` : ""}. ${SIGN_IN_AGAIN}`,
    );
  }
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { text };
  }
  if (res.status === 401) {
    throw new Error(`Sorcrr refused the sign-in (401). ${SIGN_IN_AGAIN}`);
  }
  if (!res.ok) {
    throw new Error(
      `Sorcrr MCP bridge returned ${res.status}: ${JSON.stringify(body)}`,
    );
  }
  return body;
}

/**
 * One JSON-RPC call to the hosted bridge (`POST /mcp`), whose answer this
 * connector forwards as it is: a result, or a typed error that keeps the
 * refusal's code and the field it names.
 */
function bridge(method, params, init = {}) {
  return sorcrrFetch("/mcp", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `connector-${method}`,
      method,
      params: params || {},
    }),
    ...init,
  });
}

function forward(id, reply) {
  if (reply?.error) {
    return errorResponse(
      id,
      reply.error.code ?? -32000,
      reply.error.message || "Sorcrr MCP call failed",
      reply.error.data,
    );
  }
  return response(id, reply?.result ?? {});
}

/**
 * The server's usage guide (`src/modules/mcp/mcp-usage-guide.ts`), as the
 * hosted bridge answers it in `initialize`. This connector keeps no copy:
 * without a sign-in or an answer it says why the guide is missing.
 */
async function hostedInstructions(params) {
  let reason;
  try {
    const body = await bridge("initialize", params, {
      signal: AbortSignal.timeout(guideTimeoutMs),
    });
    const text = body?.result?.instructions;
    if (typeof text === "string" && text.trim()) return text;
    reason = "this Sorcrr server sent no guide.";
  } catch (error) {
    reason = String(error?.message || "Sorcrr could not be reached.").slice(0, 800);
  }
  return `Sorcrr's usage guide could not be loaded: ${reason} Until it loads, use Sorcrr tools only when the operator asks.`;
}

/**
 * The token for this call, as `{ token, refreshNote? }`. A token file (the
 * one named, else the sign-in helper's) is refreshed silently near expiry
 * when its refresh token is stored beside it (`sorcrr-token.mjs`).
 */
async function getAccessToken() {
  if (staticToken.trim()) return { token: staticToken.trim() };
  if (tokenFile.trim()) return fileToken(tokenFile.trim());
  if (tokenCommand.trim()) {
    const now = Date.now();
    if (commandTokenCache.token && commandTokenCache.expiresAt > now) {
      return { token: commandTokenCache.token };
    }
    const { stdout } = await execFileAsync(
      tokenCommand.trim(),
      tokenCommandArgs,
      {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
      },
    );
    const token = parseTokenOutput(stdout);
    commandTokenCache = {
      token,
      expiresAt: now + tokenCommandTtlMs,
    };
    return { token };
  }
  // Nothing configured: the file the login helper writes, when it exists.
  return fileToken(DEFAULT_TOKEN_FILE);
}

async function fileToken(path) {
  if (Date.now() < refreshBackoffUntil) {
    return { token: (await readFile(path, "utf8").catch(() => "")).trim() };
  }
  try {
    const result = await freshAccessToken({ tokenFile: path, apiBaseUrl: baseUrl });
    if (result.refreshNote) refreshBackoffUntil = Date.now() + REFRESH_BACKOFF_MS;
    return result;
  } catch (error) {
    refreshBackoffUntil = Date.now() + REFRESH_BACKOFF_MS;
    return {
      token: (await readFile(path, "utf8").catch(() => "")).trim(),
      refreshNote: String(error?.message || "the refresh failed").slice(0, 200),
    };
  }
}

function parseCommandArgs(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function parseTokenOutput(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === "string") return parsed.trim();
    if (typeof parsed?.accessToken === "string")
      return parsed.accessToken.trim();
    if (typeof parsed?.token === "string") return parsed.token.trim();
    if (typeof parsed?.jwt === "string") return parsed.jwt.trim();
  } catch {
    // Plain stdout token is also supported.
  }
  return trimmed;
}

async function handle(message) {
  const id = message?.id ?? null;
  switch (message?.method) {
    case "notifications/initialized":
      return undefined;
    case "initialize":
      return response(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: {
          name: "sorcrr-gtm-mcp-local",
          version: "0.1.0",
        },
        instructions: await hostedInstructions(message?.params),
      });
    case "tools/list":
      return forward(id, await bridge("tools/list", {}));
    case "tools/call": {
      const name = message?.params?.name;
      const args = message?.params?.arguments || {};
      if (!name) {
        return errorResponse(id, -32602, "tools/call requires params.name");
      }
      return forward(id, await bridge("tools/call", { name, arguments: args }));
    }
    default:
      return errorResponse(
        id,
        -32601,
        `Unsupported MCP method: ${message?.method || "unknown"}`,
      );
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false,
});

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
    const handled = await handle(parsed);
    if (handled !== undefined) {
      process.stdout.write(`${handled}\n`);
    }
  } catch (error) {
    process.stdout.write(
      `${errorResponse(
        parsed?.id ?? null,
        -32603,
        error?.message || "MCP request failed",
      )}\n`,
    );
  }
});
