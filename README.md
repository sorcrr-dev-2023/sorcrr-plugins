# Sorcrr for Claude Code and Codex

This plugin connects your AI agent to your Sorcrr account: your GTM pipeline
(leads, research, outreach drafts, logged touches, replies and results), your
team's tasks, your company's private hiring board, your Books, your campaigns
as a creator, the places where you post, and your own Sorcrr memory. The agent
works as you, with what your Sorcrr account allows. It records your work and
never sends a message for you. When you give a teammate a task or a lead,
Sorcrr tells them that it came from you.

You need Node.js 20 or newer.

## Install

Claude Code:

```bash
claude plugin marketplace add sorcrr-dev-2023/sorcrr-plugins
```

```bash
claude plugin install sorcrr@sorcrr
```

Codex:

```bash
codex plugin marketplace add sorcrr-dev-2023/sorcrr-plugins
```

Then turn on Sorcrr in Codex's plugin list.

## Sign in

The first time your agent uses Sorcrr, it shows you a sign-in command
(`node ".../sorcrr-gtm-login.mjs"`). Run it in a terminal. It opens Sorcrr in
your browser: sign in the way you usually do (email, phone or Google) and
approve the connection once. Your sign-in is kept on this computer, in
`~/.config/sorcrr/`, and renews on its own. Your agent never signs in for
you. To sign out on this computer, delete `gtm.jwt` and `gtm.jwt.refresh` in
that folder.

## Update

```bash
claude plugin marketplace update sorcrr
```

```bash
codex plugin marketplace upgrade sorcrr
```

## How the agent uses Sorcrr

The Sorcrr server sends your agent its usage guide when it connects: when to
recall and save memory, which company a call is for, and what each answer
means. What you can use depends on your Sorcrr account; see
[sorcrr.com](https://sorcrr.com).

Everything in this repository is generated from Sorcrr's own source. Please
don't send changes here.
