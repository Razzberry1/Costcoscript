# Costco Canada Pokémon ATC Bot

Multi-account add-to-cart bot for Costco Canada. Each account runs in its own isolated browser context with its own cookies and optional proxy. On success, a Discord notification fires and the browser stays open so you can complete checkout manually.

---

## Prerequisites

- **Node.js 18+** — [nodejs.org](https://nodejs.org)
- **npm** (bundled with Node.js)

---

## Installation

```bash
# 1. Install dependencies
npm install

# 2. Install the Playwright Chromium browser binary
npx playwright install chromium
```

---

## Cookie Export (per account)

Each account needs a cookie file exported while logged in to Costco.ca. Use a **separate Chrome profile** per account to keep sessions isolated.

1. Open Chrome → click your profile icon → **Add** a new profile
2. In that profile, navigate to [costco.ca](https://www.costco.ca) and log in
3. Install the [EditThisCookie](https://www.editthiscookie.com/) extension
4. Click the EditThisCookie icon → **Export** (the green arrow / download icon)
5. Copy the JSON output and save it to `cookies/account1.json`
6. Repeat for each account, saving to `cookies/account2.json`, etc.
7. Ensure the `cookiesFile` paths in `accounts.json` match exactly

> **Important:** Cookie files contain your session tokens. Do not share them or commit them to git (they are gitignored by default).

---

## Configure Accounts (`accounts.json`)

Edit `accounts.json` in the project root. Each entry in the array is one account:

```json
[
  {
    "name": "Account 1",
    "cookiesFile": "cookies/account1.json",
    "proxyUrl": "http://user:pass@proxy-host:port",
    "quantity": 1
  },
  {
    "name": "Account 2",
    "cookiesFile": "cookies/account2.json",
    "proxyUrl": null,
    "quantity": 1
  }
]
```

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Display name — shown in logs and Discord embeds |
| `cookiesFile` | Yes | Path to the exported cookie JSON (relative to project root) |
| `proxyUrl` | No | `http://user:pass@host:port` or `null` for direct connection |
| `quantity` | No | Number of items to add to cart (defaults to `1`) |

### Proxy Notes

Each account should ideally use its own unique **residential or ISP proxy**.

- Running multiple accounts from the same IP risks all of them being flagged by PerimeterX simultaneously
- Format: `http://user:pass@host:port`
- Set `"proxyUrl": null` for accounts that should use your direct internet connection
- Recommended: residential rotating proxies, one dedicated per account slot

---

## Configure Environment (`.env`)

```bash
cp .env.example .env
```

Open `.env` and fill in your values:

| Variable | Default | Description |
|----------|---------|-------------|
| `PRODUCT_URL` | *(required)* | Full Costco.ca product page URL |
| `CHECK_INTERVAL_MS` | `2000` | Polling interval in milliseconds |
| `HEADLESS` | `false` | `true` = background (no windows); `false` = visible browsers |
| `DISCORD_WEBHOOK_URL` | *(optional)* | Discord webhook for ATC alerts and session summary |
| `STAGGER_LAUNCH_MS` | `1500` | Delay between launching each account (helps avoid simultaneous PX triggers) |

> Keep `HEADLESS=false` so you can solve CAPTCHAs manually and complete checkout in the browser windows.

---

## Running

```bash
node atc.js
```

**What happens:**

1. Prints a startup table showing all accounts, proxy status, and cookie file status
2. Launches one Chromium browser (all contexts share one binary)
3. Starts each account context with a staggered delay (`STAGGER_LAUNCH_MS`)
4. Each account navigates to `PRODUCT_URL` and begins polling
5. When the Add to Cart button appears → ATC sequence runs automatically
6. On success:
   - A green ASCII banner appears in the terminal
   - A Discord embed fires immediately, then a reminder embed after 60 seconds
   - That account's browser stays open for you to complete checkout
7. After all accounts finish → a Discord summary embed is sent
8. If any account succeeded, the process waits (press **Ctrl+C** when done with checkout)

---

## PerimeterX (Bot Detection)

Costco uses PerimeterX to detect bots. If triggered:

- The terminal logs: `⚠️  Bot detection (PerimeterX) — solve the CAPTCHA in the browser window`
- Manually solve the CAPTCHA in the visible browser window for that account
- The bot pauses 10 seconds and then reloads automatically

To reduce detection:
- Use residential proxies (one per account)
- Keep cookies fresh (re-export if sessions expire)
- Keep `HEADLESS=false` — headless Chromium is more detectable

---

## Discord Notifications

If `DISCORD_WEBHOOK_URL` is set, the bot sends:

| Event | When |
|-------|------|
| ATC Success embed | Immediately when an account ATCs |
| Reminder embed | 60 seconds after ATC success |
| Session Summary embed | After all accounts finish (success or failure) |

To create a webhook: Discord server → channel settings → **Integrations** → **Webhooks** → **New Webhook** → copy URL.

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `PRODUCT_URL is not set` | Create `.env` from `.env.example` and set the URL |
| `Failed to read accounts.json` | Ensure `accounts.json` exists in the project root |
| `Cookie file not found` | Export cookies and save to the path in `accounts.json` |
| Stuck on "Add to Cart button not visible" | Product is OOS or URL is wrong — verify manually in browser |
| All accounts hit PerimeterX | Rotate proxies; ensure cookies are fresh and accounts are logged in |
| `npx playwright install` fails | Ensure Node 18+ and that you have internet access for the Chromium download |

---

## File Structure

```
Costcoscript/
├── atc.js           ← Main bot script
├── accounts.json    ← Account definitions (edit this)
├── package.json     ← Dependencies
├── .env.example     ← Config template (copy to .env)
├── .env             ← Your real config (gitignored)
├── cookies/
│   ├── .gitkeep
│   ├── account1.json  ← Exported cookies (you create these)
│   └── account2.json
└── README.md
```
