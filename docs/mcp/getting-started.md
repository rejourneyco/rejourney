The Rejourney MCP server lets your AI assistant read your Rejourney data: Claude Code, Cursor, VS Code, the Claude app, or any other client that supports remote MCP servers. You add the server once, sign in through the Rejourney website, and choose the team and projects to share. After that you can ask about sessions, replays, crashes, ANRs and errors in plain language.

```text
https://mcp.rejourney.co/mcp
```

Three things are worth knowing before you connect:

- **Issue updates are optional.** A new connection starts with read access. When a client requests issue updates, select the separate checkbox to grant them.
- **It makes no AI calls.** The server returns data and evidence. Your AI client does the reasoning and writes the answer.
- **It is metered in credits.** Every plan includes a monthly allowance. See [Limits and billing](/docs/mcp/limits-and-billing).

## Before you start

You need:

- A Rejourney account that is a member of a team with at least one project.
- An MCP client that supports remote (HTTP) servers with OAuth sign-in. There is no API key to create or paste: you sign in through your browser.

A team admin can turn MCP off for a team. While it is off, no one on the team can connect an app.

The **MCP** page in the dashboard has a copy-ready snippet for each client below.

## Claude Code

Run this in your terminal. `--scope user` makes Rejourney available in every project on this computer. Claude Code in the Code tab of the Claude desktop app uses the same configuration.

```bash
claude mcp add --transport http --scope user rejourney https://mcp.rejourney.co/mcp
```

Then run `/mcp` in Claude Code, choose `rejourney` and follow the steps in your browser. Or sign in from your shell with `claude mcp login rejourney`.

To share the server with everyone who works in a repository, add it to the project's `.mcp.json` instead. Each person approves it and signs in with their own Rejourney account.

```json
{
  "mcpServers": {
    "rejourney": {
      "type": "http",
      "url": "https://mcp.rejourney.co/mcp"
    }
  }
}
```

## Codex

Register Rejourney and complete consent in your browser.

```bash
codex mcp add rejourney --url https://mcp.rejourney.co/mcp
codex mcp login rejourney
```

## Cursor

Add Rejourney to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` in a repository:

```json
{
  "mcpServers": {
    "rejourney": {
      "url": "https://mcp.rejourney.co/mcp"
    }
  }
}
```

Open Cursor's MCP settings and click **Needs login** (or **Connect**) next to `rejourney` to sign in.

## VS Code

Run this in your terminal, or add the same server with **MCP: Add Server** in the Command Palette:

```bash
code --add-mcp '{"name":"rejourney","type":"http","url":"https://mcp.rejourney.co/mcp"}'
```

Start `rejourney` from the MCP servers list and sign in when VS Code asks.

## Claude app (web and desktop)

In Claude, open **Plugins** or **Customize → Connectors** and add a custom connector with the server URL. Choose Claude’s published identity when prompted. Claude opens the Rejourney sign-in when you connect it.

## Other clients

Any MCP client that supports remote servers over HTTP with OAuth works. Give it the server URL above. It registers itself with Rejourney and opens the sign-in in your browser.

## Sign in and choose what to share

The first time your client connects, it opens a browser tab on rejourney.co.

1. **Sign in.** You sign in the way you already do, with an email code or with GitHub. If you are already signed in to the dashboard in that browser, this step is skipped.
2. **Review the consent screen.** It shows the name of the app that is asking for access and the host it will return you to. Check both, and that you started this yourself. Claude Desktop, Claude Code and Codex can use their published identities. Apps that register themselves choose their own names and appear as unverified.
3. **Pick a team.** A connection belongs to exactly one team.
4. **Pick projects.** Share all of the team's projects or only the ones you select. The client can read nothing outside this list.
5. **Click Allow.** The browser hands control back to your client, which is now connected.

## Check that it works

Ask your AI client a question that needs no arguments:

```text
List my Rejourney projects.
```

It calls `list_projects` and shows the projects you shared. This call is free. To see your allowance, ask:

```text
How many Rejourney MCP credits do I have left?
```

It calls `get_usage`, which is also free. For more to try, see [What you can ask](/docs/mcp/what-you-can-ask).

## Built-in prompts

The server publishes three prompts. Clients that support MCP prompts show them as commands.

- `review_session` walks through one session and reports what the user did and where they struggled. It takes a session id.
- `triage_crash` explains one issue: what fails, who is affected, what leads up to it and what to check first. It takes an issue id.
- `weekly_stability_review` summarises the last seven days of stability and friction for one project. It takes a project id and uses about 20 credits.

In Claude Code, type `/` to find them, or run one directly:

```text
/mcp__rejourney__review_session <session id>
```

## Disconnect or revoke access

Revoke a connection from the **MCP** page in the Rejourney dashboard. It is in the sidebar under **Automations**.

Find the app under **Connected apps**. Each row shows the app, who connected it, when it was last used and the projects it can read. Click **Revoke**.

The app stops working at once. The person who connected an app can revoke it, and a team admin can revoke any connection in the team.

Access also ends without a revoke in these cases:

- You leave the team or are removed from it.
- A shared project is deleted. The other shared projects keep working.
- A team admin turns off **MCP access** under **Settings** on the MCP page. Every connected app in the team stops working.

Removing the server from your client does not always revoke it on the Rejourney side. In Claude Code, sign out before you remove the server so the tokens are revoked as well:

```bash
claude mcp logout rejourney
claude mcp remove rejourney
```

In other clients, remove the server from their MCP settings. If you want to be sure a connection is closed, revoke it from the MCP page.

## Next steps

- [What you can ask](/docs/mcp/what-you-can-ask): example questions and the tools behind them.
- [Tool reference](/docs/mcp/tools): every tool, its arguments and its credit cost.
- [Limits and billing](/docs/mcp/limits-and-billing): credits, plan allowances and rate limits.
- [Security and privacy](/docs/mcp/security-and-privacy): what an AI client can and cannot read.
