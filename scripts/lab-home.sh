#!/usr/bin/env bash
# Builds a throwaway home and project for practising the installer. Never your real home.
#   H=/tmp/h P=/tmp/p bash scripts/lab-home.sh
# Claude Desktop config with two other servers and a top-level setting, a Cursor file that is not valid JSON,
# and a VS Code project file that already has another server under "servers".
set -euo pipefail
H=${H:-/tmp/h}; P=${P:-/tmp/p}
[ "$H" = "$HOME" ] && { echo "refusing: H is your real home"; exit 1; }
case "$(uname)" in
  Darwin) D="$H/Library/Application Support/Claude" ;;
  *) D="$H/.config/Claude" ;;
esac
rm -rf "$H" "$P"
mkdir -p "$D" "$H/.cursor" "$P/.vscode"
cat > "$D/claude_desktop_config.json" <<'JSON'
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/Desktop"] },
    "github": { "command": "gh-mcp" }
  },
  "globalShortcut": "Alt+Space"
}
JSON
echo '{ "mcpServers": { "github": { "command": "gh-mcp" }, }' > "$H/.cursor/mcp.json"
cat > "$P/.vscode/mcp.json" <<'JSON'
{ "servers": { "playwright": { "type": "stdio", "command": "npx", "args": ["@playwright/mcp"] } } }
JSON
echo "ready: Claude Desktop config (2 other servers + a setting), a Cursor file that is not valid JSON, a VS Code file with another server"
