# MCP for Thunderbird · Paulo Edition 1.0.0

Paulo Edition extends [Wade J. Beckett’s MCP for Thunderbird](https://github.com/wadejbeckett/mcp-for-thunderbird) with folder management, native message filters and verified transfers. It uses a Thunderbird add-on and a matching native host. Start with a local, read-only setup. Browser clients such as ChatGPT can connect through a separately administered OAuth gateway.

> [!IMPORTANT]
> **Before installing or enabling automation, disable Empty Trash on Exit** for each Thunderbird account it can access. Go to **Account Settings → [account] → Server Settings** and clear **Empty Trash on Exit**.
>
> This gives you a chance to review and recover messages and folders moved to Trash. Your mail provider may still purge Trash under its own retention policy.

## What Paulo Edition adds

| Area | Paulo Edition |
| --- | --- |
| Folders | Create, rename, copy and move folders. To move a folder to Trash, use `folder_delete_preview` followed by explicit confirmation with `folder_delete`. If the result is uncertain, use `folder_delete_reconcile` to check the outcome before attempting another operation. |
| Native message filters | List and inspect filters with `filter_list` and `filter_read`. The Organise group can create, update, enable or delete filters and add senders. Use `filter_run_preview` before `filter_run`. Deletion requires explicit confirmation and applies to disabled, inspectable, non-temporary filters. |
| Verified transfers | Check message identity, length and SHA-256 of the normalised message at the destination. Normalisation leaves the MIME body bytes unchanged, including attachment data. Verified moves between accounts use an explicitly designated retention folder in the source account. |
| Recovery | Transfer records can be listed, inspected and reconciled with `mail_transfer_list`, `mail_transfer_inspect` and `mail_transfer_reconcile`. A pending or uncertain result calls for checking the recorded operation and the folders involved before retrying. |

Moving mail or a folder to Trash is recoverable while the items remain there. Running a filter can apply its actions to multiple messages. Review the preview and the selected account and folder before confirming.

### What a verified transfer checks

The comparison uses the message's `Message-ID`, normalised byte length and SHA-256. Normalisation standardises line endings in the headers and omits only Thunderbird’s local storage headers (`X-Mozilla-Status`, `X-Mozilla-Status2` and `X-Mozilla-Keys`), which can differ between stores. It preserves the MIME body byte for byte. The check applies to what Thunderbird can currently see. It does not certify server-side retention or a backup.

For **individual messages**, `mail_move` uses verification automatically for cross-account copies. Cross-account moves require an explicit `retention_folder`. The add-on verifies the destination copy before moving the original message to that retention folder in the source account, then checks the result. The transfer leaves the originals in retention. It does not automatically clean out the retention folder. Retained messages continue to occupy space in the source account and count towards its quota if stored on the mail server. Review them before removing them, and check any retention rules set by the mail provider. A copy leaves the originals where they are.

For **folder hierarchies**, choose `verified: true` explicitly. The ordinary folder workflow does not provide the same per-message integrity checks. Use verified mode for valuable archives, especially across accounts.

| Result | What to do |
| --- | --- |
| `completed` and `integrity_verified: true` | Check the reported paths and retain the operation ID if you need to audit the transfer. |
| `pending` | Keep the transfer ID and use `mail_transfer_inspect`. Thunderbird or the server may still be making the destination visible. |
| `failed` with `native_invoked: false` | Correct the reported cause before starting a new operation. The native copy did not run. |
| Uncertain copy or retention move | If the journal reports uncertainty, inspect and reconcile the existing transfer with `mail_transfer_reconcile`. Avoid repeating the original operation while its outcome is unknown. |

### Filter backups

Before a native filter deletion, the add-on makes a backup of the account’s entire native filter file in the adjacent `paulo-filter-backups` directory. Deletion stops if the backup fails. The result identifies the backup file. To recover a filter, review that backup before restoring anything: replacing the whole file can also revert later changes to other filters.

## Install on Linux

The files for this version are the [Thunderbird add-on (.xpi)](Thunderbird-Paulo-1.0.0.xpi) and the [Paulo Edition source archive (.zip)](Thunderbird-Paulo-1.0.0-source.zip). The ZIP includes the matching native host source. Use it to build the host on the computer running Thunderbird. The add-on manifest declares Thunderbird 140 or later. These installation steps cover Linux.

1. Download both files. To check the downloads, run the following in their directory:

   ```bash
   sha256sum Thunderbird-Paulo-1.0.0-source.zip Thunderbird-Paulo-1.0.0.xpi
   ```

   | File | SHA-256 |
   | --- | --- |
   | Source ZIP | `4f954c7333ddd5ac665b0c55f7633a10a2d921266d6dddb1c499fd01f6af7dd4` |
   | Add-on XPI | `17b9ef95729c00f6c9b4beb14dfc0a4ea7497158be8a6d87ea51f667aaa0b54c` |

   These hashes verify the bytes against the values published here. A hash on the same repository page is not an independent release signature.

2. With [Go](https://go.dev/doc/install) installed, open a terminal in the download directory and build and register the host as your normal user. The host module specifies Go 1.25 or later and names Go 1.26.10 as its preferred toolchain.

   ```bash
   unzip Thunderbird-Paulo-1.0.0-source.zip
   cd thunderbird-mcp-paulo-1.0.0/host
   mkdir -p "$HOME/.local/bin"
   go build -ldflags '-X main.Version=1.0.0' \
     -o "$HOME/.local/bin/mcp-for-thunderbird-paulo" ./cmd/mcp-for-thunderbird
   "$HOME/.local/bin/mcp-for-thunderbird-paulo" setup --native-only
   ```

3. In Thunderbird, open **Add-ons and Themes → gear menu → Install Add-on From File** and select `Thunderbird-Paulo-1.0.0.xpi`. In the add-on setup, enable a test account and choose **Read only**. Check **Connection details** in the add-on options to confirm the host is running.
4. For a local MCP client that accepts a stdio command, configure the absolute path to the host you just built, with the argument `connect`. For an HTTP client running on the same computer, use the URL and bearer key shown in **Connection details**. Test with `mail_accounts`.

To rebuild the add-on, run `node packaging/build-xpi.mjs --version 1.0.0` from the extracted source directory. The script, JS and Go tests, and the original `INSTALL.md`, `SECURITY.md`, `PRIVACY.md`, `CONTRIBUTING.md` and `docs/PLATFORMS.md` are inside the [source archive](Thunderbird-Paulo-1.0.0-source.zip). The original documents provide background on the upstream project. Use the Paulo Edition instructions on this page for the matching host and the added features.

## Permissions and data

- **Accounts.** No accounts are selected initially. Choose the accounts and tool groups in Thunderbird. Choose **Read only** for a first test. **Organise** grants routine actions such as marking mail as read as well as folder moves, moves to Trash and native filter changes. Paulo Edition 1.0.0 has no separate folder or filter permission group. Enable Organise only when that combined scope is appropriate.
- **Sending.** Direct sending starts disabled and requires a separate recipient allowlist and Thunderbird permission.
- **Local host.** It listens on loopback and requires its local bearer key. The key changes when Thunderbird restarts or the key is rotated.
- **Mail content.** Email text comes from senders and may contain instructions aimed at an AI client. Treat it as untrusted data. An AI client may send the material it reads to its provider.
- **Pause and activity.** Use the add-on’s toolbar to pause access and its activity log to review tool requests.

## Remote access through a FastMCP gateway

> [!WARNING]
> **For remote access, select Read only in the Thunderbird add-on and keep direct sending disabled.** Enforce that restriction in Thunderbird as well as in the gateway. Expose only `mail_accounts`, `mail_folders`, `mail_search` and `mail_read` for the setup below. Enforce the allowlist on tool calls as well as discovery. Email content remains untrusted even after OAuth sign-in, and read access can disclose private mail to the remote client.

With Cloudflare Tunnel, mailbox data returned to the remote client travels through Cloudflare and, when used as model input, is sent to the AI provider. The gateway holds the native host’s bearer key, which can use tools enabled in Thunderbird. The gateway’s four-tool allowlist constrains requests through that gateway. Version 1.0.0 does not issue a separate read-only key. Thunderbird’s **Read only** level enforces the restriction in the add-on itself.

The release supplies the host and add-on. The following steps assume you provide an authenticated FastMCP gateway, with a FastMCP instance named `mcp` in `gateway.py`.

1. Set the gateway's upstream to the local MCP URL from **Connection details** in Thunderbird. Supply the current native-host bearer key through local secret configuration. Use the gateway’s connection discovery if it supports it, or update the key and reload the gateway after rotation.
2. Configure OAuth for the public base URL, for example `https://thunderbird.yourdomain.com`. Register the upstream callback URI required by your provider and gateway, restrict authorisation to the intended account or organisation, and apply the read-only allowlist. Keep OAuth credentials in local secret configuration.
3. From the directory containing `gateway.py`, use the gateway’s pinned dependencies if supplied. For a gateway whose only dependency is FastMCP, the setup is:

   ```bash
   python3 -m venv .venv
   .venv/bin/python -m pip install fastmcp
   .venv/bin/fastmcp run gateway.py:mcp \
     --transport http --host 127.0.0.1 --port 8780 --path /mcp
   ```

4. In a second terminal, check the unauthenticated response:

   ```bash
   curl -i --max-time 10 -H 'Accept: text/event-stream' \
     http://127.0.0.1:8780/mcp
   ```

   Expect **HTTP 401** and a **WWW-Authenticate: Bearer** challenge before publishing the route. An unauthenticated challenge confirms the first step of authentication. Test the tool policy separately after sign-in. [FastMCP CLI guide](https://gofastmcp.com/docs/cli/running)

### Cloudflare Tunnel

Create a tunnel with `cloudflared` on the Thunderbird computer and check that the connector is healthy. Add a **Published application** route for `thunderbird.yourdomain.com`, using service type **HTTP** and origin `127.0.0.1:8780` for the example above. Route to the gateway and leave the path blank so OAuth discovery and callback requests can also reach it. Check the HTTPS MCP URL from outside your network and confirm that unauthenticated requests receive an authentication challenge. [Cloudflare Tunnel guide](https://developers.cloudflare.com/tunnel/get-started/)

### ChatGPT

In ChatGPT on the web, go to **Plugins → + → Add custom MCP server**. Select **Server URL**, enter `https://thunderbird.yourdomain.com/mcp` with your own hostname, and choose **OAuth**. Select the client registration mode your gateway supports. If using a pre-registered client, use the callback URI shown by ChatGPT for that registration. Create the plugin and sign in.

Start a new chat, select the plugin and ask it to call `mail_accounts`. Compare the result with your enabled Thunderbird accounts. Verify that only the four suggested tools are listed and that the gateway refuses authenticated calls outside the allowlist. Thunderbird, the gateway and the tunnel connector must be running. [OpenAI guide to connecting and testing a plugin](https://developers.openai.com/plugins/deploy/connect-chatgpt)

## Test coverage

Paulo Edition was tested in a live **Thunderbird 161** installation. The add-on manifest declares Thunderbird 140 as the minimum. Validation of the Paulo Edition tools on 140 ESR is still pending.

A local run of **287 focused JavaScript tests** for verified transfers, native filter deletion and folder deletion passed against the published 1.0.0 source. The [source archive](Thunderbird-Paulo-1.0.0-source.zip) contains the JavaScript tests under `addon/test/` and Go tests for the native host under `host/` (run `go test ./...` from that directory). It also includes a GitHub Actions workflow at `.github/workflows/test.yml`. That workflow is inside the ZIP and is not active on this repository's `main` branch. The 287-test result covers JavaScript only.

## Credits and licence

Based on [MCP for Thunderbird](https://github.com/wadejbeckett/mcp-for-thunderbird) by Wade J. Beckett, licensed under GPL-3.0-or-later. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for licensing and third-party credits, including material adapted from Vitalii Ionov’s Thunderbird CLI project.

Thunderbird is a Mozilla Foundation trademark. This project is independent of Mozilla and MZLA Technologies.
