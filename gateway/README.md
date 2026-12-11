# Read-only FastMCP gateway for Linux

This reference gateway accepts OAuth for a single GitHub account. It offers only
`mail_accounts`, `mail_folders`, `mail_search` and `mail_read`. Search and read
expose a subset of the native options. Set the add-on to **Read only** and leave
direct sending disabled before making the gateway reachable.

## Setup

1. Build the matching native host and register it in Thunderbird. Start
   Thunderbird and check the add-on's connection details. The gateway runs
   the host's local `connect` command as the same OS user, so the gateway does
   not need a copy of the Thunderbird access key.
2. Register a GitHub **OAuth App** with homepage `https://thunderbird.yourdomain.com`
   and callback `https://thunderbird.yourdomain.com/auth/callback`. Replace the
   domain in both places. The GitHub account used to sign in must match the
   numeric ID in the configuration below. The ID is the `id` field at
   `https://api.github.com/users/YOUR_LOGIN`.
3. Supply the following environment variables in a private environment file
   outside the repository. Restrict its permissions to your user (`chmod 600`).
   Replace the placeholders with your values.

   ```bash
   export PAULO_PUBLIC_URL='https://thunderbird.yourdomain.com'
   export PAULO_HOST_BINARY="$HOME/.local/bin/mcp-for-thunderbird-paulo"
   export PAULO_GITHUB_USER_ID='YOUR_NUMERIC_GITHUB_ID'
   export PAULO_GITHUB_CLIENT_ID='YOUR_OAUTH_APP_CLIENT_ID'
   export PAULO_GITHUB_CLIENT_SECRET='YOUR_OAUTH_APP_CLIENT_SECRET'
   ```

4. In the directory containing this file, run:

   ```bash
   python3 -m venv .venv
   .venv/bin/python -m pip install -r requirements.txt
   source ~/.config/paulo-thunderbird-gateway.env
   .venv/bin/python gateway.py
   ```

5. Check that `curl -i -H 'Accept: text/event-stream' http://127.0.0.1:8780/mcp`
   returns a bearer authentication challenge. Then route the HTTPS hostname
   to `http://127.0.0.1:8780` and add its `/mcp` URL to your OAuth MCP client.
   Use dynamic client registration if the client prompts for the mode, and
   request the `read:user` scope if the client exposes a scopes setting.
6. Before using a real mailbox, verify the four-tool listing, run
   `mail_accounts` on a test account, and confirm the gateway refuses a call
   to `mail_trash` and login from another GitHub account.

The gateway uses the installed host's account and folder permissions.
Mail read remotely travels through the tunnel provider and may be sent to
the AI provider. The reference is supplied for review and local testing.

Local validation used FastMCP 4.1.6 and a simulated Thunderbird host. It checked the unauthenticated HTTP response, the four-tool listing, forwarding and refusal of a write tool. A live GitHub OAuth sign-in through Cloudflare still needs an end-to-end test.
