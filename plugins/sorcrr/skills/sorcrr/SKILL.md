---
name: sorcrr
description: Use when the operator's work touches their Sorcrr account - their GTM pipeline (leads, research, outreach drafts, logged touches, replies, today's plan, results) or their own Sorcrr memory (what they decided, prefer or committed to at a company). Not for building, testing or deploying the Sorcrr codebase itself.
---

# Sorcrr

The Sorcrr tools (`gtm.*` and `memory.*`) come from the Sorcrr MCP server,
which acts as the signed-in operator. The server sends its own usage guide
with the connection (its MCP instructions). That guide is the rulebook: when
to recall, save and forget, which company a call is for, what goes where,
and what each refusal means. Follow it; this skill adds no rules of its own.

- If the guide says it could not be loaded, or a tool fails with a sign-in
  error (token missing or expired, HTTP 401), tell the operator to run the
  command the error names (`node <this plugin>/sorcrr-gtm-login.mjs`). Never
  sign in, open the sign-in page or handle a token yourself.
- If no Sorcrr tools are listed, say so. Do not reach Sorcrr another way
  (HTTP calls, scripts, the browser).
