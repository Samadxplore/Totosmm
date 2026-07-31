'use strict';

require('dotenv').config({ quiet: true });

const TelegramBotPackage = require('node-telegram-bot-api');
const Database = require('better-sqlite3');
const axios = require('axios');
const express = require('express');
const crypto = require('crypto');
const path = require('path');

// node-telegram-bot-api 0.x exports the class directly; 1.x also exposes TelegramBot.
const TelegramBot =
  TelegramBotPackage.TelegramBot || TelegramBotPackage.default || TelegramBotPackage;

// -----------------------------------------------------------------------------
// Configuration
// -----------------------------------------------------------------------------

function env(name, fallback = '') {
  const value = process.env[name];
  return value == null || String(value).trim() === '' ? fallback : String(value).trim();
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const BOT_TOKEN = env('BOT_TOKEN');
const API_URL = env('API_URL');
const API_KEY = env('API_KEY');
const SUPPORT_LINK = env('SUPPORT_LINK', '');
const WEBHOOK_URL = env('WEBHOOK_URL', '').replace(/\/+$/, '');
const PORT = positiveInteger(env('PORT', '3000'), 3000);
const HOST = env('HOST', '0.0.0.0');
const DB_PATH = env('DB_PATH', path.join(__dirname, 'smm_bot.db'));
const HTTP_TIMEOUT_MS = positiveInteger(env('HTTP_TIMEOUT_MS', '20000'), 20000);
const ORDER_CHECK_INTERVAL_MS = positiveInteger(
  env('ORDER_CHECK_INTERVAL_MS', '300000'),
  300000
);
const PAYMENT_CHECK_INTERVAL_MS = positiveInteger(
  env('PAYMENT_CHECK_INTERVAL_MS', '180000'),
  180000
);
const NAGORIKPAY_KEY = env('NAGORIKPAY_API_KEY');
const NAGORIKPAY_BASE = env(
  'NAGORIKPAY_BASE_URL',
  'https://secure-pay.nagorikpay.com'
).replace(/\/+$/, '');
const NAGORIKPAY_MIN_BDT = positiveNumber(env('NAGORIKPAY_MIN_BDT', '10'), 10);
const ADMIN_IDS = [...new Set(
  env('ADMIN_IDS')
    .split(',')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isSafeInteger(value) && value > 0)
)];

const missingRequired = [
  ['BOT_TOKEN', BOT_TOKEN],
  ['API_URL', API_URL],
  ['API_KEY', API_KEY]
]
  .filter(([, value]) => !value)
  .map(([name]) => name);

if (missingRequired.length) {
  console.error(`❌ Missing required environment variable(s): ${missingRequired.join(', ')}`);
  process.exit(1);
}

try {
  new URL(API_URL);
} catch {
  console.error('❌ API_URL must be a valid absolute URL.');
  process.exit(1);
}

if (WEBHOOK_URL) {
  try {
    const parsed = new URL(WEBHOOK_URL);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid protocol');
  } catch {
    console.error('❌ WEBHOOK_URL must be a valid public HTTP/HTTPS URL.');
    process.exit(1);
  }
}

// -----------------------------------------------------------------------------
// Telegram and database setup
// -----------------------------------------------------------------------------

const bot = new TelegramBot(BOT_TOKEN, {
  polling: {
    interval: 300,
    autoStart: true,
    params: { timeout: 30, allowed_updates: ['message', 'callback_query'] }
  }
});

const db = new Database(DB_PATH, { timeout: 5000 });
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    lang TEXT,
    currency TEXT,
    balance_bdt REAL NOT NULL DEFAULT 0,
    balance_usd REAL NOT NULL DEFAULT 0,
    total_spent_bdt REAL NOT NULL DEFAULT 0,
    total_spent_usd REAL NOT NULL DEFAULT 0,
    discount REAL NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER,
    user_id INTEGER NOT NULL,
    service_id INTEGER,
    service_name TEXT,
    category TEXT,
    link TEXT,
    quantity INTEGER,
    charge_inr REAL,
    charge_user REAL,
    charge_currency TEXT,
    conversion_rate REAL,
    status TEXT DEFAULT 'Pending',
    refunded INTEGER NOT NULL DEFAULT 0,
    refund_amount REAL NOT NULL DEFAULT 0,
    last_checked_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    amount REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'BDT',
    gateway TEXT,
    txn_id TEXT,
    payment_url TEXT,
    gateway_amount REAL,
    status TEXT NOT NULL DEFAULT 'pending',
    credited_at DATETIME,
    updated_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS custom_prices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_id INTEGER,
    user_id INTEGER,
    custom_rate REAL,
    discount_percent REAL NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS offers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    discount_percent REAL,
    valid_until DATETIME,
    target_user_id INTEGER,
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS support_map (
    admin_id INTEGER NOT NULL DEFAULT 0,
    admin_msg_id INTEGER,
    user_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

function addColumnIfMissing(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

// Safe migrations for databases created by older bot versions.
[
  ['orders', 'refund_amount', 'REAL NOT NULL DEFAULT 0'],
  ['orders', 'last_checked_at', 'DATETIME'],
  ['transactions', 'payment_url', 'TEXT'],
  ['transactions', 'gateway_amount', 'REAL'],
  ['transactions', 'credited_at', 'DATETIME'],
  ['transactions', 'updated_at', 'DATETIME'],
  ['support_map', 'admin_id', 'INTEGER NOT NULL DEFAULT 0'],
  ['support_map', 'created_at', 'DATETIME']
].forEach(([table, column, definition]) => addColumnIfMissing(table, column, definition));

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
  CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(gateway, status);
  CREATE INDEX IF NOT EXISTS idx_transactions_provider_id ON transactions(txn_id);
  CREATE INDEX IF NOT EXISTS idx_support_reply ON support_map(admin_id, admin_msg_id);
`);

// -----------------------------------------------------------------------------
// General helpers
// -----------------------------------------------------------------------------

function errorMessage(error) {
  if (error?.response?.data) {
    const data = error.response.data;
    if (typeof data === 'string') return data.slice(0, 500);
    if (data.message) return String(data.message).slice(0, 500);
    if (data.error) return String(data.error).slice(0, 500);
  }
  return String(error?.message || error || 'Unknown error').slice(0, 500);
}

function logError(context, error) {
  console.error(`❌ ${context}:`, errorMessage(error));
  if (process.env.NODE_ENV !== 'production' && error?.stack) console.error(error.stack);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function truncate(value, maxLength) {
  const text = String(value ?? '');
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomToken(bytes = 5) {
  return crypto.randomBytes(bytes).toString('hex');
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch {
    return false;
  }
}

function normalizeCurrency(currency) {
  return String(currency || '').toUpperCase() === 'USD' ? 'USD' : 'BDT';
}

function formatNumber(value, digits = 2) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount.toFixed(digits) : (0).toFixed(digits);
}

function formatMoney(value, currency) {
  const amount = Number(value);
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  return normalizeCurrency(currency) === 'USD'
    ? `$${safeAmount.toFixed(2)}`
    : `৳${safeAmount.toFixed(2)}`;
}

function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

function setSetting(key, value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
    key,
    serialized
  );
}

function getConversionRates() {
  return {
    BDT: positiveNumber(getSetting('inr_to_bdt', env('INR_TO_BDT', '1.35')), 1.35),
    USD: positiveNumber(getSetting('inr_to_usd', env('INR_TO_USD', '0.012')), 0.012)
  };
}

function getUser(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

function ensureUser(from) {
  if (!from || !Number.isSafeInteger(Number(from.id))) {
    throw new Error('Telegram user information is missing');
  }

  db.prepare(`
    INSERT INTO users (id, username, first_name, lang, currency)
    VALUES (?, ?, ?, NULL, NULL)
    ON CONFLICT(id) DO UPDATE SET
      username = excluded.username,
      first_name = excluded.first_name
  `).run(
    Number(from.id),
    from.username || '',
    from.first_name || from.title || ''
  );

  return getUser(Number(from.id));
}

function isAdmin(id) {
  return ADMIN_IDS.includes(Number(id));
}

function getUserBalanceInfo(user) {
  const code = normalizeCurrency(user?.currency);
  return code === 'USD'
    ? { amount: Number(user?.balance_usd || 0), code: 'USD' }
    : { amount: Number(user?.balance_bdt || 0), code: 'BDT' };
}

function addBalance(userId, amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) throw new Error('Invalid balance amount');
  if (normalizeCurrency(currency) === 'USD') {
    db.prepare('UPDATE users SET balance_usd = balance_usd + ? WHERE id = ?').run(
      value,
      userId
    );
  } else {
    db.prepare('UPDATE users SET balance_bdt = balance_bdt + ? WHERE id = ?').run(
      value,
      userId
    );
  }
}

function reserveBalance(userId, amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return false;

  const result = normalizeCurrency(currency) === 'USD'
    ? db.prepare(`
        UPDATE users
        SET balance_usd = balance_usd - ?, total_spent_usd = total_spent_usd + ?
        WHERE id = ? AND balance_usd + 0.0000001 >= ?
      `).run(value, value, userId, value)
    : db.prepare(`
        UPDATE users
        SET balance_bdt = balance_bdt - ?, total_spent_bdt = total_spent_bdt + ?
        WHERE id = ? AND balance_bdt + 0.0000001 >= ?
      `).run(value, value, userId, value);

  return result.changes === 1;
}

function restoreBalance(userId, amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return;

  if (normalizeCurrency(currency) === 'USD') {
    db.prepare(`
      UPDATE users
      SET balance_usd = balance_usd + ?,
          total_spent_usd = MAX(0, total_spent_usd - ?)
      WHERE id = ?
    `).run(value, value, userId);
  } else {
    db.prepare(`
      UPDATE users
      SET balance_bdt = balance_bdt + ?,
          total_spent_bdt = MAX(0, total_spent_bdt - ?)
      WHERE id = ?
    `).run(value, value, userId);
  }
}

// -----------------------------------------------------------------------------
// Language and user interface
// -----------------------------------------------------------------------------

const T = {
  en: {
    select_lang: '🌐 Select language:',
    select_currency: '💱 Select currency:\n1 INR = $BDT_RATE$ BDT\n1 INR = $USD_RATE$ USD',
    currency_set: '✅ Currency changed to $CURR$.',
    welcome: '👋 Welcome, $NAME$!\n💰 Balance: $BALANCE$\n🌐 $LANG$ | 💱 $CURR$ | 🆔 $ID$',
    new_order: '🛒 New Order',
    track_order: '📦 Track Order',
    add_funds: '💰 Add Funds',
    profile: '👤 Profile',
    support: '🎧 Support',
    language: '🌐 Language',
    currency: '💱 Currency',
    ask_cat: '📂 Select a category ($CURR$):\n1 INR = $RATE$ $CURR$',
    ask_service: '🛠 Select a service in $CAT$:',
    ask_link: '🔗 Send the target link:',
    ask_qty: '🔢 Send quantity (minimum $MIN$, maximum $MAX$):',
    invalid_link: '❌ Send a valid http:// or https:// link.',
    invalid_qty: '❌ Quantity must be a whole number from $MIN$ to $MAX$.',
    insufficient: '❌ Insufficient balance. Need $NEED$; available $HAVE$.',
    confirm: '<b>Confirm order</b>\n\n$NAME$ [ID: $ID$]\n📂 $CAT$\n🔗 $LINK$\n🔢 $QTY$\n💰 Total: $TOTAL$',
    order_ok: '✅ Order #$OID$ placed successfully.\n💰 Charged: $CHARGE_USER$',
    order_cancelled: '❎ Order cancelled.',
    no_orders: '📭 You do not have any orders yet.',
    your_orders: '<b>📦 Your last 10 orders</b>',
    profile_msg: '<b>👤 Profile</b>\nID: $ID$\nName: $NAME$\nBDT balance: ৳$BDT$\nUSD balance: $$USD$\nTotal spent: ৳$SBDT$ / $$SUSD$',
    balance_msg: '💰 BDT: ৳$BDT$\n💰 USD: $$USD$\n\nSend the amount you want to add:',
    ask_gateway: '💳 Choose a payment gateway for $AMT$:',
    payment_created: '💳 Payment request created for $AMT$. Use the button below.',
    payment_verified: '✅ Payment verified. $AMT$ was added to your balance.',
    payment_pending: '⏳ Payment is not completed yet. If you have paid, return through the success page or send the transaction ID.',
    payment_unavailable: '❌ Automatic payment is not configured. Please contact support.',
    ask_transaction_id: 'Send the NagorikPay transaction ID shown on your receipt:',
    support_ask: '✍️ Send your support message.',
    support_sent: '✅ Your message was sent to the admin.',
    support_unavailable: '❌ Support is not configured. Please use the support link if available.',
    support_reply: '🎧 <b>Support reply</b>\n\n$MSG$',
    please_wait: '⏳ Please wait; your previous request is still processing.',
    expired: '⌛ This action expired. Please start again.',
    api_error: '❌ The panel API is temporarily unavailable. Please try again later.',
    generic_error: '❌ Something went wrong. Please try again.',
    cancelled: '✅ Current action cancelled.'
  },
  bn: {
    select_lang: '🌐 ভাষা নির্বাচন করুন:',
    select_currency: '💱 মুদ্রা নির্বাচন করুন:\n1 INR = $BDT_RATE$ BDT\n1 INR = $USD_RATE$ USD',
    currency_set: '✅ মুদ্রা $CURR$ করা হয়েছে।',
    welcome: '👋 স্বাগতম, $NAME$!\n💰 ব্যালেন্স: $BALANCE$\n🌐 $LANG$ | 💱 $CURR$ | 🆔 $ID$',
    new_order: '🛒 নতুন অর্ডার',
    track_order: '📦 ট্র্যাক অর্ডার',
    add_funds: '💰 ফান্ড যোগ',
    profile: '👤 প্রোফাইল',
    support: '🎧 সাপোর্ট',
    language: '🌐 ভাষা',
    currency: '💱 মুদ্রা',
    ask_cat: '📂 ক্যাটাগরি নির্বাচন করুন ($CURR$):\n1 INR = $RATE$ $CURR$',
    ask_service: '🛠 $CAT$ থেকে সার্ভিস নির্বাচন করুন:',
    ask_link: '🔗 টার্গেট লিংক পাঠান:',
    ask_qty: '🔢 পরিমাণ পাঠান (সর্বনিম্ন $MIN$, সর্বোচ্চ $MAX$):',
    invalid_link: '❌ সঠিক http:// অথবা https:// লিংক পাঠান।',
    invalid_qty: '❌ পরিমাণ $MIN$ থেকে $MAX$-এর মধ্যে পূর্ণসংখ্যা হতে হবে।',
    insufficient: '❌ ব্যালেন্স কম। প্রয়োজন $NEED$; আছে $HAVE$।',
    confirm: '<b>অর্ডার নিশ্চিত করুন</b>\n\n$NAME$ [ID: $ID$]\n📂 $CAT$\n🔗 $LINK$\n🔢 $QTY$\n💰 মোট: $TOTAL$',
    order_ok: '✅ অর্ডার #$OID$ সফল হয়েছে।\n💰 কাটা হয়েছে: $CHARGE_USER$',
    order_cancelled: '❎ অর্ডার বাতিল করা হয়েছে।',
    no_orders: '📭 এখনো কোনো অর্ডার নেই।',
    your_orders: '<b>📦 আপনার শেষ ১০টি অর্ডার</b>',
    profile_msg: '<b>👤 প্রোফাইল</b>\nID: $ID$\nনাম: $NAME$\nBDT ব্যালেন্স: ৳$BDT$\nUSD ব্যালেন্স: $$USD$\nমোট খরচ: ৳$SBDT$ / $$SUSD$',
    balance_msg: '💰 BDT: ৳$BDT$\n💰 USD: $$USD$\n\nযে পরিমাণ যোগ করবেন তা লিখুন:',
    ask_gateway: '💳 $AMT$-এর জন্য পেমেন্ট গেটওয়ে বেছে নিন:',
    payment_created: '💳 $AMT$-এর পেমেন্ট তৈরি হয়েছে। নিচের বাটন ব্যবহার করুন।',
    payment_verified: '✅ পেমেন্ট যাচাই হয়েছে। ব্যালেন্সে $AMT$ যোগ হয়েছে।',
    payment_pending: '⏳ পেমেন্ট এখনো সম্পন্ন হয়নি। পেমেন্ট করে success page-এ ফিরুন অথবা transaction ID পাঠান।',
    payment_unavailable: '❌ অটো পেমেন্ট কনফিগার করা নেই। সাপোর্টে যোগাযোগ করুন।',
    ask_transaction_id: 'রসিদে থাকা NagorikPay transaction ID পাঠান:',
    support_ask: '✍️ আপনার সাপোর্ট মেসেজ পাঠান।',
    support_sent: '✅ মেসেজ অ্যাডমিনের কাছে পাঠানো হয়েছে।',
    support_unavailable: '❌ সাপোর্ট কনফিগার করা নেই। সাপোর্ট লিংক থাকলে সেটি ব্যবহার করুন।',
    support_reply: '🎧 <b>সাপোর্টের উত্তর</b>\n\n$MSG$',
    please_wait: '⏳ অপেক্ষা করুন; আগের কাজটি এখনো চলছে।',
    expired: '⌛ এই অপশনের সময় শেষ। আবার শুরু করুন।',
    api_error: '❌ প্যানেল API এখন পাওয়া যাচ্ছে না। পরে চেষ্টা করুন।',
    generic_error: '❌ একটি সমস্যা হয়েছে। আবার চেষ্টা করুন।',
    cancelled: '✅ বর্তমান কাজ বাতিল হয়েছে।'
  }
};

function getLang(uid) {
  const lang = getUser(uid)?.lang;
  return lang === 'bn' ? 'bn' : 'en';
}

function tr(uid, key, variables = {}) {
  const lang = getLang(uid);
  let text = T[lang]?.[key] || T.en[key] || key;
  for (const [name, value] of Object.entries(variables)) {
    text = text.split(`$${name}$`).join(String(value));
  }
  return text;
}

function mainKeyboard(uid) {
  const labels = T[getLang(uid)] || T.en;
  return [
    [labels.new_order, labels.track_order],
    [labels.add_funds, labels.profile],
    [labels.support, labels.currency],
    [labels.language]
  ];
}

async function showLanguage(uid) {
  await bot.sendMessage(uid, tr(uid, 'select_lang'), {
    reply_markup: {
      inline_keyboard: [[
        { text: '🇧🇩 বাংলা', callback_data: 'lang_bn' },
        { text: '🇬🇧 English', callback_data: 'lang_en' }
      ]]
    }
  });
}

async function showCurrency(uid) {
  const rates = getConversionRates();
  await bot.sendMessage(
    uid,
    tr(uid, 'select_currency', {
      BDT_RATE: formatNumber(rates.BDT, 4).replace(/0+$/, '').replace(/\.$/, ''),
      USD_RATE: formatNumber(rates.USD, 6).replace(/0+$/, '').replace(/\.$/, '')
    }),
    {
      reply_markup: {
        inline_keyboard: [[
          { text: '🇧🇩 BDT (৳)', callback_data: 'curr_BDT' },
          { text: '🇺🇸 USD ($)', callback_data: 'curr_USD' }
        ]]
      }
    }
  );
}

async function showWelcome(uid) {
  const user = getUser(uid);
  if (!user?.lang) return showLanguage(uid);
  if (!user?.currency) return showCurrency(uid);

  const balance = getUserBalanceInfo(user);
  await bot.sendMessage(
    uid,
    tr(uid, 'welcome', {
      NAME: user.first_name || 'User',
      BALANCE: formatMoney(balance.amount, balance.code),
      LANG: user.lang === 'bn' ? 'বাংলা' : 'English',
      CURR: balance.code,
      ID: uid
    }),
    { reply_markup: { keyboard: mainKeyboard(uid), resize_keyboard: true } }
  );
}

// -----------------------------------------------------------------------------
// Temporary conversation state
// -----------------------------------------------------------------------------

const state = new Map();
const STATE_TTL_MS = 20 * 60 * 1000;

function setState(uid, value, ttl = STATE_TTL_MS) {
  state.set(Number(uid), { ...value, expiresAt: Date.now() + ttl });
}

function getState(uid) {
  const current = state.get(Number(uid));
  if (!current) return null;
  if (current.expiresAt <= Date.now()) {
    state.delete(Number(uid));
    return null;
  }
  return current;
}

function clearState(uid) {
  state.delete(Number(uid));
}

const stateCleanupTimer = setInterval(() => {
  for (const [uid, current] of state.entries()) {
    if (current.expiresAt <= Date.now()) state.delete(uid);
  }
}, 5 * 60 * 1000);
stateCleanupTimer.unref();

// -----------------------------------------------------------------------------
// SMM panel API and pricing
// -----------------------------------------------------------------------------

let serviceCache = { data: null, timestamp: 0 };
const SERVICE_CACHE_MS = 5 * 60 * 1000;

async function smmPost(parameters) {
  const body = new URLSearchParams({ key: API_KEY });
  for (const [key, value] of Object.entries(parameters)) {
    if (value !== undefined && value !== null) body.set(key, String(value));
  }

  const response = await axios.post(API_URL, body.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: HTTP_TIMEOUT_MS,
    maxContentLength: 10 * 1024 * 1024
  });
  return response.data;
}

async function getServices(force = false) {
  if (
    !force &&
    serviceCache.data &&
    Date.now() - serviceCache.timestamp < SERVICE_CACHE_MS
  ) {
    return serviceCache.data;
  }

  const data = await smmPost({ action: 'services' });
  if (!Array.isArray(data)) {
    throw new Error(data?.error || 'Panel returned an invalid services response');
  }

  const services = data.filter((service) =>
    service && service.service != null && service.category && service.name
  );
  serviceCache = { data: services, timestamp: Date.now() };
  return services;
}

function getCategories(services) {
  return [...new Set(services.map((service) => String(service.category)))];
}

function isCategoryEnabled(category) {
  const enabled = getSetting('enabled_categories', null);
  return !Array.isArray(enabled) || enabled.includes(category);
}

function isServiceEnabled(serviceId) {
  const disabled = getSetting('disabled_services', []);
  return !Array.isArray(disabled) || !disabled.map(String).includes(String(serviceId));
}

function getEffectiveRate(service, userId) {
  const user = getUser(userId);
  let rateINR = Number(service.rate);
  if (!Number.isFinite(rateINR) || rateINR < 0) throw new Error('Invalid service rate');

  const customForUser = db.prepare(`
    SELECT * FROM custom_prices
    WHERE service_id = ? AND user_id = ? AND active = 1
    ORDER BY id DESC LIMIT 1
  `).get(service.service, userId);

  const customGlobal = customForUser ? null : db.prepare(`
    SELECT * FROM custom_prices
    WHERE service_id = ? AND user_id IS NULL AND active = 1
    ORDER BY id DESC LIMIT 1
  `).get(service.service);

  const customRate = Number(customForUser?.custom_rate ?? customGlobal?.custom_rate);
  if (Number.isFinite(customRate) && customRate >= 0) rateINR = customRate;

  let discount = Number(user?.discount || 0);
  if (!Number.isFinite(discount)) discount = 0;

  const offers = db.prepare(`
    SELECT * FROM offers
    WHERE active = 1
      AND (target_user_id IS NULL OR target_user_id = ?)
      AND (valid_until IS NULL OR valid_until > datetime('now'))
  `).all(userId);

  for (const offer of offers) {
    const offerDiscount = Number(offer.discount_percent);
    if (Number.isFinite(offerDiscount)) discount = Math.max(discount, offerDiscount);
  }

  discount = Math.min(100, Math.max(0, discount));
  rateINR *= 1 - discount / 100;

  const rates = getConversionRates();
  const currency = normalizeCurrency(user?.currency);
  const conversionRate = rates[currency];

  return {
    rateINR,
    rateUser: rateINR * conversionRate,
    discount,
    conversionRate,
    currency
  };
}

const LIST_PAGE_SIZE = 8;

async function showCategories(uid, page = 0) {
  const services = await getServices();
  const allCategories = getCategories(services);
  const visible = allCategories
    .map((category, index) => ({ category, index }))
    .filter(({ category }) => isCategoryEnabled(category));

  if (!visible.length) throw new Error('No enabled categories');
  const maxPage = Math.max(0, Math.ceil(visible.length / LIST_PAGE_SIZE) - 1);
  const safePage = Math.min(Math.max(0, page), maxPage);
  const slice = visible.slice(
    safePage * LIST_PAGE_SIZE,
    (safePage + 1) * LIST_PAGE_SIZE
  );

  const keyboard = slice.map(({ category, index }) => [{
    text: truncate(category, 55),
    callback_data: `cat_${index}_0`
  }]);

  const navigation = [];
  if (safePage > 0) navigation.push({ text: '⬅️', callback_data: `cats_${safePage - 1}` });
  navigation.push({ text: `${safePage + 1}/${maxPage + 1}`, callback_data: 'noop' });
  if (safePage < maxPage) navigation.push({ text: '➡️', callback_data: `cats_${safePage + 1}` });
  keyboard.push(navigation);

  const user = getUser(uid);
  const rates = getConversionRates();
  await bot.sendMessage(
    uid,
    tr(uid, 'ask_cat', {
      CURR: normalizeCurrency(user?.currency),
      RATE: rates[normalizeCurrency(user?.currency)]
    }),
    { reply_markup: { inline_keyboard: keyboard } }
  );
}

async function showServices(uid, categoryIndex, page = 0) {
  const services = await getServices();
  const categories = getCategories(services);
  const category = categories[categoryIndex];
  if (!category || !isCategoryEnabled(category)) throw new Error('Category not found');

  const visible = services.filter(
    (service) => service.category === category && isServiceEnabled(service.service)
  );
  if (!visible.length) throw new Error('No enabled services in this category');

  const maxPage = Math.max(0, Math.ceil(visible.length / LIST_PAGE_SIZE) - 1);
  const safePage = Math.min(Math.max(0, page), maxPage);
  const slice = visible.slice(
    safePage * LIST_PAGE_SIZE,
    (safePage + 1) * LIST_PAGE_SIZE
  );

  const keyboard = slice.map((service) => {
    const effective = getEffectiveRate(service, uid);
    return [{
      text: truncate(
        `${service.service} · ${service.name} · ${formatMoney(effective.rateUser, effective.currency)}/1k`,
        60
      ),
      callback_data: `svc_${service.service}`
    }];
  });

  const navigation = [];
  if (safePage > 0) {
    navigation.push({ text: '⬅️', callback_data: `cat_${categoryIndex}_${safePage - 1}` });
  }
  navigation.push({ text: `${safePage + 1}/${maxPage + 1}`, callback_data: 'noop' });
  if (safePage < maxPage) {
    navigation.push({ text: '➡️', callback_data: `cat_${categoryIndex}_${safePage + 1}` });
  }
  keyboard.push(navigation);
  keyboard.push([{ text: '↩️ Categories', callback_data: 'cats_0' }]);

  await bot.sendMessage(
    uid,
    tr(uid, 'ask_service', { CAT: category }),
    { reply_markup: { inline_keyboard: keyboard } }
  );
}

// -----------------------------------------------------------------------------
// Order status and refunds
// -----------------------------------------------------------------------------

function normalizedOrderStatus(value) {
  const text = String(value || 'Pending').trim();
  const lower = text.toLowerCase();
  const known = {
    pending: 'Pending',
    processing: 'Processing',
    'in progress': 'In progress',
    inprogress: 'In progress',
    completed: 'Completed',
    complete: 'Completed',
    partial: 'Partial',
    canceled: 'Canceled',
    cancelled: 'Canceled',
    refunded: 'Refunded',
    error: 'Error'
  };
  return known[lower] || truncate(text, 50);
}

function desiredRefundForStatus(order, statusData, status) {
  const charge = Number(order.charge_user || 0);
  if (!Number.isFinite(charge) || charge <= 0) return 0;

  if (['Canceled', 'Refunded'].includes(status)) return charge;
  if (status !== 'Partial') return Number(order.refund_amount || 0);

  const quantity = Number(order.quantity);
  const remains = Number(statusData.remains);
  if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(remains)) {
    return Number(order.refund_amount || 0);
  }
  return Math.min(charge, Math.max(0, charge * remains / quantity));
}

const applyOrderResult = db.transaction((localOrderId, status, desiredRefund) => {
  const current = db.prepare('SELECT * FROM orders WHERE id = ?').get(localOrderId);
  if (!current) throw new Error('Order not found');

  const alreadyRefunded = Number(current.refund_amount || 0);
  const targetRefund = Math.min(
    Number(current.charge_user || 0),
    Math.max(alreadyRefunded, Number(desiredRefund || 0))
  );
  const difference = Math.max(0, targetRefund - alreadyRefunded);

  if (difference > 0) {
    restoreBalance(current.user_id, difference, current.charge_currency);
  }

  db.prepare(`
    UPDATE orders
    SET status = ?, refund_amount = ?, refunded = ?, last_checked_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    status,
    targetRefund,
    targetRefund > 0 ? 1 : 0,
    localOrderId
  );

  return { previousStatus: current.status, difference, targetRefund };
});

async function refreshOrder(order) {
  const response = await smmPost({ action: 'status', order: order.order_id });
  if (!response || typeof response !== 'object' || response.error) {
    throw new Error(response?.error || 'Invalid order status response');
  }

  const status = normalizedOrderStatus(response.status);
  const desiredRefund = desiredRefundForStatus(order, response, status);
  const result = applyOrderResult(order.id, status, desiredRefund);
  return { ...result, status, response };
}

async function showOrders(uid) {
  const orders = db.prepare(`
    SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 10
  `).all(uid);
  if (!orders.length) return bot.sendMessage(uid, tr(uid, 'no_orders'));

  const lines = [tr(uid, 'your_orders')];
  for (const order of orders) {
    lines.push(
      `\n<b>#${escapeHtml(order.order_id)}</b> · ${escapeHtml(order.status)}` +
      `\n${escapeHtml(truncate(order.service_name, 50))}` +
      `\n${escapeHtml(formatMoney(order.charge_user, order.charge_currency))}`
    );
  }

  const keyboard = orders.map((order) => [{
    text: `🔄 #${order.order_id} · ${truncate(order.status, 20)}`,
    callback_data: `order_status_${order.id}`
  }]);

  return bot.sendMessage(uid, lines.join('\n'), {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard }
  });
}

let orderCheckRunning = false;
async function checkPendingOrders() {
  if (orderCheckRunning) return;
  orderCheckRunning = true;
  try {
    const orders = db.prepare(`
      SELECT * FROM orders
      WHERE lower(status) NOT IN ('completed', 'canceled', 'cancelled', 'refunded', 'partial')
      ORDER BY id ASC LIMIT 100
    `).all();

    for (const order of orders) {
      try {
        const result = await refreshOrder(order);
        if (result.difference > 0) {
          await bot.sendMessage(
            order.user_id,
            `💸 Order #${order.order_id}: ${formatMoney(result.difference, order.charge_currency)} refunded (${result.status}).`
          ).catch(() => {});
        } else if (
          result.status === 'Completed' &&
          normalizedOrderStatus(result.previousStatus) !== 'Completed'
        ) {
          await bot.sendMessage(order.user_id, `✅ Order #${order.order_id} completed.`).catch(() => {});
        }
      } catch (error) {
        logError(`Auto-check order ${order.order_id}`, error);
      }
    }
  } finally {
    orderCheckRunning = false;
  }
}

const orderCheckTimer = setInterval(checkPendingOrders, ORDER_CHECK_INTERVAL_MS);
orderCheckTimer.unref();

// -----------------------------------------------------------------------------
// NagorikPay integration
// Official API: API-KEY header + /api/payment/create and /api/payment/verify
// -----------------------------------------------------------------------------

function nagorikEndpoint(action) {
  if (/\/api\/payment$/i.test(NAGORIKPAY_BASE)) return `${NAGORIKPAY_BASE}/${action}`;
  return `${NAGORIKPAY_BASE}/api/payment/${action}`;
}

function amountToGatewayBdt(amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) throw new Error('Invalid payment amount');
  const rates = getConversionRates();
  const bdt = normalizeCurrency(currency) === 'USD'
    ? value * rates.BDT / rates.USD
    : value;
  return Number(bdt.toFixed(2));
}

function providerTransactionId(data) {
  return String(
    data?.transaction_id || data?.transactionId || data?.track_id || data?.trackId || ''
  ).trim();
}

function parseMetadata(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function metadataLocalTransactionId(verified) {
  const metadata = parseMetadata(verified?.metadata ?? verified?.meta_data);
  const value = Number(
    metadata.local_txn_id ?? metadata.localTransactionId ?? metadata.transaction_local_id
  );
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function isCompletedPayment(verified) {
  return String(verified?.status || '').toUpperCase() === 'COMPLETED';
}

async function createNagorikPayPayment(localTransaction, user) {
  if (!NAGORIKPAY_KEY) throw new Error('NAGORIKPAY_API_KEY is missing');
  if (!WEBHOOK_URL) throw new Error('WEBHOOK_URL is required for automatic payments');

  const gatewayAmount = Number(localTransaction.gateway_amount);
  if (gatewayAmount < NAGORIKPAY_MIN_BDT) {
    throw new Error(`Minimum NagorikPay amount is ${NAGORIKPAY_MIN_BDT} BDT`);
  }

  const payload = {
    cus_name: user.first_name || `Telegram User ${user.id}`,
    cus_email: `telegram-${user.id}@example.com`,
    amount: String(gatewayAmount),
    success_url: `${WEBHOOK_URL}/payment/success/${localTransaction.id}`,
    cancel_url: `${WEBHOOK_URL}/payment/cancel/${localTransaction.id}`,
    webhook_url: `${WEBHOOK_URL}/webhook/nagorikpay`,
    metadata: {
      local_txn_id: String(localTransaction.id),
      telegram_user_id: String(user.id)
    }
  };

  const response = await axios.post(nagorikEndpoint('create'), payload, {
    headers: {
      'API-KEY': NAGORIKPAY_KEY,
      'Content-Type': 'application/json'
    },
    timeout: HTTP_TIMEOUT_MS
  });

  const data = response.data;
  if (!data || data.status === false || !isHttpUrl(data.payment_url)) {
    throw new Error(data?.message || 'NagorikPay did not return a payment URL');
  }

  return {
    paymentUrl: data.payment_url,
    providerTxnId: providerTransactionId(data) || null
  };
}

async function verifyNagorikPayment(transactionId) {
  if (!NAGORIKPAY_KEY) throw new Error('NAGORIKPAY_API_KEY is missing');
  const cleanId = String(transactionId || '').trim();
  if (!cleanId || cleanId.length > 200) throw new Error('Invalid transaction ID');

  const response = await axios.post(
    nagorikEndpoint('verify'),
    { transaction_id: cleanId },
    {
      headers: {
        'API-KEY': NAGORIKPAY_KEY,
        'Content-Type': 'application/json'
      },
      timeout: HTTP_TIMEOUT_MS
    }
  );
  return response.data;
}

function resolveLocalPayment(verified, providerId, expectedLocalId = null) {
  const cleanProviderId = String(providerId || '').trim();
  let transaction = cleanProviderId
    ? db.prepare(`
        SELECT * FROM transactions
        WHERE gateway = 'nagorikpay' AND txn_id = ?
        ORDER BY id DESC LIMIT 1
      `).get(cleanProviderId)
    : null;

  const metadataId = metadataLocalTransactionId(verified);
  if (expectedLocalId && metadataId && Number(expectedLocalId) !== metadataId) {
    throw new Error('Payment metadata does not match this transaction');
  }

  if (!transaction && metadataId) {
    transaction = db.prepare(`
      SELECT * FROM transactions WHERE id = ? AND gateway = 'nagorikpay'
    `).get(metadataId);
  }

  if (!transaction) throw new Error('Matching local transaction was not found');
  if (metadataId && Number(transaction.id) !== metadataId) {
    throw new Error('Payment metadata points to a different transaction');
  }
  if (expectedLocalId && Number(transaction.id) !== Number(expectedLocalId)) {
    throw new Error('Payment does not belong to this transaction');
  }
  if (transaction.txn_id && transaction.txn_id !== cleanProviderId) {
    throw new Error('Provider transaction ID mismatch');
  }

  return transaction;
}

const creditPaymentAtomically = db.transaction((localId, providerId) => {
  const transaction = db.prepare('SELECT * FROM transactions WHERE id = ?').get(localId);
  if (!transaction) throw new Error('Transaction not found');
  if (transaction.status === 'completed') return { credited: false, transaction };

  const duplicate = db.prepare(`
    SELECT id FROM transactions
    WHERE gateway = 'nagorikpay' AND txn_id = ? AND status = 'completed' AND id <> ?
    LIMIT 1
  `).get(providerId, localId);
  if (duplicate) throw new Error('This provider transaction was already credited');

  const changed = db.prepare(`
    UPDATE transactions
    SET status = 'completed', txn_id = ?, credited_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status <> 'completed'
  `).run(providerId, localId);

  if (changed.changes !== 1) {
    return { credited: false, transaction: db.prepare('SELECT * FROM transactions WHERE id = ?').get(localId) };
  }

  addBalance(transaction.user_id, transaction.amount, transaction.currency);
  return {
    credited: true,
    transaction: db.prepare('SELECT * FROM transactions WHERE id = ?').get(localId)
  };
});

async function verifyAndCreditPayment(providerId, expectedLocalId = null) {
  const verified = await verifyNagorikPayment(providerId);
  if (!isCompletedPayment(verified)) {
    return { completed: false, verified };
  }

  const verifiedProviderId = providerTransactionId(verified) || String(providerId).trim();
  if (providerTransactionId(verified) && providerTransactionId(verified) !== String(providerId).trim()) {
    throw new Error('NagorikPay returned a different transaction ID');
  }

  const transaction = resolveLocalPayment(verified, verifiedProviderId, expectedLocalId);
  const paidBdt = Number(verified.amount);
  const expectedBdt = Number(transaction.gateway_amount);
  if (!Number.isFinite(paidBdt) || !Number.isFinite(expectedBdt)) {
    throw new Error('Payment amount could not be verified');
  }
  if (Math.abs(paidBdt - expectedBdt) > 0.02) {
    throw new Error(`Payment amount mismatch (expected ${expectedBdt} BDT)`);
  }

  const result = creditPaymentAtomically(transaction.id, verifiedProviderId);
  return { completed: true, verified, ...result };
}

async function createPaymentTransaction(uid, amount, currency) {
  const gatewayAmount = amountToGatewayBdt(amount, currency);
  const insert = db.prepare(`
    INSERT INTO transactions
      (user_id, amount, currency, gateway, txn_id, gateway_amount, status, updated_at)
    VALUES (?, ?, ?, 'nagorikpay', NULL, ?, 'creating', CURRENT_TIMESTAMP)
  `).run(uid, amount, normalizeCurrency(currency), gatewayAmount);

  const localId = Number(insert.lastInsertRowid);
  const transaction = db.prepare('SELECT * FROM transactions WHERE id = ?').get(localId);
  try {
    const payment = await createNagorikPayPayment(transaction, getUser(uid));
    db.prepare(`
      UPDATE transactions
      SET payment_url = ?, txn_id = ?, status = 'pending', updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(payment.paymentUrl, payment.providerTxnId, localId);
    return db.prepare('SELECT * FROM transactions WHERE id = ?').get(localId);
  } catch (error) {
    db.prepare(`
      UPDATE transactions SET status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(localId);
    throw error;
  }
}

async function notifyPaymentCredited(result) {
  if (!result?.completed || !result?.transaction || !result.credited) return;
  const transaction = result.transaction;
  await bot.sendMessage(
    transaction.user_id,
    tr(transaction.user_id, 'payment_verified', {
      AMT: formatMoney(transaction.amount, transaction.currency)
    })
  ).catch(() => {});
}

let paymentCheckRunning = false;
async function checkPendingPayments() {
  if (!NAGORIKPAY_KEY || paymentCheckRunning) return;
  paymentCheckRunning = true;
  try {
    const pending = db.prepare(`
      SELECT * FROM transactions
      WHERE gateway = 'nagorikpay' AND status = 'pending'
        AND txn_id IS NOT NULL AND txn_id <> ''
      ORDER BY id ASC LIMIT 100
    `).all();

    for (const transaction of pending) {
      try {
        const result = await verifyAndCreditPayment(transaction.txn_id, transaction.id);
        await notifyPaymentCredited(result);
      } catch (error) {
        logError(`Auto-check payment ${transaction.id}`, error);
      }
    }
  } finally {
    paymentCheckRunning = false;
  }
}

const paymentCheckTimer = setInterval(checkPendingPayments, PAYMENT_CHECK_INTERVAL_MS);
paymentCheckTimer.unref();

// -----------------------------------------------------------------------------
// Express health, success/cancel, and payment webhook endpoints
// -----------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'SMM Telegram Bot', time: new Date().toISOString() });
});

app.get('/health', (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({ ok: true, database: 'ok', uptime: Math.round(process.uptime()) });
  } catch {
    res.status(503).json({ ok: false, database: 'error' });
  }
});

app.post('/webhook/nagorikpay', async (req, res) => {
  const transactionId = providerTransactionId(req.body);
  if (!transactionId) return res.status(400).send('missing transaction_id');

  try {
    // Never trust a status supplied to the webhook; verify directly with NagorikPay.
    const result = await verifyAndCreditPayment(transactionId);
    if (!result.completed) return res.status(202).send('pending');
    await notifyPaymentCredited(result);
    return res.send('ok');
  } catch (error) {
    logError('NagorikPay webhook', error);
    return res.status(400).send('verification failed');
  }
});

async function paymentSuccessHandler(req, res) {
  const transactionId = providerTransactionId(req.query);
  const localId = Number(req.params.localId || 0) || null;
  if (!transactionId) {
    return res.status(202).send('Payment received. Verification is pending; return to Telegram.');
  }

  try {
    const result = await verifyAndCreditPayment(transactionId, localId);
    if (!result.completed) return res.status(202).send('Payment is still pending. Return to Telegram.');
    await notifyPaymentCredited(result);
    return res.send('Payment verified successfully. You can return to Telegram.');
  } catch (error) {
    logError('NagorikPay success return', error);
    return res.status(400).send('Payment verification failed. Contact support with your transaction ID.');
  }
}

app.get('/payment/success', paymentSuccessHandler);
app.get('/payment/success/:localId', paymentSuccessHandler);
app.get('/payment/cancel', (req, res) => res.send('Payment cancelled. You can return to Telegram.'));
app.get('/payment/cancel/:localId', (req, res) => {
  const localId = Number(req.params.localId);
  if (Number.isSafeInteger(localId) && localId > 0) {
    db.prepare(`
      UPDATE transactions SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status IN ('creating', 'pending')
    `).run(localId);
  }
  res.send('Payment cancelled. You can return to Telegram.');
});

app.use((error, req, res, next) => {
  logError('HTTP server', error);
  if (res.headersSent) return next(error);
  return res.status(500).json({ ok: false, error: 'Internal server error' });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`🌐 HTTP server listening on ${HOST}:${PORT}`);
});
server.on('error', (error) => {
  logError('HTTP listen error', error);
  // The public server is required for health checks and safe payment callbacks.
  setImmediate(() => process.exit(1));
});

// -----------------------------------------------------------------------------
// Admin tools
// -----------------------------------------------------------------------------

function adminKeyboard() {
  return [
    [
      { text: '📊 Statistics', callback_data: 'admin_stats' },
      { text: '💳 API Balance', callback_data: 'admin_api_balance' }
    ],
    [
      { text: '➕ Add Balance', callback_data: 'admin_add_balance' },
      { text: '💱 Set Rates', callback_data: 'admin_set_rates' }
    ],
    [
      { text: '📣 Broadcast', callback_data: 'admin_broadcast' },
      { text: '🧾 Transactions', callback_data: 'admin_transactions' }
    ],
    [
      { text: '📂 Categories', callback_data: 'admin_cats_0' },
      { text: '🔄 Check Payments', callback_data: 'admin_check_payments' }
    ]
  ];
}

async function showAdmin(uid) {
  const rates = getConversionRates();
  await bot.sendMessage(
    uid,
    `<b>👑 Admin Panel</b>\n\n1 INR = ${rates.BDT} BDT\n1 INR = ${rates.USD} USD`,
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: adminKeyboard() } }
  );
}

async function showAdminCategories(uid, page = 0) {
  const services = await getServices();
  const categories = getCategories(services);
  const configured = getSetting('enabled_categories', null);
  const enabled = Array.isArray(configured) ? configured : categories;
  const maxPage = Math.max(0, Math.ceil(categories.length / LIST_PAGE_SIZE) - 1);
  const safePage = Math.min(Math.max(0, page), maxPage);
  const slice = categories
    .map((category, index) => ({ category, index }))
    .slice(safePage * LIST_PAGE_SIZE, (safePage + 1) * LIST_PAGE_SIZE);

  const keyboard = slice.map(({ category, index }) => [{
    text: `${enabled.includes(category) ? '✅' : '❌'} ${truncate(category, 50)}`,
    callback_data: `admin_cat_${index}_${safePage}`
  }]);
  const nav = [];
  if (safePage > 0) nav.push({ text: '⬅️', callback_data: `admin_cats_${safePage - 1}` });
  nav.push({ text: `${safePage + 1}/${maxPage + 1}`, callback_data: 'noop' });
  if (safePage < maxPage) nav.push({ text: '➡️', callback_data: `admin_cats_${safePage + 1}` });
  keyboard.push(nav);
  keyboard.push([{ text: '↩️ Admin', callback_data: 'admin_home' }]);

  await bot.sendMessage(uid, '📂 Toggle categories:', {
    reply_markup: { inline_keyboard: keyboard }
  });
}

async function sendAdminStatistics(uid) {
  const users = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  const orders = db.prepare('SELECT COUNT(*) AS count FROM orders').get().count;
  const completed = db.prepare(`
    SELECT COUNT(*) AS count FROM orders WHERE lower(status) = 'completed'
  `).get().count;
  const revenue = db.prepare(`
    SELECT COALESCE(SUM(total_spent_bdt), 0) AS bdt,
           COALESCE(SUM(total_spent_usd), 0) AS usd FROM users
  `).get();
  await bot.sendMessage(
    uid,
    `<b>📊 Statistics</b>\nUsers: ${users}\nOrders: ${orders}\nCompleted: ${completed}` +
    `\nNet spent: ৳${formatNumber(revenue.bdt)} / $${formatNumber(revenue.usd)}`,
    { parse_mode: 'HTML' }
  );
}

async function sendAdminTransactions(uid) {
  const transactions = db.prepare(`
    SELECT * FROM transactions ORDER BY id DESC LIMIT 15
  `).all();
  if (!transactions.length) return bot.sendMessage(uid, 'No transactions.');

  const lines = ['<b>🧾 Last 15 transactions</b>'];
  for (const transaction of transactions) {
    lines.push(
      `\n#${transaction.id} · user ${transaction.user_id}` +
      `\n${escapeHtml(formatMoney(transaction.amount, transaction.currency))}` +
      ` · ${escapeHtml(transaction.gateway || '-')}` +
      ` · ${escapeHtml(transaction.status)}`
    );
  }
  return bot.sendMessage(uid, lines.join('\n'), { parse_mode: 'HTML' });
}

async function handleAdminCallback(uid, data) {
  if (!isAdmin(uid)) return false;
  if (data === 'admin_home') {
    await showAdmin(uid);
    return true;
  }
  if (data === 'admin_stats') {
    await sendAdminStatistics(uid);
    return true;
  }
  if (data === 'admin_api_balance') {
    const response = await smmPost({ action: 'balance' });
    if (response?.error) throw new Error(response.error);
    await bot.sendMessage(
      uid,
      `💳 Panel balance: ${response?.balance ?? 'N/A'} ${response?.currency || ''}`
    );
    return true;
  }
  if (data === 'admin_add_balance') {
    setState(uid, { step: 'admin_add_balance' });
    await bot.sendMessage(uid, 'Send: user_id amount currency\nExample: 123456789 500 BDT');
    return true;
  }
  if (data === 'admin_set_rates') {
    setState(uid, { step: 'admin_set_rates' });
    await bot.sendMessage(uid, 'Send: INR_TO_BDT INR_TO_USD\nExample: 1.35 0.012');
    return true;
  }
  if (data === 'admin_broadcast') {
    setState(uid, { step: 'admin_broadcast' }, 30 * 60 * 1000);
    await bot.sendMessage(uid, 'Send the plain-text broadcast message. Use /cancel to stop.');
    return true;
  }
  if (data === 'admin_transactions') {
    await sendAdminTransactions(uid);
    return true;
  }
  if (data === 'admin_check_payments') {
    await bot.sendMessage(uid, '🔄 Checking known pending payments…');
    await checkPendingPayments();
    await bot.sendMessage(uid, '✅ Payment check finished.');
    return true;
  }

  let match = data.match(/^admin_cats_(\d+)$/);
  if (match) {
    await showAdminCategories(uid, Number(match[1]));
    return true;
  }

  match = data.match(/^admin_cat_(\d+)_(\d+)$/);
  if (match) {
    const index = Number(match[1]);
    const page = Number(match[2]);
    const categories = getCategories(await getServices());
    const category = categories[index];
    if (!category) throw new Error('Category not found');
    const current = getSetting('enabled_categories', null);
    const enabled = new Set(Array.isArray(current) ? current : categories);
    if (enabled.has(category)) enabled.delete(category);
    else enabled.add(category);
    setSetting('enabled_categories', categories.filter((item) => enabled.has(item)));
    await bot.sendMessage(uid, `${enabled.has(category) ? '✅ Enabled' : '❌ Disabled'}: ${category}`);
    await showAdminCategories(uid, page);
    return true;
  }

  return false;
}

async function handleAdminState(msg, current) {
  const uid = msg.from.id;
  const text = msg.text.trim();

  if (current.step === 'admin_add_balance') {
    const match = text.match(/^(\d+)\s+(\d+(?:\.\d+)?)\s+(BDT|USD)$/i);
    if (!match) {
      await bot.sendMessage(uid, 'Invalid format. Example: 123456789 500 BDT');
      return true;
    }
    const userId = Number(match[1]);
    const amount = Number(match[2]);
    const currency = normalizeCurrency(match[3]);
    if (!Number.isSafeInteger(userId) || userId <= 0 || amount <= 0 || amount > 100000000) {
      await bot.sendMessage(uid, 'Invalid user ID or amount.');
      return true;
    }

    if (!getUser(userId)) {
      db.prepare(`
        INSERT INTO users (id, username, first_name, lang, currency)
        VALUES (?, '', '', 'en', ?)
      `).run(userId, currency);
    }
    const adminTxnId = `admin-${Date.now()}-${randomToken(3)}`;
    db.transaction(() => {
      addBalance(userId, amount, currency);
      db.prepare(`
        INSERT INTO transactions
          (user_id, amount, currency, gateway, txn_id, gateway_amount, status, credited_at, updated_at)
        VALUES (?, ?, ?, 'admin', ?, ?, 'completed', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `).run(userId, amount, currency, adminTxnId, amount);
    })();

    clearState(uid);
    await bot.sendMessage(uid, `✅ Added ${formatMoney(amount, currency)} to ${userId}.`);
    await bot.sendMessage(userId, `✅ Admin added ${formatMoney(amount, currency)} to your balance.`).catch(() => {});
    return true;
  }

  if (current.step === 'admin_set_rates') {
    const match = text.match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)$/);
    if (!match) {
      await bot.sendMessage(uid, 'Invalid format. Example: 1.35 0.012');
      return true;
    }
    const bdt = Number(match[1]);
    const usd = Number(match[2]);
    if (bdt <= 0 || usd <= 0 || bdt > 1000 || usd > 100) {
      await bot.sendMessage(uid, 'Rates must be positive and within a sensible range.');
      return true;
    }
    setSetting('inr_to_bdt', bdt);
    setSetting('inr_to_usd', usd);
    clearState(uid);
    await bot.sendMessage(uid, `✅ Rates updated: 1 INR = ${bdt} BDT / ${usd} USD`);
    return true;
  }

  if (current.step === 'admin_broadcast') {
    if (text.length > 4000) {
      await bot.sendMessage(uid, 'Message is too long (maximum 4000 characters).');
      return true;
    }
    clearState(uid);
    const users = db.prepare('SELECT id FROM users ORDER BY id').all();
    let sent = 0;
    let failed = 0;
    await bot.sendMessage(uid, `📣 Broadcasting to ${users.length} users…`);
    for (const user of users) {
      try {
        await bot.sendMessage(user.id, text);
        sent += 1;
      } catch {
        failed += 1;
      }
      await sleep(40);
    }
    await bot.sendMessage(uid, `✅ Broadcast finished. Sent: ${sent}; failed: ${failed}.`);
    return true;
  }

  return false;
}

// -----------------------------------------------------------------------------
// Telegram command handlers
// -----------------------------------------------------------------------------

function registerCommand(regex, handler) {
  bot.onText(regex, (msg, match) => {
    Promise.resolve(handler(msg, match)).catch((error) => handleUpdateError(msg.from?.id, error));
  });
}

registerCommand(/^\/start(?:@\w+)?(?:\s.*)?$/i, async (msg) => {
  ensureUser(msg.from);
  clearState(msg.from.id);
  await showWelcome(msg.from.id);
});

registerCommand(/^\/help(?:@\w+)?$/i, async (msg) => {
  ensureUser(msg.from);
  await bot.sendMessage(
    msg.from.id,
    'Commands:\n/start — main menu\n/balance — balances\n/cancel — cancel current action\n/help — this help'
  );
});

registerCommand(/^\/balance(?:@\w+)?$/i, async (msg) => {
  const user = ensureUser(msg.from);
  await bot.sendMessage(
    msg.from.id,
    `BDT: ${formatMoney(user.balance_bdt, 'BDT')}\nUSD: ${formatMoney(user.balance_usd, 'USD')}`
  );
});

registerCommand(/^\/cancel(?:@\w+)?$/i, async (msg) => {
  ensureUser(msg.from);
  clearState(msg.from.id);
  await bot.sendMessage(msg.from.id, tr(msg.from.id, 'cancelled'));
});

registerCommand(/^\/admin(?:@\w+)?$/i, async (msg) => {
  ensureUser(msg.from);
  if (!isAdmin(msg.from.id)) return;
  clearState(msg.from.id);
  await showAdmin(msg.from.id);
});

registerCommand(/^\/service(?:@\w+)?\s+(\d+)\s+(on|off)$/i, async (msg, match) => {
  ensureUser(msg.from);
  if (!isAdmin(msg.from.id)) return;
  const serviceId = String(match[1]);
  const enabled = match[2].toLowerCase() === 'on';
  const disabled = new Set((getSetting('disabled_services', []) || []).map(String));
  if (enabled) disabled.delete(serviceId);
  else disabled.add(serviceId);
  setSetting('disabled_services', [...disabled]);
  await bot.sendMessage(msg.from.id, `${enabled ? '✅ Enabled' : '❌ Disabled'} service ${serviceId}.`);
});

registerCommand(/^\/price(?:@\w+)?\s+(\d+)\s+(reset|\d+(?:\.\d+)?)$/i, async (msg, match) => {
  ensureUser(msg.from);
  if (!isAdmin(msg.from.id)) return;
  const serviceId = Number(match[1]);
  const value = match[2].toLowerCase();
  db.prepare(`
    UPDATE custom_prices SET active = 0
    WHERE service_id = ? AND user_id IS NULL
  `).run(serviceId);

  if (value !== 'reset') {
    const rate = Number(value);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100000000) {
      return bot.sendMessage(msg.from.id, 'Invalid rate.');
    }
    db.prepare(`
      INSERT INTO custom_prices (service_id, user_id, custom_rate, active)
      VALUES (?, NULL, ?, 1)
    `).run(serviceId, rate);
  }
  await bot.sendMessage(
    msg.from.id,
    value === 'reset' ? `✅ Service ${serviceId} price reset.` : `✅ Service ${serviceId}: ${value} INR/1k.`
  );
});

registerCommand(/^\/discount(?:@\w+)?\s+(\d+)\s+(\d+(?:\.\d+)?)$/i, async (msg, match) => {
  ensureUser(msg.from);
  if (!isAdmin(msg.from.id)) return;
  const userId = Number(match[1]);
  const discount = Number(match[2]);
  if (!getUser(userId)) return bot.sendMessage(msg.from.id, 'User not found.');
  if (!Number.isFinite(discount) || discount < 0 || discount > 100) {
    return bot.sendMessage(msg.from.id, 'Discount must be from 0 to 100.');
  }
  db.prepare('UPDATE users SET discount = ? WHERE id = ?').run(discount, userId);
  await bot.sendMessage(msg.from.id, `✅ User ${userId} discount: ${discount}%.`);
});

// -----------------------------------------------------------------------------
// Telegram callback handler
// -----------------------------------------------------------------------------

async function handleCallback(query) {
  const uid = query.from.id;
  const data = String(query.data || '');
  ensureUser(query.from); // query.message.from is the bot; always use query.from.
  await bot.answerCallbackQuery(query.id).catch(() => {});

  if (data === 'noop') return;
  if (await handleAdminCallback(uid, data)) return;

  if (data === 'lang_en' || data === 'lang_bn') {
    const lang = data === 'lang_bn' ? 'bn' : 'en';
    db.prepare('UPDATE users SET lang = ? WHERE id = ?').run(lang, uid);
    clearState(uid);
    await showWelcome(uid);
    return;
  }

  if (data === 'curr_BDT' || data === 'curr_USD') {
    const currency = data === 'curr_USD' ? 'USD' : 'BDT';
    db.prepare('UPDATE users SET currency = ? WHERE id = ?').run(currency, uid);
    clearState(uid);
    await bot.sendMessage(uid, tr(uid, 'currency_set', { CURR: currency }));
    await showWelcome(uid);
    return;
  }

  let match = data.match(/^cats_(\d+)$/);
  if (match) {
    await showCategories(uid, Number(match[1]));
    return;
  }

  match = data.match(/^cat_(\d+)_(\d+)$/);
  if (match) {
    await showServices(uid, Number(match[1]), Number(match[2]));
    return;
  }

  match = data.match(/^svc_(\d+)$/);
  if (match) {
    const services = await getServices();
    const service = services.find((item) => String(item.service) === match[1]);
    if (!service || !isServiceEnabled(service.service) || !isCategoryEnabled(service.category)) {
      await bot.sendMessage(uid, tr(uid, 'expired'));
      return;
    }
    setState(uid, { step: 'await_link', service });
    await bot.sendMessage(
      uid,
      `<b>${escapeHtml(service.name)}</b>\nMin: ${escapeHtml(service.min)} · Max: ${escapeHtml(service.max)}\n\n${escapeHtml(tr(uid, 'ask_link'))}`,
      { parse_mode: 'HTML' }
    );
    return;
  }

  match = data.match(/^order_confirm_([a-f0-9]+)$/);
  if (match) {
    const current = getState(uid);
    if (
      !current ||
      current.step !== 'await_confirm' ||
      current.token !== match[1]
    ) {
      await bot.sendMessage(uid, tr(uid, 'expired'));
      return;
    }

    // Mark as processing before the first await to prevent double-click duplicate orders.
    setState(uid, { ...current, step: 'processing_order' });
    const effective = getEffectiveRate(current.service, uid);
    const chargeUser = effective.rateUser * current.quantity / 1000;
    const chargeINR = effective.rateINR * current.quantity / 1000;
    const user = getUser(uid);
    const balance = getUserBalanceInfo(user);

    if (!reserveBalance(uid, chargeUser, balance.code)) {
      clearState(uid);
      const latest = getUserBalanceInfo(getUser(uid));
      await bot.sendMessage(
        uid,
        tr(uid, 'insufficient', {
          NEED: formatMoney(chargeUser, balance.code),
          HAVE: formatMoney(latest.amount, latest.code)
        })
      );
      return;
    }

    let providerOrderId = null;
    let localOrderSaved = false;
    try {
      const response = await smmPost({
        action: 'add',
        service: current.service.service,
        link: current.link,
        quantity: current.quantity
      });
      if (!response || response.error || response.order == null) {
        throw new Error(response?.error || 'Panel did not return an order ID');
      }
      providerOrderId = response.order;

      db.prepare(`
        INSERT INTO orders
          (order_id, user_id, service_id, service_name, category, link, quantity,
           charge_inr, charge_user, charge_currency, conversion_rate, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')
      `).run(
        providerOrderId,
        uid,
        current.service.service,
        current.service.name,
        current.service.category,
        current.link,
        current.quantity,
        chargeINR,
        chargeUser,
        balance.code,
        effective.conversionRate
      );
      localOrderSaved = true;

      clearState(uid);
      await bot.sendMessage(
        uid,
        tr(uid, 'order_ok', {
          OID: providerOrderId,
          CHARGE_USER: formatMoney(chargeUser, balance.code)
        }),
        { reply_markup: { keyboard: mainKeyboard(uid), resize_keyboard: true } }
      );
    } catch (error) {
      clearState(uid);
      logError('Place SMM order', error);
      if (providerOrderId == null) {
        // The panel rejected/failed the order, so release the reserved wallet funds.
        db.transaction(() => restoreBalance(uid, chargeUser, balance.code))();
        await bot.sendMessage(uid, `❌ ${errorMessage(error)}`);
      } else if (!localOrderSaved) {
        // The panel accepted the order. Never refund here, or the user would receive
        // a live external order for free if only the local database write failed.
        const warning =
          `⚠️ Panel order #${providerOrderId} was accepted, but it could not be saved locally. ` +
          'Please contact support; your balance was kept reserved.';
        await bot.sendMessage(uid, warning).catch(() => {});
        for (const adminId of ADMIN_IDS) {
          await bot.sendMessage(
            adminId,
            `🚨 CRITICAL: panel order #${providerOrderId} for user ${uid} was accepted ` +
            `but local saving failed: ${errorMessage(error)}`
          ).catch(() => {});
        }
      }
      // If localOrderSaved is true, only the Telegram receipt failed; the order remains
      // safely stored and can be seen from Track Order.
    }
    return;
  }

  match = data.match(/^order_cancel_([a-f0-9]+)$/);
  if (match) {
    const current = getState(uid);
    if (current?.token === match[1]) clearState(uid);
    await bot.sendMessage(uid, tr(uid, 'order_cancelled'));
    return;
  }

  match = data.match(/^order_status_(\d+)$/);
  if (match) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(
      Number(match[1]),
      uid
    );
    if (!order) {
      await bot.sendMessage(uid, tr(uid, 'expired'));
      return;
    }
    const result = await refreshOrder(order);
    let message = `📦 Order #${order.order_id}\nStatus: ${result.status}`;
    if (result.response.remains != null) message += `\nRemains: ${result.response.remains}`;
    if (result.difference > 0) {
      message += `\nRefunded now: ${formatMoney(result.difference, order.charge_currency)}`;
    }
    await bot.sendMessage(uid, message);
    return;
  }

  if (data === 'paygw_nagorikpay') {
    const current = getState(uid);
    if (!current || current.step !== 'await_gateway') {
      await bot.sendMessage(uid, tr(uid, 'expired'));
      return;
    }
    setState(uid, { ...current, step: 'creating_payment' });
    try {
      const transaction = await createPaymentTransaction(
        uid,
        current.amount,
        current.currency
      );
      clearState(uid);
      await bot.sendMessage(
        uid,
        tr(uid, 'payment_created', {
          AMT: formatMoney(transaction.amount, transaction.currency)
        }),
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: '💳 Pay with NagorikPay', url: transaction.payment_url }],
              [{ text: '✅ Verify Payment', callback_data: `verify_np_${transaction.id}` }]
            ]
          }
        }
      );
    } catch (error) {
      clearState(uid);
      logError('Create NagorikPay payment', error);
      await bot.sendMessage(uid, `❌ ${errorMessage(error)}`);
    }
    return;
  }

  match = data.match(/^verify_np_(\d+)$/);
  if (match) {
    const transaction = db.prepare(`
      SELECT * FROM transactions WHERE id = ? AND user_id = ? AND gateway = 'nagorikpay'
    `).get(Number(match[1]), uid);
    if (!transaction) {
      await bot.sendMessage(uid, tr(uid, 'expired'));
      return;
    }
    if (transaction.status === 'completed') {
      await bot.sendMessage(
        uid,
        tr(uid, 'payment_verified', {
          AMT: formatMoney(transaction.amount, transaction.currency)
        })
      );
      return;
    }

    if (transaction.txn_id) {
      const result = await verifyAndCreditPayment(transaction.txn_id, transaction.id);
      if (result.completed) {
        await notifyPaymentCredited(result);
        if (!result.credited) {
          await bot.sendMessage(
            uid,
            tr(uid, 'payment_verified', {
              AMT: formatMoney(transaction.amount, transaction.currency)
            })
          );
        }
      } else {
        await bot.sendMessage(uid, tr(uid, 'payment_pending'));
      }
      return;
    }

    setState(uid, { step: 'await_payment_txn', localTransactionId: transaction.id });
    await bot.sendMessage(uid, tr(uid, 'payment_pending'));
    await bot.sendMessage(uid, tr(uid, 'ask_transaction_id'));
    return;
  }

  await bot.sendMessage(uid, tr(uid, 'expired'));
}

bot.on('callback_query', (query) => {
  handleCallback(query).catch((error) => handleUpdateError(query.from?.id, error, query.id));
});

// -----------------------------------------------------------------------------
// Telegram text-message handler
// -----------------------------------------------------------------------------

async function handleSupportReply(msg) {
  if (!isAdmin(msg.from.id) || !msg.reply_to_message) return false;
  const mapping = db.prepare(`
    SELECT * FROM support_map
    WHERE admin_id = ? AND admin_msg_id = ?
    ORDER BY rowid DESC LIMIT 1
  `).get(msg.from.id, msg.reply_to_message.message_id);
  if (!mapping) return false;

  await bot.sendMessage(
    mapping.user_id,
    tr(mapping.user_id, 'support_reply', { MSG: escapeHtml(msg.text) }),
    { parse_mode: 'HTML' }
  );
  await bot.sendMessage(msg.from.id, '✅ Reply delivered.');
  return true;
}

async function handleTextMessage(msg) {
  if (!msg.text || msg.text.startsWith('/')) return;
  const uid = msg.from.id;
  ensureUser(msg.from);
  const text = msg.text.trim();

  if (await handleSupportReply(msg)) return;

  const current = getState(uid);
  if (current && isAdmin(uid) && await handleAdminState(msg, current)) return;

  if (['processing_order', 'creating_payment'].includes(current?.step)) {
    await bot.sendMessage(uid, tr(uid, 'please_wait'));
    return;
  }

  if (current?.step === 'await_link') {
    if (!isHttpUrl(text) || text.length > 2000) {
      await bot.sendMessage(uid, tr(uid, 'invalid_link'));
      return;
    }
    setState(uid, { ...current, step: 'await_quantity', link: text });
    await bot.sendMessage(
      uid,
      tr(uid, 'ask_qty', { MIN: current.service.min, MAX: current.service.max })
    );
    return;
  }

  if (current?.step === 'await_quantity') {
    if (!/^\d+$/.test(text)) {
      await bot.sendMessage(
        uid,
        tr(uid, 'invalid_qty', { MIN: current.service.min, MAX: current.service.max })
      );
      return;
    }
    const quantity = Number(text);
    const minimum = Number(current.service.min);
    const maximum = Number(current.service.max);
    if (
      !Number.isSafeInteger(quantity) ||
      quantity < minimum ||
      quantity > maximum
    ) {
      await bot.sendMessage(
        uid,
        tr(uid, 'invalid_qty', { MIN: current.service.min, MAX: current.service.max })
      );
      return;
    }

    const effective = getEffectiveRate(current.service, uid);
    const charge = effective.rateUser * quantity / 1000;
    const token = randomToken();
    setState(uid, {
      ...current,
      step: 'await_confirm',
      quantity,
      token
    });
    await bot.sendMessage(
      uid,
      tr(uid, 'confirm', {
        NAME: escapeHtml(current.service.name),
        ID: escapeHtml(current.service.service),
        CAT: escapeHtml(current.service.category),
        LINK: escapeHtml(current.link),
        QTY: quantity,
        TOTAL: escapeHtml(formatMoney(charge, effective.currency))
      }),
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Confirm', callback_data: `order_confirm_${token}` },
            { text: '❌ Cancel', callback_data: `order_cancel_${token}` }
          ]]
        }
      }
    );
    return;
  }

  if (current?.step === 'await_funds_amount') {
    const amount = Number(text);
    const user = getUser(uid);
    const currency = normalizeCurrency(user.currency);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
      await bot.sendMessage(uid, '❌ Enter a valid positive amount.');
      return;
    }
    const gatewayBdt = amountToGatewayBdt(amount, currency);
    if (gatewayBdt < NAGORIKPAY_MIN_BDT) {
      await bot.sendMessage(
        uid,
        `❌ Minimum is ${formatMoney(NAGORIKPAY_MIN_BDT, 'BDT')} (gateway amount).`
      );
      return;
    }
    setState(uid, { step: 'await_gateway', amount, currency });
    await bot.sendMessage(
      uid,
      tr(uid, 'ask_gateway', { AMT: formatMoney(amount, currency) }),
      {
        reply_markup: {
          inline_keyboard: [[
            { text: '📱 NagorikPay (bKash/Nagad)', callback_data: 'paygw_nagorikpay' }
          ]]
        }
      }
    );
    return;
  }

  if (current?.step === 'await_payment_txn') {
    if (!/^[A-Za-z0-9_-]{4,200}$/.test(text)) {
      await bot.sendMessage(uid, tr(uid, 'ask_transaction_id'));
      return;
    }
    try {
      const result = await verifyAndCreditPayment(text, current.localTransactionId);
      if (!result.completed) {
        await bot.sendMessage(uid, tr(uid, 'payment_pending'));
        return;
      }
      clearState(uid);
      await notifyPaymentCredited(result);
      if (!result.credited) {
        const transaction = result.transaction;
        await bot.sendMessage(
          uid,
          tr(uid, 'payment_verified', {
            AMT: formatMoney(transaction.amount, transaction.currency)
          })
        );
      }
    } catch (error) {
      logError('Manual payment verification', error);
      await bot.sendMessage(uid, `❌ ${errorMessage(error)}`);
    }
    return;
  }

  if (current?.step === 'await_support') {
    if (text.length > 3500) {
      await bot.sendMessage(uid, '❌ Message is too long.');
      return;
    }
    clearState(uid);
    let delivered = 0;
    for (const adminId of ADMIN_IDS) {
      try {
        const sent = await bot.sendMessage(
          adminId,
          `<b>📩 Support request</b>\nUser: ${uid}\nName: ${escapeHtml(msg.from.first_name || '')}` +
          `\nUsername: ${msg.from.username ? `@${escapeHtml(msg.from.username)}` : '-'}\n\n${escapeHtml(text)}`,
          { parse_mode: 'HTML' }
        );
        db.prepare(`
          INSERT INTO support_map (admin_id, admin_msg_id, user_id)
          VALUES (?, ?, ?)
        `).run(adminId, sent.message_id, uid);
        delivered += 1;
      } catch (error) {
        logError(`Send support to admin ${adminId}`, error);
      }
    }
    await bot.sendMessage(
      uid,
      delivered > 0 ? tr(uid, 'support_sent') : tr(uid, 'support_unavailable')
    );
    return;
  }

  const labels = T[getLang(uid)] || T.en;
  if (text === labels.new_order) {
    try {
      await showCategories(uid, 0);
    } catch (error) {
      logError('Load categories', error);
      await bot.sendMessage(uid, tr(uid, 'api_error'));
    }
    return;
  }

  if (text === labels.track_order) {
    await showOrders(uid);
    return;
  }

  if (text === labels.add_funds) {
    if (!NAGORIKPAY_KEY || !WEBHOOK_URL) {
      await bot.sendMessage(uid, tr(uid, 'payment_unavailable'));
      return;
    }
    const user = getUser(uid);
    setState(uid, { step: 'await_funds_amount' });
    await bot.sendMessage(
      uid,
      tr(uid, 'balance_msg', {
        BDT: formatNumber(user.balance_bdt),
        USD: formatNumber(user.balance_usd)
      })
    );
    return;
  }

  if (text === labels.profile) {
    const user = getUser(uid);
    await bot.sendMessage(
      uid,
      tr(uid, 'profile_msg', {
        ID: uid,
        NAME: escapeHtml(user.first_name || 'User'),
        BDT: formatNumber(user.balance_bdt),
        USD: formatNumber(user.balance_usd),
        SBDT: formatNumber(user.total_spent_bdt),
        SUSD: formatNumber(user.total_spent_usd)
      }),
      { parse_mode: 'HTML' }
    );
    return;
  }

  if (text === labels.language) {
    clearState(uid);
    await showLanguage(uid);
    return;
  }

  if (text === labels.currency) {
    clearState(uid);
    await showCurrency(uid);
    return;
  }

  if (text === labels.support) {
    setState(uid, { step: 'await_support' });
    const options = {};
    if (SUPPORT_LINK && isHttpUrl(SUPPORT_LINK)) {
      options.reply_markup = {
        inline_keyboard: [[{ text: '🔗 Open support', url: SUPPORT_LINK }]]
      };
    }
    await bot.sendMessage(uid, tr(uid, 'support_ask'), options);
  }
}

bot.on('message', (msg) => {
  handleTextMessage(msg).catch((error) => handleUpdateError(msg.from?.id, error));
});

async function handleUpdateError(uid, error, callbackQueryId = null) {
  logError('Telegram update', error);
  if (callbackQueryId) {
    await bot.answerCallbackQuery(callbackQueryId, {
      text: 'Something went wrong',
      show_alert: false
    }).catch(() => {});
  }
  if (uid) await bot.sendMessage(uid, tr(uid, 'generic_error')).catch(() => {});
}

bot.on('polling_error', (error) => logError('Telegram polling', error));
bot.on('webhook_error', (error) => logError('Telegram webhook', error));

bot.getMe()
  .then((me) => {
    console.log(`✅ Bot running as @${me.username}`);
    return bot.setMyCommands([
      { command: 'start', description: 'Open the main menu' },
      { command: 'balance', description: 'Show balances' },
      { command: 'cancel', description: 'Cancel the current action' },
      { command: 'help', description: 'Show help' }
    ]);
  })
  .catch((error) => logError('Telegram startup', error));

if (!ADMIN_IDS.length) console.warn('⚠️ ADMIN_IDS is empty; admin/support features are disabled.');
if (!NAGORIKPAY_KEY) console.warn('⚠️ NAGORIKPAY_API_KEY is empty; automatic payments are disabled.');
if (NAGORIKPAY_KEY && !WEBHOOK_URL) {
  console.warn('⚠️ WEBHOOK_URL is empty; automatic payments are disabled for safety.');
}

process.on('unhandledRejection', (error) => logError('Unhandled rejection', error));

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal}: shutting down…`);
  clearInterval(orderCheckTimer);
  clearInterval(paymentCheckTimer);
  clearInterval(stateCleanupTimer);
  await bot.stopPolling().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  db.close();
  process.exit(0);
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
