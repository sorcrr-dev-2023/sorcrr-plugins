#!/usr/bin/env node

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TOKEN_FILE as defaultTokenFile,
  freshAccessToken,
  isJwtExpiring,
  jwtExpiresAt,
  saveSignIn,
} from "./sorcrr-token.mjs";

const nativeClient = "sorcrr-gtm-mcp";

main().catch((error) => {
  console.error(error?.message || "Sorcrr GTM login failed");
  process.exit(1);
});

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const tokenFile = options.tokenFile || defaultTokenFile;
  const apiBaseUrl = (options.apiBaseUrl || "https://api.sorcrr.com").replace(
    /\/+$/,
    "",
  );

  if (options.printToken) {
    // Refreshed silently near expiry when a refresh token is stored.
    const { token, refreshNote } = await freshAccessToken({ tokenFile, apiBaseUrl });
    if (!token) {
      throw new Error(`No Sorcrr token file found at ${tokenFile}. Run ${scriptName()} first.`);
    }
    if (isJwtExpiring(token, 60)) {
      throw new Error(
        `Sorcrr token at ${tokenFile} is expired or near expiry${refreshNote ? ` and ${refreshNote}` : ""}. Run ${scriptName()} first.`,
      );
    }
    process.stdout.write(`${token}\n`);
    return;
  }

  const { token, refreshToken, expiresAt } = await runGoogleOAuthLogin({
    apiBaseUrl,
    noOpen: options.noOpen,
  });
  // The access token and, owner-only beside it, the refresh token that lets
  // clients refresh silently (owner 2026-12-03, "Yes, silent refresh").
  await saveSignIn(tokenFile, { accessToken: token, refreshToken });
  console.log(
    JSON.stringify(
      {
        tokenFile,
        expiresAt,
        silentRefresh: Boolean(refreshToken),
        message: "Sorcrr sign-in saved.",
      },
      null,
      2,
    ),
  );
}

async function runGoogleOAuthLogin({ apiBaseUrl, noOpen }) {
  const codeVerifier = base64url(crypto.randomBytes(48));
  const codeChallenge = base64url(
    crypto.createHash("sha256").update(codeVerifier).digest(),
  );
  const nonce = base64url(crypto.randomBytes(24));
  const server = createServer();
  const callback = await listenForCallback(server);
  const redirectUri = `http://127.0.0.1:${callback.port}/callback`;
  const state = encodeState({
    client: nativeClient,
    redirect_uri: redirectUri,
    nonce,
  });
  const authUrl = new URL(`${apiBaseUrl}/auth/google`);
  authUrl.searchParams.set("prompt", "select_account");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);

  console.error("Opening Sorcrr Google OAuth sign-in...");
  console.error(authUrl.toString());
  if (!noOpen) {
    await openUrl(authUrl.toString()).catch((error) => {
      console.error(`Could not open browser automatically: ${error.message}`);
      console.error("Paste the URL above into your browser to continue.");
    });
  } else {
    console.error("Paste the URL above into your browser to continue.");
  }

  const { code, returnedState } = await callback.wait();
  if (returnedState !== state) {
    throw new Error("OAuth state mismatch. Refusing to exchange code.");
  }

  const exchange = await fetch(`${apiBaseUrl}/auth/oauth/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      provider: "google",
      code,
      code_verifier: codeVerifier,
    }),
  });
  const body = await exchange.json().catch(() => ({}));
  if (!exchange.ok) {
    throw new Error(
      `Sorcrr OAuth exchange failed (${exchange.status}): ${JSON.stringify(body)}`,
    );
  }

  const token = extractAccessToken(body);
  if (!token) {
    throw new Error("Sorcrr OAuth exchange did not return tokens.accessToken.");
  }
  return {
    token,
    refreshToken: extractRefreshToken(body),
    expiresAt: jwtExpiresAt(token),
  };
}

async function listenForCallback(server) {
  let resolveWait;
  let rejectWait;
  const waitPromise = new Promise((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  const timeout = setTimeout(() => {
    rejectWait(new Error("Timed out waiting for Sorcrr OAuth callback."));
    server.close();
  }, 5 * 60 * 1000);

  server.on("request", (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404).end("Not found");
      return;
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state");
    if (error || !code || !returnedState) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(
        "<h1>Sorcrr sign-in failed</h1><p>You can close this tab and retry from the terminal.</p>",
      );
      rejectWait(new Error(error || "OAuth callback was missing code/state."));
      server.close();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
      "<h1>Sorcrr sign-in complete</h1><p>You can close this tab and return to your agent.</p>",
    );
    clearTimeout(timeout);
    resolveWait({ code, returnedState });
    server.close();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  return {
    port: address.port,
    wait: () => waitPromise,
  };
}

async function openUrl(url) {
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args =
    process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await new Promise((resolve, reject) => {
    const child = execFile(command, args, (error) => {
      if (error) reject(error);
      else resolve();
    });
    child.unref?.();
  });
}

function extractRefreshToken(body) {
  return (
    body?.tokens?.refreshToken ||
    body?.refreshToken ||
    body?.data?.tokens?.refreshToken ||
    body?.data?.refreshToken ||
    ""
  );
}

function extractAccessToken(body) {
  return (
    body?.tokens?.accessToken ||
    body?.accessToken ||
    body?.data?.tokens?.accessToken ||
    body?.data?.accessToken ||
    ""
  );
}

function encodeState(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function base64url(buffer) {
  return Buffer.from(buffer).toString("base64url");
}

function parseArgs(args) {
  const options = {
    apiBaseUrl: "",
    tokenFile: "",
    noOpen: false,
    printToken: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--api-base-url") options.apiBaseUrl = args[++i] || "";
    else if (arg === "--token-file") options.tokenFile = args[++i] || "";
    else if (arg === "--no-open") options.noOpen = true;
    else if (arg === "--print-token") options.printToken = true;
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`Usage:
  ${scriptName()} [--api-base-url https://api.sorcrr.com] [--token-file ~/.config/sorcrr/gtm.jwt] [--no-open]
  ${scriptName()} --print-token [--token-file ~/.config/sorcrr/gtm.jwt]

Runs the real Sorcrr Google OAuth flow and stores a short-lived operator JWT for the GTM MCP connector.`);
}

function scriptName() {
  return fileURLToPath(import.meta.url);
}
