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
const defaultAppBaseUrl = "https://app.sorcrr.com";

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

  // Owner 2026-12-04: "we should also do sign in without google now before
  // testing and launch". By default the person signs in on Sorcrr's own
  // /connect page, the way they sign in to the app, and approves once;
  // --google keeps the direct Google sign-in.
  const login = options.google ? runGoogleOAuthLogin : runAppConnectLogin;
  const { token, refreshToken, expiresAt } = await login({
    apiBaseUrl,
    appBaseUrl: (options.appBaseUrl || defaultAppBaseUrl).replace(/\/+$/, ""),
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

/**
 * Sign in on Sorcrr's /connect page: any way the app signs in, then one
 * approval. The page asks Backend for a one-time code (60 seconds, single
 * use, bound to this client, this loopback redirect and this PKCE
 * challenge) and sends the browser back here; this helper checks the state
 * and redeems the code at /auth/oauth/exchange.
 */
async function runAppConnectLogin({ apiBaseUrl, appBaseUrl, noOpen }) {
  const codeVerifier = base64url(crypto.randomBytes(48));
  const codeChallenge = base64url(
    crypto.createHash("sha256").update(codeVerifier).digest(),
  );
  const state = base64url(crypto.randomBytes(32));
  const server = createServer();
  const callback = await listenForCallback(server);
  const redirectUri = `http://127.0.0.1:${callback.port}/callback`;
  const connectUrl = new URL(`${appBaseUrl}/connect`);
  connectUrl.searchParams.set("client", nativeClient);
  connectUrl.searchParams.set("redirect_uri", redirectUri);
  connectUrl.searchParams.set("code_challenge", codeChallenge);
  connectUrl.searchParams.set("code_challenge_method", "S256");
  connectUrl.searchParams.set("state", state);
  callback.expect(state);

  console.error("Opening Sorcrr in your browser. Sign in, then approve the connection.");
  console.error(connectUrl.toString());
  if (!noOpen) {
    await openUrl(connectUrl.toString()).catch((error) => {
      console.error(`Could not open browser automatically: ${error.message}`);
      console.error("Paste the URL above into your browser to continue.");
    });
  } else {
    console.error("Paste the URL above into your browser to continue.");
  }

  const { code, returnedState } = await callback.wait();
  if (returnedState !== state) {
    throw new Error("Sign-in state mismatch. Refusing to exchange the code.");
  }
  return exchangeCode(apiBaseUrl, {
    provider: "sorcrr",
    code,
    code_verifier: codeVerifier,
    client_id: nativeClient,
    redirect_uri: redirectUri,
  });
}

async function exchangeCode(apiBaseUrl, body) {
  const exchange = await fetch(`${apiBaseUrl}/auth/oauth/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = await exchange.json().catch(() => ({}));
  if (!exchange.ok) {
    throw new Error(
      `Sorcrr sign-in exchange failed (${exchange.status}): ${JSON.stringify(answer?.error ?? answer?.code ?? exchange.status)}`,
    );
  }
  const token = extractAccessToken(answer);
  if (!token) {
    throw new Error("Sorcrr sign-in exchange did not return tokens.accessToken.");
  }
  return {
    token,
    refreshToken: extractRefreshToken(answer),
    expiresAt: jwtExpiresAt(token),
  };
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
  callback.expect(state);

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
  return exchangeCode(apiBaseUrl, {
    provider: "google",
    code,
    code_verifier: codeVerifier,
  });
}

async function listenForCallback(server) {
  let resolveWait;
  let rejectWait;
  const waitPromise = new Promise((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  // Only the answer carrying this sign-in's state ends the wait; any other
  // request to /callback (another local page or process) is refused and the
  // helper keeps listening until the timeout (independent review
  // 2026-12-04).
  let expectedState = null;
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
    if (!expectedState || returnedState !== expectedState) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(
        "<h1>Not this sign-in</h1><p>This answer does not belong to the sign-in waiting in your terminal.</p>",
      );
      return;
    }
    clearTimeout(timeout);
    if (error || !code) {
      const declined = error === "access_denied";
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(
        declined
          ? "<h1>Not connected</h1><p>You can close this tab.</p>"
          : "<h1>Sorcrr sign-in failed</h1><p>You can close this tab and retry from the terminal.</p>",
      );
      rejectWait(
        new Error(
          declined
            ? "Not connected: the connection was cancelled in the browser."
            : error || "OAuth callback was missing code/state.",
        ),
      );
      server.close();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
      "<h1>Sorcrr sign-in complete</h1><p>You can close this tab and return to your agent.</p>",
    );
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
    /** The state this sign-in sent; set before the browser opens. */
    expect: (state) => {
      expectedState = state;
    },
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
    appBaseUrl: "",
    google: false,
    tokenFile: "",
    noOpen: false,
    printToken: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--api-base-url") options.apiBaseUrl = args[++i] || "";
    else if (arg === "--app-base-url") options.appBaseUrl = args[++i] || "";
    else if (arg === "--google") options.google = true;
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
  ${scriptName()} [--google] [--api-base-url https://api.sorcrr.com] [--app-base-url https://app.sorcrr.com] [--token-file ~/.config/sorcrr/gtm.jwt] [--no-open]
  ${scriptName()} --print-token [--token-file ~/.config/sorcrr/gtm.jwt]

Opens Sorcrr in your browser: sign in the way you usually do and approve the connection once. Stores the sign-in for the Sorcrr connector on this computer.
--google signs in directly with Google instead.`);
}

function scriptName() {
  return fileURLToPath(import.meta.url);
}
