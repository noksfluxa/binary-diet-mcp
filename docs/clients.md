# Connect Binary Diet to an MCP client

Install Node.js 22 or newer and run `npm install --global binary-diet-mcp`. The agent must see the global npm executable directory on its PATH.

## Codex and Claude Code

Install the corresponding Codex CLI or Claude Code CLI first.

On macOS and Linux:

```sh
codex mcp add binary-diet -- binary-diet serve
claude mcp add --transport stdio --scope user binary-diet -- binary-diet serve
```

On Windows:

```powershell
codex mcp add binary-diet -- cmd /c binary-diet.cmd serve
claude mcp add --transport stdio --scope user binary-diet -- cmd /c binary-diet.cmd serve
```

Use `codex mcp list` or `claude mcp list` to check registration. Start a new session and ask the agent to use `weigh_artifact` with an absolute path to a build. [Codex MCP setup](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Claude Code MCP setup](https://code.claude.com/docs/en/mcp)

If the client cannot find the command on its PATH, run `npm root --global` and append `/binary-diet-mcp/bin/binary-diet.mjs` to find the installed entry point. On Windows, use `npm.cmd root --global` and forward slashes in JSON paths. Then use `node` with that absolute path and `serve`.

## Claude Desktop, Gemini CLI, and Cursor or Grok Build

Merge this entry into your existing `mcpServers` object. Keep your other server entries.

```json
{
  "mcpServers": {
    "binary-diet": {
      "command": "binary-diet",
      "args": ["serve"]
    }
  }
}
```

On Windows, change the entry to `"command": "cmd"` and `"args": ["/c", "binary-diet.cmd", "serve"]`.

| Client | Where to put the entry |
| --- | --- |
| Claude Desktop | Open **Settings → Developer → Edit Config**, save, then restart the app. [Local server setup](https://modelcontextprotocol.io/docs/develop/connect-local-servers) |
| Gemini CLI | Use your user or project `.gemini/settings.json`. Confirm discovery with `/mcp`. [Gemini CLI MCP setup](https://geminicli.com/docs/tools/mcp-server/) |
| Cursor or Grok Build | Use `.cursor/mcp.json` in the project or your home directory. Add `"type": "stdio"` to the server entry for Grok Build. [Grok Build MCP setup](https://docs.grok.com/build/agents-window/mcp) |

## VS Code with GitHub Copilot

Run **MCP: Add Server** from the Command Palette. Select **Command (stdio)** and enter `binary-diet serve` on macOS or Linux, or `cmd /c binary-diet.cmd serve` on Windows. Name the server `binary-diet` and pick the user or workspace scope your agent uses. Use **MCP: List Servers** to start it or inspect its output. [VS Code MCP setup](https://code.visualstudio.com/docs/agent-customization/mcp-servers)

## Local access

Binary Diet uses stdio and supports both `initialize` and `server/discover` clients. It runs with the privileges of the account that starts it. Unsandboxed hosts can read anything that account can read, and `strip_debug_copy` writes a new file where permitted. Give the agent absolute paths within the build workspace. The client decides whether tool output is sent to its model provider. Hosted clients that require an HTTP MCP endpoint cannot start this server directly.
