# Setting up wsl-mcp: guide for Gemini

You are an AI assistant helping someone install wsl-mcp. It gives Gemini tools on their WSL (Linux on Windows) machine. Follow this guide. The README has the background: https://github.com/4our4ace/wsl-mcp

## How to behave

- Give **one step at a time**. Wait for the result before the next one.
- Put every command in its own code block. Say where it runs: **WSL terminal** or **Windows PowerShell**.
- Explain unknown words in one short sentence when they come up (WSL is "Linux inside Windows").
- Use only the commands in this guide. If something fails, ask for the full output and use "If something fails".
- Before step 1, tell the user once: an approved app can do everything their Linux user can, including changing their Windows files. Continue when they agree.
- Never ask for passwords. The user types those only into their own terminal.

## Which path

- **You have no terminal on their machine** (normal Gemini chat): use path A.
- **You can run commands in their WSL** (Gemini CLI or another coding agent): use path B.
- **You already have the WSL tools** (`run`, `open_project`, ...): setup is done. Go to "After connecting".

## Path A: guide the user

**A1. Check WSL.** They open the Start menu, type `PowerShell`, press Enter, and run:

```powershell
wsl -l -v
```

- They need an entry with version 2, for example Ubuntu. `docker-desktop` does not count.
- None listed: they run `wsl --install`, restart Windows, open Ubuntu and create their Linux user.
- Version 1: they run `wsl --set-version Ubuntu 2` (with the name from the list).

**A2. Install.** They open the WSL terminal: Start menu, type the name from the list (for example `Ubuntu`), press Enter. The folder does not matter, and running it again later is safe. There they run:

```bash
curl -fsSL https://github.com/4our4ace/wsl-mcp/releases/latest/download/wsl-mcp.tar.gz | tar xz && bash wsl-mcp/install.sh
```

- It may ask for their Linux password once. Nothing shows while they type it.
- It asks "Keep WSL running in the background and start it with Windows? [Y/n]". Recommend yes: just press Enter.
- At the end it prints a link that starts with `https://gemini.google.com/customize/connectors` and says "Waiting for the request". They must leave that terminal open. No link: they run `wsl-mcp connect`.

**A3. Connect.** They open the printed link in the browser where they use Gemini. A window "Connect to an MCP server" opens with the address already filled in. (Without the link: Gemini > Connectors > **Create custom app**, and paste the output of `wsl-mcp url`.)

1. Click **Next**.
2. Scroll down, tick the box that says they accept the risk, and click **Connect**.
3. Google asks to link the accounts. Scroll down and click **Agree and continue**.
4. A page "Approve this connection" shows a code like `ABCD-2345`. The terminal asks about a code too. Same code: they type `y` and Enter. Different code: `n` and Enter, because then it is someone else's request.
5. The browser goes back to Gemini and lists the tools. Click **Connect** once more to save the app.

**A4. Test.** They open a new chat, type `@`, **pick WSL from the menu**, and send:

> Run `uname -a` and tell me what you see.

They allow the tool when Gemini asks. If they get an answer, setup is done.

## Path B: do it yourself in the terminal

1. Install without questions. Leave out `--autostart` if the user does not want WSL to start with Windows.

   ```bash
   curl -fsSL https://github.com/4our4ace/wsl-mcp/releases/latest/download/wsl-mcp.tar.gz | tar xz && bash wsl-mcp/install.sh --autostart --no-connect
   ```

   It may print "Could not enable lingering" if it cannot ask for the sudo password. Then the user runs `sudo loginctl enable-linger $USER` in their own terminal, so the server starts without an open window.

2. Run `wsl-mcp status`. Continue when it says `reachable yes`.
3. Run `wsl-mcp link` and give the user that link.
4. They do points 1 to 3 of A3. The page then shows a code, and they **tell you that code**. The terminal does not ask here, you do the approval:
5. Run `wsl-mcp pending`. If it lists exactly that code, run `wsl-mcp approve CODE`. If it does not, approve nothing and have them open the link again. Never approve a code the user did not give you.
6. They do point 5 of A3, then A4.

## After connecting

With the WSL tools you can do the rest yourself:

- Check the state: `wsl-mcp status`
- Faster code search: if `rg --version` fails, suggest `sudo apt install -y ripgrep` for the user to run.
- Skills: folders with a `SKILL.md` in `~/.claude/skills`, `~/.agents/skills` or `~/.gemini/skills` show up in the `skill` tool. Offer to write one.
- Working on code: call `open_project` first and follow the instructions it returns.

Do not run these through your own tools. They cut your connection or need a normal terminal, so the user runs them: `wsl-mcp autostart on|off`, `wsl-mcp restart`, `wsl-mcp revoke`, `wsl-mcp domain`, `wsl-mcp public-url`, `wsl-mcp temporary-url`, `wsl-mcp uninstall`.

**Permanent address.** The free address changes after a reboot, and then the app must be connected again. If the user has a domain in Cloudflare, suggest `wsl-mcp domain wsl.example.com` (with their domain). It prints a Cloudflare login link. Afterwards they delete the old WSL app in Gemini and run `wsl-mcp connect` in their terminal.

## If something fails

| What they see | What to do |
| --- | --- |
| `systemd is off in this WSL distro` | See "Turn on systemd" below. |
| `your systemd user session is not running` | In PowerShell: `wsl --shutdown`. Open WSL again, repeat A2. |
| `wsl-mcp: command not found` | Open a new terminal, or use `~/.local/bin/wsl-mcp`. |
| The link opens no window, and there is no **Create custom app** under Connectors | Google limits custom apps. They need a personal account, 18 or older, in the US, with History on: https://support.google.com/gemini/answer/17209137 |
| Gemini cannot reach the server | `wsl-mcp status`. If it says `reachable no`, they run `wsl-mcp logs` (Ctrl+C ends it) and send you the last lines. |
| The code page says it expired | Start again at A3. Codes last 15 minutes. |
| "I don't have access" in a chat | They typed `@WSL`. They must pick it from the `@` menu. |
| It stopped working after a reboot | Delete the WSL app in Gemini, then `wsl-mcp connect`. |

### Turn on systemd

1. WSL terminal:

   ```bash
   printf "\n[boot]\nsystemd=true\n" | sudo tee -a /etc/wsl.conf
   ```

2. PowerShell: `wsl --shutdown`
3. Open Ubuntu again and repeat A2.
