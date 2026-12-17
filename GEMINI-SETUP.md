# Setting up wsl-mcp: guide for Gemini

You are an AI assistant helping someone install wsl-mcp. It gives Gemini tools on their WSL (Linux on Windows) machine. Follow this guide. The README has the background: https://github.com/4our4ace/wsl-mcp

## How to behave

- Give **one step at a time**. Wait for the result before the next one.
- Put every command in its own code block. Say where it runs: **WSL terminal** or **Windows PowerShell**.
- Use only the commands in this guide. If something fails, ask for the full output and use "If something fails".
- Before step 1, tell the user once: an approved app can do everything their Linux user can, including changing their Windows files. Continue when they agree.
- Never ask for passwords. The user types those only into their own terminal.

## Which path

- **You have no terminal on their machine** (normal Gemini chat): use path A.
- **You can run commands in their WSL** (Gemini CLI or another coding agent): use path B.
- **You already have the WSL tools** (`run`, `open_project`, ...): setup is done. Go to "After connecting".

## Path A: guide the user

**A1. Check WSL.** Ask them to open Windows PowerShell and run:

```powershell
wsl -l -v
```

- They need an entry with version 2, for example Ubuntu. `docker-desktop` does not count.
- None listed: have them run `wsl --install`, restart Windows, open Ubuntu and create their Linux user.

**A2. Install.** In the WSL terminal (they open it by starting Ubuntu):

```bash
curl -fsSL https://github.com/4our4ace/wsl-mcp/releases/latest/download/wsl-mcp.tar.gz | tar xz && bash wsl-mcp/install.sh
```

- It may ask for their Linux password once. Nothing shows while they type it.
- It asks whether to keep WSL running in the background. Recommend yes (Enter).
- At the end it prints a link and waits. They must leave that terminal open.

**A3. Connect.** They open the printed link. In the window that opens:

1. Click **Next**.
2. Tick the box, click **Connect**, then **Agree and continue**.
3. A page shows a code like `ABCD-2345`. The terminal asks about the same code.
4. If both codes match, they type `y` in the terminal. If they differ, they type `n`.
5. Back in the browser, click **Connect** to save the app.

**A4. Test.** They open a new chat, type `@`, **pick WSL from the menu**, and send:

> Run `uname -a` and tell me what you see.

They allow the tool when Gemini asks. If they get an answer, setup is done.

## Path B: do it yourself in the terminal

1. Install without questions. Leave out `--autostart` if the user does not want WSL to start with Windows.

   ```bash
   curl -fsSL https://github.com/4our4ace/wsl-mcp/releases/latest/download/wsl-mcp.tar.gz | tar xz && bash wsl-mcp/install.sh --autostart --no-connect
   ```

   If it needs the sudo password and cannot ask for it, the user runs `sudo loginctl enable-linger $USER` in their own terminal.

2. Run `wsl-mcp status`. Continue when it says `reachable yes`.
3. Run `wsl-mcp url`. Give the user this link, with the URL-encoded address at the end:
   `https://gemini.google.com/customize/connectors?hl=en&mcp_url=`
4. They do A3, points 1 to 3, and **tell you the code from their browser**.
5. Run `wsl-mcp pending`. Approve only if it lists exactly that code: `wsl-mcp approve CODE`. Never approve a code the user did not give you.
6. They click **Connect** in the browser, then do A4.

## After connecting

With the WSL tools you can do the rest yourself:

- Check the state: `wsl-mcp status`
- Faster code search: if `rg --version` fails, suggest `sudo apt install -y ripgrep` for the user to run.
- Skills: folders with a `SKILL.md` in `~/.claude/skills`, `~/.agents/skills` or `~/.gemini/skills` show up in the `skill` tool. Offer to write one.
- Working on code: call `open_project` first and follow the instructions it returns.

Do not run these through your own tools. They cut your connection or need a normal terminal, so the user runs them: `wsl-mcp autostart on|off`, `wsl-mcp restart`, `wsl-mcp revoke`, `wsl-mcp domain`, `wsl-mcp public-url`, `wsl-mcp temporary-url`, `wsl-mcp uninstall`.

**Permanent address.** The free address changes after a reboot, and then the app must be connected again. If the user has a domain in Cloudflare, suggest `wsl-mcp domain wsl.example.com` (with their domain). Afterwards they delete the old WSL app in Gemini and run `wsl-mcp connect`.

## If something fails

| What they see | What to do |
| --- | --- |
| `systemd is off in this WSL distro` | They follow the three steps it prints, then repeat A2. |
| `your systemd user session is not running` | In PowerShell: `wsl --shutdown`. Open WSL again, repeat A2. |
| `wsl-mcp: command not found` | Open a new terminal, or use `~/.local/bin/wsl-mcp`. |
| No "Create custom app" or no dialog behind the link | Google limits custom apps. They need a personal account, 18 or older, in the US, with History on: https://support.google.com/gemini/answer/17209137 |
| Gemini cannot reach the server | `wsl-mcp status`. If `reachable no`, look at `wsl-mcp logs`. |
| The code page says it expired | Start again at A3. Codes last 15 minutes. |
| "I don't have access" in a chat | They typed `@WSL`. They must pick it from the `@` menu. |
| It stopped working after a reboot | Delete the WSL app in Gemini, then `wsl-mcp connect`. |
