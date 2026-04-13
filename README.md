# Deriv Serious Bot — Server Edition

Runs 24/7 on Railway. Trades EUR/USD (or any Deriv forex/crypto pair) using
RSI + MACD + EMA confluence. Only enters when all 3 indicators agree.

---

## Deploy to Railway (free, 5 minutes)

### Step 1 — Push to GitHub
1. Create a new repo on GitHub (e.g. `deriv-bot-server`)
2. Upload these two files: `bot.js` and `package.json`

### Step 2 — Deploy on Railway
1. Go to https://railway.app
2. Sign up with your GitHub account (free)
3. Click **New Project → Deploy from GitHub repo**
4. Select your `deriv-bot-server` repo
5. Railway detects Node.js automatically and deploys

### Step 3 — Set environment variables
In Railway dashboard → your project → **Variables** tab, add:

| Variable | Value | Required |
|---|---|---|
| DERIV_TOKEN | Your Deriv API token | YES |
| DERIV_APP_ID | 1089 (or your own) | YES |
| SYMBOL | frxEURUSD | YES |
| STAKE | 1 | YES |
| DURATION | 15 | YES |
| DURATION_UNIT | m | YES |
| STOP_LOSS | 5 | YES |
| TAKE_PROFIT | 10 | YES |
| MAX_TRADES | 10 | YES |
| TELEGRAM_TOKEN | Your Telegram bot token | optional |
| TELEGRAM_CHAT_ID | Your Telegram chat ID | optional |
| MARKET_FILTER | true | optional |

### Step 4 — Watch it run
Go to Railway → your project → **Logs** tab.
You will see the bot connecting, warming up, and placing trades live.

---

## Telegram alerts (recommended)

Get trade alerts directly on your phone.

1. Open Telegram → search `@BotFather`
2. Send `/newbot` → follow instructions → copy the token
3. Send a message to your new bot
4. Visit: `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates`
5. Copy the `chat.id` number from the response
6. Add both to Railway environment variables

You will get a message every time:
- Bot starts
- Trade is placed
- WIN or LOSS result
- Session ends (stop-loss / take-profit hit)

---

## Symbols available

| Symbol | Pair |
|---|---|
| frxEURUSD | EUR/USD |
| frxGBPUSD | GBP/USD |
| frxUSDJPY | USD/JPY |
| frxAUDUSD | AUD/USD |
| frxUSDCAD | USD/CAD |
| cryBTCUSD | BTC/USD |
| cryETHUSD | ETH/USD |

---

## Important

- Always test on **demo account** first (use demo token)
- Only switch to real money after 2 weeks of profitable demo results
- Never set stake above 2% of your account balance
