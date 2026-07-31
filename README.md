# SMM Telegram Bot v4.0 — Fixed & Updated

এই সংস্করণে পুরোনো `bot.js`, অসম্পূর্ণ menu handler, ভুল NagorikPay integration এবং payment/order race condition ঠিক করা হয়েছে।

## প্রধান fixes

- `getLang()` সব ব্যবহারের আগে সংজ্ঞায়িত; `/start`-এ আর `ReferenceError` হবে না।
- callback-এ `cq.message.from` (bot account) নয়, সঠিক `cq.from` user ব্যবহার করা হয়েছে।
- `/start`, Language, Currency, New Order, Track Order, Add Funds, Profile ও Support কাজ করে।
- category/service pagination যোগ করা হয়েছে; প্রথম ২৫টি service-এ আর সীমাবদ্ধ নয়।
- Confirm double-click থেকে duplicate order আটকানো হয়েছে।
- balance reserve/refund atomic করা হয়েছে এবং API ব্যর্থ হলে balance + total spent ফিরিয়ে দেয়।
- order status check, Completed notification এবং Canceled/Refunded/Partial refund যোগ করা হয়েছে।
- Telegram HTML escaping যোগ করে service name/link-এর কারণে parse error আটকানো হয়েছে।
- সব async Telegram handler-এ central error handling যোগ করা হয়েছে।
- পুরোনো database-এর জন্য automatic column migration যোগ করা হয়েছে।
- health endpoints: `/` এবং `/health`।
- PM2 config single instance করেছে—polling bot একাধিক instance-এ চলবে না।
- অব্যবহৃত Stripe dependency সরানো হয়েছে এবং package versions আপডেট করা হয়েছে।

### গুরুত্বপূর্ণ NagorikPay fixes

আগের কোডে ভুল base URL, ভুল endpoint, body-তে API key এবং ভুল `track_id` ব্যবহার করা ছিল। নতুন কোড official API format ব্যবহার করে:

- `POST https://secure-pay.nagorikpay.com/api/payment/create`
- `POST https://secure-pay.nagorikpay.com/api/payment/verify`
- header: `API-KEY`
- verify field: `transaction_id`

Official documentation: <https://nagorikpay.com/developers/docs>

Payment webhook-এর পাঠানো status সরাসরি বিশ্বাস করা হয় না। প্রতিবার NagorikPay verify API দিয়ে status, transaction ID, metadata এবং paid BDT amount মিলিয়ে দেখা হয়। একই payment একাধিকবার credit হওয়াও আটকানো হয়েছে।

## Requirements

- Node.js 20, 22 অথবা 24; **Node 22/24 recommended**
- npm
- Telegram bot token
- SMM panel API URL/key
- NagorikPay key + public HTTPS URL (শুধু automatic Add Funds-এর জন্য)

## Fresh installation

```bash
cp .env.example .env
# .env-এ নিজের values বসান
npm install
npm run check
npm start
```

PM2/VPS:

```bash
npm install
pm2 start ecosystem.config.js
pm2 save
pm2 logs smm-bot
```

## Existing installation update

1. আগে `smm_bot.db` এবং `.env` backup নিন।
2. পুরোনো process stop করুন।
3. নতুন `bot.js`, `package.json`, `package-lock.json`, `ecosystem.config.js` ও `README.md` upload/replace করুন।
4. নিজের পুরোনো `.env` এবং `smm_bot.db` রেখে দিন; `.env.example` শুধু sample।
5. app root-এ চালান:

```bash
npm install
npm run check
```

6. cPanel Node.js App বা PM2 restart করুন।
7. log-এ নিচের মতো message দেখুন:

```text
🌐 HTTP server listening on 0.0.0.0:PORT
✅ Bot running as @your_bot_username
```

> একই token দিয়ে local PC এবং server-এ bot একসাথে চালাবেন না। করলে Telegram `409 Conflict` দেবে।

## `.env` configuration

```dotenv
BOT_TOKEN=123456789:YOUR_BOT_TOKEN
API_URL=https://your-panel.example/api/v2
API_KEY=YOUR_PANEL_API_KEY

ADMIN_IDS=123456789,987654321
SUPPORT_LINK=https://t.me/your_support

INR_TO_BDT=1.35
INR_TO_USD=0.012

NAGORIKPAY_API_KEY=YOUR_NAGORIKPAY_APP_KEY
NAGORIKPAY_BASE_URL=https://secure-pay.nagorikpay.com
NAGORIKPAY_MIN_BDT=10
WEBHOOK_URL=https://bot.example.com

PORT=3000
HOST=0.0.0.0
NODE_ENV=production
```

### cPanel notes

- Application root: যে folder-এ `bot.js` আছে
- Startup file: `bot.js`
- Node version: 22 বা 24 recommended
- cPanel নিজে `PORT` দিলে সেটিই ব্যবহার করুন; আলাদা fixed port দিয়ে conflict তৈরি করবেন না।
- `WEBHOOK_URL` হবে Node app-এর public HTTPS base URL, শেষে slash ছাড়া।
- `https://your-domain/health` খুলে `{"ok":true,...}` আসতে হবে।

`NAGORIKPAY_API_KEY` অথবা `WEBHOOK_URL` না থাকলে নিরাপত্তার জন্য Add Funds disabled থাকবে; bot-এর order/profile/track feature চলবে।

## User commands

- `/start` — main menu
- `/balance` — BDT/USD balance
- `/cancel` — current conversation/action cancel
- `/help` — help

## Admin

`ADMIN_IDS`-এর user `/admin` পাঠালে admin panel পাবে:

- statistics
- SMM API balance
- add user balance
- set INR conversion rates
- broadcast
- transaction list
- category enable/disable
- pending payment check

Extra commands:

```text
/service SERVICE_ID on
/service SERVICE_ID off
/price SERVICE_ID RATE_INR
/price SERVICE_ID reset
/discount USER_ID PERCENT
```

Support message admin-এর কাছে এলে সেই message-এ Telegram Reply করলে উত্তর user-এর কাছে যাবে।

## Database and backups

- Default DB: `smm_bot.db`
- startup-এ পুরোনো DB schema automatically migrate হবে।
- update-এর আগে এবং নিয়মিত DB backup নিন।
- bot process-এর folder/database write permission থাকতে হবে।
- একই SQLite database-এ একাধিক bot instance চালাবেন না।

## Troubleshooting

### `ReferenceError: getLang is not defined`

Server এখনো পুরোনো `bot.js` চালাচ্ছে। নতুন file upload করার পর app সম্পূর্ণ restart করুন এবং cPanel Application root/Startup file ঠিক আছে কি না দেখুন।

### `401 Unauthorized`

`BOT_TOKEN` ভুল। BotFather থেকে token আবার copy করুন।

### `409 Conflict: terminated by other getUpdates`

একই bot অন্য PC/server/process-এ চলছে। অন্য process stop করে শুধু একটি instance রাখুন।

### `BOT_TOKEN, API_URL, API_KEY missing`

`.env` app root-এ নেই অথবা cPanel Environment Variables-এ values দেওয়া হয়নি।

### `EADDRINUSE`

একই port অন্য process ব্যবহার করছে। পুরোনো process stop করুন; cPanel-এর injected `PORT` ব্যবহার করুন।

### `better-sqlite3` install error

Node 22/24 নির্বাচন করে `npm install` আবার চালান। cPanel-এ build tools না থাকলে supported Node version ব্যবহার করা জরুরি।

### NagorikPay payment তৈরি হয় না

- `NAGORIKPAY_API_KEY` app key কি না দেখুন।
- base URL default রাখুন: `https://secure-pay.nagorikpay.com`
- `WEBHOOK_URL` public HTTPS এবং `/health` accessible কি না দেখুন।
- amount minimum BDT limit-এর ওপরে কি না দেখুন।

## Security

- `.env`, bot token, panel key বা NagorikPay key share/upload করবেন না।
- `.env` zip-এর মধ্যে দেবেন না।
- payment শুধু verify API-এর `COMPLETED` status এবং exact expected amount মিললে credit হয়।
- production-এ database ও `.env` নিয়মিত backup এবং restricted permissions-এ রাখুন।
