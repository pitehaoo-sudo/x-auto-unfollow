# X Auto Unfollow

A **Chrome / Chromium Manifest V3** browser extension for scanning your own X (Twitter) Following list, reviewing accounts in a checklist, and unfollowing in a controlled way with rate-limit delays, whitelists, and state verification.

> Author: [@pietehao](https://x.com/pietehao) · Website: [www.skyzg.com](https://www.skyzg.com)

---

## Features

| Feature | Description |
| :--- | :--- |
| **Scan Following** | Opens your own Following page, scrolls the list, and builds an account-isolated list of profiles you follow |
| **Checklist Manager** | Filter accounts (such as non-mutuals), select targets, and run unfollow jobs from a bound tab |
| **Verified Unfollow** | Restricted to your own Following page; verifies button and confirmation dialog state before counting success |
| **Configurable Controls** | Configurable unfollow delay range, scan speed presets (fast / normal / careful), whitelist, and scan size limit |
| **Background Continuity** | Jobs continue running in the bound content script when the popup closes, with live badge progress and automatic lock cleanup on tab close |

## Non-Goals & Privacy

- Does **not** log into X for you (uses your existing browser session)
- Does **not** run on another user's Following page
- Does **not** upload account lists to any remote server (all data stays in local extension storage)
- Not affiliated with X Corp.

## Installation (Load Unpacked)

1. Clone or download this repository.
2. Open Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select this repository root (the folder containing `manifest.json`).
5. Open [x.com](https://x.com), sign in, and use the extension popup to scan your Following list and open the checklist manager.

## Recommended Usage

- Test with a small batch (1–3 accounts) first to verify behavior.
- Keep conservative delay intervals to stay within platform rate limits.
- Keep the bound `x.com` tab open while a job is running (background tabs are fine; closing the bound tab stops the job and releases the lock).

## Project Structure

```text
manifest.json          Extension manifest (Manifest V3)
background.js          Job lock, storage synchronization, and heartbeat
content/               Page scripts (scan, unfollow execution, network hook)
popup/                 Toolbar popup UI
manager/               Checklist manager UI
lib/                   Shared pure logic (unit-testable)
verify-*.js / *.ps1    Automated verification and regression scripts
```

## Verification

```bash
node verify-behavior.js
node verify-background-integration.js
# Windows full check:
powershell -File verify-full.ps1
```

## Disclaimer

Automating actions on X may violate X's Terms of Service or trigger rate limits. Use at your own risk; the author is not responsible for account restrictions or data loss.

## License

MIT. See [LICENSE](./LICENSE).
