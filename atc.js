'use strict';

/**
 * Costco Canada Pokémon ATC Bot
 * ─────────────────────────────
 * Monitors a single product URL across multiple Costco accounts simultaneously.
 * Each account runs in its own isolated browser context (separate cookies/session).
 * On ATC success: fires a Discord webhook and keeps the browser open for manual checkout.
 *
 * Usage:
 *   1. Copy .env.example → .env and fill in your values
 *   2. Fill in accounts.json with your account entries
 *   3. Export cookies for each account (see COOKIE EXPORT section below)
 *   4. node atc.js
 *
 * ─── COOKIE EXPORT (per account) ─────────────────────────────────────────────
 * For each account:
 *   1. Open a dedicated Chrome profile (Chrome menu → People → Add)
 *   2. Log in to https://www.costco.ca in that profile
 *   3. Install the "EditThisCookie" extension
 *   4. Click the EditThisCookie icon → Export (green arrow)
 *   5. Paste the JSON into cookies/account1.json (match the cookiesFile path in accounts.json)
 *   6. Repeat for each account, using a separate Chrome profile each time
 * Cookie files must be valid Playwright/EditThisCookie JSON format.
 *
 * ─── PROXY NOTES ─────────────────────────────────────────────────────────────
 * Each account should ideally use its own unique residential or ISP proxy.
 * Running multiple accounts on the same IP risks all of them being flagged
 * simultaneously by PerimeterX (Costco's bot detection).
 * Format: http://user:pass@host:port
 * Set proxyUrl to null in accounts.json for accounts that should use direct connection.
 * Recommended: residential proxies, one dedicated proxy per account slot.
 */

require('dotenv').config();

const { chromium } = require('playwright');
const fs           = require('fs');
const path         = require('path');
const fetch        = require('node-fetch');
const chalk        = require('chalk');

// ─── Environment Config ───────────────────────────────────────────────────────

const PRODUCT_URL       = process.env.PRODUCT_URL || '';
const CHECK_INTERVAL_MS = parseInt(process.env.CHECK_INTERVAL_MS || '2000', 10);
const HEADLESS          = process.env.HEADLESS === 'true';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || '';
const STAGGER_LAUNCH_MS = parseInt(process.env.STAGGER_LAUNCH_MS || '1500', 10);

// Realistic Chrome user-agent — update this periodically to a current Chrome version
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ─── Chalk color palette (cycles across accounts) ────────────────────────────

const CHALK_COLORS = [
  chalk.cyan,
  chalk.yellow,
  chalk.magenta,
  chalk.green,
  chalk.blue,
  chalk.red,
];

// ─── OOS text patterns (case-insensitive match against page HTML) ─────────────

const OOS_PATTERNS = [
  'item is no longer available',
  'sold out',
  'out of stock',
];

// ─── Discord Webhook ──────────────────────────────────────────────────────────

/**
 * POST a rich embed to the Discord webhook.
 * Wrapped in try/catch — never blocks the main ATC flow.
 *
 * @param {{ title: string, color: number, fields: Array, footer?: object }} embed
 */
async function sendDiscordEmbed(embed) {
  if (!DISCORD_WEBHOOK_URL) return;
  try {
    const res = await fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
    });
    if (!res.ok) {
      console.error(chalk.red(`Discord webhook HTTP ${res.status}: ${await res.text()}`));
    }
  } catch (err) {
    console.error(chalk.red(`Discord webhook error: ${err.message}`));
  }
}

// ─── Per-Account Runner ───────────────────────────────────────────────────────

/**
 * Launch an isolated browser context for one account, navigate to the product URL,
 * and poll until: (a) ATC succeeds, (b) an unrecoverable error occurs.
 *
 * @param {import('playwright').Browser} browser  Shared Playwright browser instance
 * @param {object} account                        Enriched account object from accounts.json
 * @returns {{ name: string, status: 'success'|'failed', error?: string }}
 */
async function runAccount(browser, account) {
  /** Prefixed, timestamped, colorized logger for this account */
  const log = (msg) =>
    console.log(
      account.color(`[${account.name}] [${new Date().toISOString()}] ${msg}`)
    );

  // ── Create isolated browser context ────────────────────────────────────────
  const contextOptions = {
    userAgent: USER_AGENT,
    viewport: { width: 1280, height: 800 },
  };
  if (account.proxyUrl) {
    // Playwright proxy format: { server: 'http://user:pass@host:port' }
    contextOptions.proxy = { server: account.proxyUrl };
    log(`Using proxy: ${account.proxyUrl.replace(/:\/\/.*@/, '://***@')}`);
  }

  const context = await browser.newContext(contextOptions);
  account.context = context; // store ref so it can be kept open on success

  // ── Load cookies ────────────────────────────────────────────────────────────
  const cookiesPath = path.resolve(account.cookiesFile);
  if (fs.existsSync(cookiesPath)) {
    try {
      const cookies = JSON.parse(fs.readFileSync(cookiesPath, 'utf8'));
      await context.addCookies(cookies);
      log(`Cookies loaded (${cookies.length} cookies)`);
    } catch (err) {
      log(`⚠️  Failed to parse cookie file: ${err.message} — proceeding without session`);
    }
  } else {
    log('⚠️  Cookie file not found — proceeding without session (may not be logged in)');
  }

  // ── Open page and navigate ──────────────────────────────────────────────────
  const page = await context.newPage();
  log('Navigating to product URL...');
  try {
    await page.goto(PRODUCT_URL, { waitUntil: 'networkidle', timeout: 30000 });
  } catch (err) {
    // Navigation timeout is non-fatal — SPA may have already loaded enough
    log(`⚠️  Navigation timeout (continuing anyway): ${err.message}`);
  }

  // ── Poll loop ───────────────────────────────────────────────────────────────
  while (!account.success && !account.failed) {
    try {
      const currentUrl = page.url();
      const bodyHtml   = await page.content();

      // ── PerimeterX check ────────────────────────────────────────────────────
      // Costco uses PerimeterX; detection manifests as a "px-captcha" URL or
      // the _pxAppId identifier in the page HTML.
      if (currentUrl.includes('px-captcha') || bodyHtml.includes('_pxAppId')) {
        log('⚠️  Bot detection (PerimeterX) — solve the CAPTCHA in the browser window, or rotate proxy');
        log('    Pausing 10 s then reloading...');
        await page.waitForTimeout(10000);
        try {
          await page.reload({ waitUntil: 'networkidle', timeout: 30000 });
        } catch (_) { /* ignore reload timeout */ }
        continue;
      }

      // ── OOS check ───────────────────────────────────────────────────────────
      const lowerHtml = bodyHtml.toLowerCase();
      const isOOS = OOS_PATTERNS.some((pattern) => lowerHtml.includes(pattern));
      if (isOOS) {
        log('Out of stock — reloading...');
        try {
          await page.reload({ waitUntil: 'networkidle', timeout: 30000 });
        } catch (_) { /* ignore reload timeout */ }
        await page.waitForTimeout(CHECK_INTERVAL_MS);
        continue;
      }

      // ── ATC button detection ─────────────────────────────────────────────────
      // Primary: Costco's automation-id attribute (most reliable)
      let atcButton = null;
      const primaryLocator = page.locator('button[automation-id="addToCartButton"]').first();
      if (await primaryLocator.isVisible().catch(() => false)) {
        atcButton = primaryLocator;
      }

      // Fallback: any visible <button> whose text contains "add to cart"
      if (!atcButton) {
        const allButtons = page.locator('button');
        const count = await allButtons.count().catch(() => 0);
        for (let i = 0; i < count; i++) {
          const btn = allButtons.nth(i);
          const visible = await btn.isVisible().catch(() => false);
          if (!visible) continue;
          const text = (await btn.textContent().catch(() => '')).toLowerCase().trim();
          if (text.includes('add to cart')) {
            atcButton = btn;
            break;
          }
        }
      }

      if (!atcButton) {
        log('Add to Cart button not visible — waiting...');
        await page.waitForTimeout(CHECK_INTERVAL_MS);
        continue;
      }

      // ── IN STOCK — Begin ATC sequence ────────────────────────────────────────
      log('🛒 Add to Cart button visible — initiating ATC sequence...');

      // Set quantity if input is present
      // Costco quantity inputs vary; try both common selector patterns
      const qtyLocator = page
        .locator('input[id*="quantity"], input[name*="qty"]')
        .first();
      if (await qtyLocator.isVisible().catch(() => false)) {
        // Triple-click to select any existing value before typing
        await qtyLocator.click({ clickCount: 3 });
        await qtyLocator.fill(String(account.quantity));
        log(`Quantity set to ${account.quantity}`);
      }

      // Click the Add to Cart button
      await atcButton.click();
      log('ATC button clicked — waiting for cart confirmation...');

      // Wait for evidence that the cart was updated:
      //   (a) Cart badge count becomes > 0, OR
      //   (b) A modal/dialog appears (Costco shows a "View Cart" modal on ATC)
      // 8 s timeout — non-fatal, ATC may have succeeded even without confirmation
      try {
        await page.waitForFunction(
          () => {
            // Cart badge
            const badge = document.querySelector('span[automation-id="header-cart-count"]');
            if (badge && parseInt(badge.textContent || '0', 10) > 0) return true;
            // Any visible modal or dialog
            const modal = document.querySelector(
              '[class*="modal"], [class*="Modal"], [role="dialog"]'
            );
            if (modal && modal.offsetParent !== null) return true;
            return false;
          },
          { timeout: 8000 }
        );
        log('Cart confirmation received');
      } catch (_) {
        log('⚠️  Cart confirmation timed out — ATC may still have succeeded — check the browser');
      }

      // ── SUCCESS ──────────────────────────────────────────────────────────────
      account.success = true;

      // Per-account colored log
      log('██████ ATC SUCCESS ██████');
      log('✅ GO CHECKOUT NOW');

      // Full-width banner so it's unmissable in the terminal
      console.log(chalk.bgGreen.black('\n  ██████████████████████████████████████████  '));
      console.log(chalk.bgGreen.black(`  ██████  ATC SUCCESS — ${account.name.toUpperCase()}  ██████  `));
      console.log(chalk.bgGreen.black('  ████████  GO COMPLETE CHECKOUT NOW  ████████  '));
      console.log(chalk.bgGreen.black('  ██████████████████████████████████████████  \n'));

      // Discord — immediate success embed
      await sendDiscordEmbed({
        title: `✅ Costco ATC — ${account.name}`,
        color: 0x00ff00,
        fields: [
          { name: 'Account',     value: account.name,          inline: true },
          { name: 'Quantity',    value: String(account.quantity), inline: true },
          { name: 'Product URL', value: PRODUCT_URL },
          { name: 'Timestamp',   value: new Date().toISOString(), inline: true },
        ],
        footer: { text: 'Complete checkout now!' },
      });

      // Discord — 60 s reminder (fire-and-forget, does not block)
      setTimeout(async () => {
        await sendDiscordEmbed({
          title: `⏰ REMINDER — ${account.name} — Complete Checkout!`,
          color: 0xffaa00,
          fields: [
            { name: 'Account',     value: account.name, inline: true },
            { name: 'Product URL', value: PRODUCT_URL },
          ],
          footer: { text: '60 seconds since ATC — have you checked out?' },
        });
      }, 60_000);

      // Context is intentionally NOT closed — keep browser open for manual checkout
      return { name: account.name, status: 'success' };

    } catch (err) {
      // Unrecoverable per-account error — log, mark failed, close context
      log(`❌ Unrecoverable error: ${err.message}`);
      account.failed = true;
      try { await context.close(); } catch (_) { /* ignore */ }
      return { name: account.name, status: 'failed', error: err.message };
    }
  }

  // Reached only if flags were set externally (shouldn't happen in normal flow)
  return {
    name: account.name,
    status: account.success ? 'success' : 'failed',
  };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  // ── Validate required env ──────────────────────────────────────────────────
  if (!PRODUCT_URL) {
    console.error(chalk.red('❌  PRODUCT_URL is not set — create .env from .env.example'));
    process.exit(1);
  }

  // ── Load and validate accounts ─────────────────────────────────────────────
  let rawAccounts;
  try {
    rawAccounts = JSON.parse(fs.readFileSync('accounts.json', 'utf8'));
  } catch (err) {
    console.error(chalk.red(`❌  Failed to read accounts.json: ${err.message}`));
    process.exit(1);
  }

  if (!Array.isArray(rawAccounts) || rawAccounts.length === 0) {
    console.error(chalk.red('❌  accounts.json must be a non-empty array'));
    process.exit(1);
  }

  // Enrich each account with runtime state and a chalk color
  const accounts = rawAccounts.map((acc, i) => {
    if (!acc.name) {
      throw new Error(`accounts.json entry at index ${i} is missing required field "name"`);
    }
    if (!acc.cookiesFile) {
      throw new Error(
        `accounts.json entry "${acc.name}" (index ${i}) is missing required field "cookiesFile"`
      );
    }
    return {
      name:        acc.name,
      cookiesFile: acc.cookiesFile,
      proxyUrl:    acc.proxyUrl || null,
      quantity:    acc.quantity || 1,
      success:     false,
      failed:      false,
      context:     null,
      color:       CHALK_COLORS[i % CHALK_COLORS.length],
    };
  });

  // ── Startup summary ────────────────────────────────────────────────────────
  console.log(chalk.bold('\n╔═══════════════════════════════════════════════════════╗'));
  console.log(chalk.bold('║        Costco Canada Pokémon ATC Bot                  ║'));
  console.log(chalk.bold('╚═══════════════════════════════════════════════════════╝\n'));
  console.log(chalk.bold(`  Product URL   : ${PRODUCT_URL}`));
  console.log(chalk.bold(`  Poll interval : ${CHECK_INTERVAL_MS} ms`));
  console.log(chalk.bold(`  Headless      : ${HEADLESS}`));
  console.log(chalk.bold(`  Stagger delay : ${STAGGER_LAUNCH_MS} ms`));
  console.log(chalk.bold(`  Discord       : ${DISCORD_WEBHOOK_URL ? 'enabled' : 'disabled'}\n`));

  // Account status table
  console.log(chalk.bold('  Accounts:'));
  const nameW  = Math.max(10, ...accounts.map((a) => a.name.length)) + 2;
  const hdr    = `  ${'Name'.padEnd(nameW)}${'Proxy'.padEnd(14)}Cookie File`;
  console.log(chalk.bold(hdr));
  console.log(chalk.bold(`  ${'─'.repeat(nameW + 14 + 30)}`));

  for (const acc of accounts) {
    const cookieStatus = fs.existsSync(path.resolve(acc.cookiesFile))
      ? '✅ exists'
      : '⚠️  missing';
    const proxyStatus = acc.proxyUrl ? '✅ set' : '—  none';
    console.log(
      acc.color(
        `  ${acc.name.padEnd(nameW)}${proxyStatus.padEnd(14)}${cookieStatus}`
      )
    );
  }
  console.log();

  // ── Launch browser ─────────────────────────────────────────────────────────
  console.log(chalk.bold('Launching Chromium browser...'));
  const browser = await chromium.launch({ headless: HEADLESS });
  console.log(chalk.bold('Browser launched.\n'));

  // ── Staggered account launch ───────────────────────────────────────────────
  // Each account waits STAGGER_LAUNCH_MS * index ms before starting, so cold
  // starts are spread out and less likely to simultaneously trigger PerimeterX.
  const promises = accounts.map((account, i) =>
    new Promise((resolve) => setTimeout(resolve, i * STAGGER_LAUNCH_MS))
      .then(() => {
        console.log(
          account.color(
            `[${account.name}] [${new Date().toISOString()}] Context starting (after ${i * STAGGER_LAUNCH_MS} ms stagger)...`
          )
        );
        return runAccount(browser, account);
      })
  );

  // Run all accounts concurrently — one failing does NOT stop others
  const settled = await Promise.allSettled(promises);

  // ── Collect results ────────────────────────────────────────────────────────
  const results = settled.map((r, i) => {
    if (r.status === 'fulfilled') {
      return r.value || { name: accounts[i].name, status: 'unknown' };
    }
    return {
      name:   accounts[i].name,
      status: 'failed',
      error:  r.reason?.message || 'Unknown error',
    };
  });

  // ── Final terminal summary ─────────────────────────────────────────────────
  console.log(chalk.bold('\n──── Session Complete ────'));
  for (const r of results) {
    if (r.status === 'success') {
      console.log(chalk.green(`  ✅ ${r.name} — SUCCESS`));
    } else {
      const errSuffix = r.error ? `: ${r.error}` : '';
      console.log(chalk.red(`  ❌ ${r.name} — FAILED${errSuffix}`));
    }
  }
  console.log();

  // ── Discord summary embed ──────────────────────────────────────────────────
  const successCount = results.filter((r) => r.status === 'success').length;
  const failCount    = results.filter((r) => r.status !== 'success').length;
  const resultLines  = results.map((r) =>
    r.status === 'success' ? `✅ ${r.name}` : `❌ ${r.name}`
  );

  await sendDiscordEmbed({
    title: '📊 ATC Session Complete',
    color: successCount > 0 ? 0x00ff00 : 0xff0000,
    fields: [
      { name: 'Successful',   value: String(successCount), inline: true },
      { name: 'Failed',       value: String(failCount),    inline: true },
      { name: 'Results',      value: resultLines.join('\n') || 'None' },
      { name: 'Product URL',  value: PRODUCT_URL },
    ],
    footer: { text: new Date().toISOString() },
  });

  // ── Keep process alive if any account succeeded ────────────────────────────
  // The browser windows must stay open so you can complete checkout manually.
  const anySuccess = results.some((r) => r.status === 'success');
  if (anySuccess) {
    console.log(
      chalk.bgGreen.black(
        ' Browsers kept open for manual checkout — press Ctrl+C when done. '
      )
    );
    // Wait indefinitely; user presses Ctrl+C when finished with checkout
    await new Promise(() => {});
  } else {
    await browser.close();
    process.exit(0);
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────
main().catch((err) => {
  console.error(chalk.red(`\nFatal error: ${err.message}\n`));
  process.exit(1);
});
