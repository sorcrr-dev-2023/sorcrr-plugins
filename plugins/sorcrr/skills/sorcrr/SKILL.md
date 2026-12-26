---
name: sorcrr
description: Use when the operator's work touches their Sorcrr account - their GTM pipeline (leads, research, outreach drafts, logged touches, replies, today's plan, results), their company's private hiring board (applicants from their email, captured and moved as cards), their Sorcrr Books (importing a bank statement, rows in Needs review, profit and loss), their own brand campaigns as a creator on Sorcrr Market (sending a post's link, logging views), the tasks of their team (who has room, giving a teammate a task or a lead), the places where they post (pages, groups, newsletters, their own accounts) or their own Sorcrr memory (what they decided, prefer or committed to at a company). Not for building, testing or deploying the Sorcrr codebase itself.
---

# Sorcrr

The Sorcrr tools (`gtm.*`, `memory.*`, `team.tasks`, `desk.records`,
`portfolio.deals`, `hiring.candidates`, `books.ledger`, `market.campaigns`
and `profile.places`) come from the Sorcrr MCP server, which acts as the
signed-in operator. The server sends its own usage guide with the connection
(its MCP instructions). That guide is the rulebook: when to recall, save and
forget, which company a call is for, what goes where, and what each refusal
means. Follow it; this skill adds no rules of its own.

- If the guide says it could not be loaded, or a tool fails with a sign-in
  error (token missing or expired, HTTP 401), tell the operator to run the
  command the error names (`node <this plugin>/sorcrr-gtm-login.mjs`). Never
  sign in, open the sign-in page or handle a token yourself.
- If no Sorcrr tools are listed, say so. Do not reach Sorcrr another way
  (HTTP calls, scripts, the browser).
