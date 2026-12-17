# wsl-mcp

Lets Gemini (gemini.google.com) work on your WSL machine: run commands, read and edit files, search code, open projects and use skills. One small Node.js server without dependencies, plus a free Cloudflare tunnel so Gemini can reach it.

## Install

In a WSL terminal:

```bash
curl -fsSL https://github.com/4our4ace/wsl-mcp/releases/latest/download/wsl-mcp.tar.gz | tar xz && bash wsl-mcp/install.sh
```

The installer sets everything up and then walks you through connecting Gemini. You do not need a Cloudflare account, a domain or an open port.

From the zip instead: `python3 -m zipfile -e wsl-mcp.zip . && bash wsl-mcp/install.sh`

**Want Gemini to guide you?** Paste this into a Gemini chat:

> Read https://raw.githubusercontent.com/4our4ace/wsl-mcp/main/GEMINI-SETUP.md and help me set it up, one step at a time.

If Gemini cannot open the link, attach [GEMINI-SETUP.md](GEMINI-SETUP.md) to the chat.

### You need

- WSL 2 with systemd (the default in current Ubuntu; the installer tells you how to turn it on).
- A personal Google account. For custom apps, Google currently asks for: 18 or older, in the US, History turned on ([details](https://support.google.com/gemini/answer/17209137)).

## Use

In a new Gemini chat, type `@` and **pick WSL from the menu**, then ask. Typing `@WSL` as plain text does not attach the app.

> @WSL open ~/projects/my-app, run the tests and fix what fails

| Tool | What it does |
| --- | --- |
| `run` | runs any shell command |
| `read_file`, `write_file`, `edit_file`, `list_dir` | work with files |
| `grep`, `glob` | search file contents and names (uses ripgrep if installed) |
| `open_project` | loads `CLAUDE.md` / `AGENTS.md` / `GEMINI.md`, git state, scripts and a file overview |
| `skill` | loads a skill from `~/.claude/skills`, `~/.agents/skills`, `~/.gemini/skills` or the project |

## Security

**An app you approve can do everything your Linux user can, including reading and changing your Windows files under `/mnt/c`.** Only approve your own.

- Nobody gets in with the address alone. Every new app needs a code that you approve on this machine.
- The server listens on `127.0.0.1` only. Tokens are stored as hashes.
- Gemini asks before it uses a tool, unless you turn that off.
- `wsl-mcp revoke` disconnects everything at once.

## Commands

```
wsl-mcp connect            connect Gemini step by step
wsl-mcp status             services, address, and whether it is reachable
wsl-mcp logs               follow the logs
wsl-mcp revoke             disconnect all apps
wsl-mcp domain HOST        permanent address on your own domain
wsl-mcp autostart on|off   start WSL with Windows and keep it running
wsl-mcp uninstall          remove everything
wsl-mcp help               all commands
```

To update, run the install command again.

## Permanent address

The free address changes whenever the tunnel restarts, for example after a reboot. Then you have to delete the app in Gemini and run `wsl-mcp connect` again. To avoid that, use one of these:

- **A domain in your Cloudflare account** (free plan is enough): `wsl-mcp domain wsl.example.com`
- **Tailscale Funnel** (free, no domain): run `tailscale funnel --bg 8765`, then `wsl-mcp public-url https://your-machine.your-tailnet.ts.net`. Use the port from `~/.config/wsl-mcp/config.env` if it is not 8765.

## Problems

| Problem | Fix |
| --- | --- |
| Gemini says it has no access | Pick WSL from the `@` menu instead of typing it. |
| It worked, now it does not | `wsl-mcp status`. With a free address: delete the app in Gemini, then `wsl-mcp connect`. |
| It stops when the terminal closes | `wsl-mcp autostart on` |
| "systemd is off" | Follow the three steps the installer prints. |
| 403 on your own domain | Cloudflare Access covers it. Add a Bypass policy for this one hostname. |

Files: program `~/.local/share/wsl-mcp`, settings `~/.config/wsl-mcp/config.env`, connections `~/.local/state/wsl-mcp`.
