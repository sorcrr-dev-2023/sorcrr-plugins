#!/usr/bin/env node

import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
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

// The MCP client that opened this connector (`clientInfo.name` of the
// `initialize` request), sent on every call so Sorcrr's activity feed can name
// the agent after it. A name only, never a credential.
let mcpClientName = "";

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
      ...(mcpClientName ? { "x-sorcrr-mcp-client": mcpClientName } : {}),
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
 * `desk.records` with `screenshotPath` (desk types phase 2): the connector
 * reads the file on this computer, uploads it privately through Sorcrr's own
 * upload (Backend `POST /media/chat/upload/signedUrl`, folder
 * `feedback-attachments`, the same sign-in as every call here) and sends its
 * key instead of the path: in `video.attachmentKey` for a creator's video,
 * else in `attachmentKeys`. `market.campaigns` (a creator's post or views)
 * takes the same upload as `screenshotKey`. Nothing is saved unless the upload
 * worked; the error says so and that the screenshot can be added in the app.
 */
const SCREENSHOT_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;
const SCREENSHOT_UPLOAD_HOST = "storage.googleapis.com";
/** The tools whose `screenshotPath` this connector uploads: the code each answers for a bad file, and where the image goes. */
const SCREENSHOT_TOOLS = {
  "desk.records": { invalidCode: "DESK_RECORD_INVALID", place: "card" },
  "market.campaigns": { invalidCode: "MARKET_CAMPAIGN_INPUT_INVALID", place: "campaign" },
};

class ScreenshotRefusal extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function screenshotTypeMatches(type, bytes) {
  const head = bytes.subarray(0, 12);
  if (type === "image/png") {
    return head.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  }
  if (type === "image/jpeg") {
    return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  }
  return (
    head.subarray(0, 4).toString("latin1") === "RIFF" &&
    head.subarray(8, 12).toString("latin1") === "WEBP"
  );
}

function unwrapEnvelope(body) {
  return body && typeof body === "object" && "success" in body && "data" in body
    ? body.data
    : body;
}

/** The signed upload URL goes to Google Cloud Storage, or to the API host itself (a local bench). */
function trustedUploadUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.origin === new URL(baseUrl).origin) return true;
  return url.protocol === "https:" && url.hostname === SCREENSHOT_UPLOAD_HOST;
}

async function withUploadedScreenshot(tool, args) {
  const { invalidCode, place } = SCREENSHOT_TOOLS[tool];
  const addInApp = `Nothing was saved. Save again without screenshotPath, or add the screenshot to the ${place} in the Sorcrr app.`;
  const { screenshotPath, ...rest } = args;
  const path = typeof screenshotPath === "string" ? screenshotPath.trim() : "";
  const type = SCREENSHOT_TYPES[extname(path).toLowerCase()];
  if (!type) {
    throw new ScreenshotRefusal(
      `screenshotPath must be a .png, .jpg, .jpeg or .webp file. ${addInApp}`,
      invalidCode,
    );
  }
  let bytes;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0 || info.size > SCREENSHOT_MAX_BYTES) {
      throw new ScreenshotRefusal(
        `screenshotPath must be an image file of at most 5 MB. ${addInApp}`,
        invalidCode,
      );
    }
    bytes = await readFile(path);
  } catch (error) {
    if (error instanceof ScreenshotRefusal) throw error;
    throw new ScreenshotRefusal(
      `screenshotPath could not be read on this computer. ${addInApp}`,
      invalidCode,
    );
  }
  if (!screenshotTypeMatches(type, bytes)) {
    throw new ScreenshotRefusal(
      `screenshotPath is not the image its name says. ${addInApp}`,
      invalidCode,
    );
  }
  let slot;
  try {
    slot = unwrapEnvelope(
      await sorcrrFetch("/media/chat/upload/signedUrl", {
        method: "POST",
        body: JSON.stringify({ folder: "feedback-attachments", contentType: type }),
      }),
    );
  } catch (error) {
    throw new ScreenshotRefusal(
      `The screenshot was not uploaded: ${String(error?.message || "Sorcrr refused the upload").slice(0, 300)} ${addInApp}`,
    );
  }
  if (
    typeof slot?.key !== "string" ||
    !slot.key.startsWith("feedback-attachments/") ||
    typeof slot?.signedUrl !== "string" ||
    !trustedUploadUrl(slot.signedUrl)
  ) {
    throw new ScreenshotRefusal(
      `The screenshot was not uploaded: Sorcrr's upload answer was not usable. ${addInApp}`,
    );
  }
  let put;
  try {
    put = await fetch(slot.signedUrl, {
      method: "PUT",
      headers: { "content-type": type },
      body: bytes,
    });
  } catch {
    put = undefined;
  }
  if (!put?.ok) {
    throw new ScreenshotRefusal(
      `The screenshot was not uploaded (${put ? put.status : "no answer"}). ${addInApp}`,
    );
  }
  if (tool === "market.campaigns") return { ...rest, screenshotKey: slot.key };
  if (rest.video && typeof rest.video === "object") {
    return { ...rest, video: { ...rest.video, attachmentKey: slot.key } };
  }
  const keys = Array.isArray(rest.attachmentKeys) ? rest.attachmentKeys : [];
  return { ...rest, attachmentKeys: [...keys, slot.key] };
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
      mcpClientName = String(message?.params?.clientInfo?.name ?? "")
        .replace(/[^\x20-\x7e]/g, "")
        .trim()
        .slice(0, 120);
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
      let args = message?.params?.arguments || {};
      if (!name) {
        return errorResponse(id, -32602, "tools/call requires params.name");
      }
      if (Object.hasOwn(SCREENSHOT_TOOLS, name) && args.screenshotPath !== undefined) {
        try {
          args = await withUploadedScreenshot(name, args);
        } catch (error) {
          if (!(error instanceof ScreenshotRefusal)) throw error;
          return errorResponse(
            id,
            -32000,
            error.message,
            error.code
              ? { response: { code: error.code, field: "screenshotPath" } }
              : { response: { field: "screenshotPath" } },
          );
        }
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
