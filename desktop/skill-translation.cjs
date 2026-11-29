const { app } = require('electron');
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { withOutput } = require('./files.cjs');

const han = /\p{Script=Han}/u;
let cache;
let saving;
let saveTimer;
let preferred = 0;
const cacheFile = () => path.join(app.getPath('userData'), 'skill-translation.json');

function translations() {
  cache ??= readFile(cacheFile(), 'utf8').then(JSON.parse)
    .then((items) => new Map(Array.isArray(items) ? items.slice(-1000) : [])).catch(() => new Map());
  return cache;
}

function save(items) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saving = (saving ?? Promise.resolve()).then(() => withOutput(cacheFile(), (file) =>
      writeFile(file, JSON.stringify(Array.from(items).slice(-1000))))).catch(() => {});
  }, 450);
  saveTimer.unref?.();
}

async function readJson(url, options = {}) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(6000), ...options,
    headers: { 'User-Agent': 'Mozilla/5.0 Jinkra-Toolbox', ...options.headers } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

const browserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
let bingSession;
const bingHosts = ['https://cn.bing.com', 'https://www.bing.com'];

async function bingSessionFrom(origin) {
  // 境外访问 cn.bing.com 会跳转到 www.bing.com，以最终落地的域名建立会话。
  const page = await readJson(`${origin}/translator`, { headers: { 'User-Agent': browserAgent } });
  const html = await page.text();
  const ig = html.match(/IG:"([^"]+)"/u)?.[1];
  const iid = html.match(/data-iid="([^"]+)"/u)?.[1];
  const helper = html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)",(\d+)/u);
  if (!ig || !iid || !helper) throw new Error('无法初始化必应翻译');
  return { origin: new URL(page.url).origin, ig, iid, key: helper[1], token: helper[2], count: 0,
    cookie: page.headers.getSetCookie().map((item) => item.split(';')[0]).join('; '),
    expires: Date.now() + Math.min(Number(helper[3]) || 600_000, 1_800_000) - 60_000 };
}

async function bingRequest(session, text) {
  const response = await readJson(`${session.origin}/ttranslatev3?isVertical=1&IG=${session.ig}&IID=${session.iid}.${++session.count}`, {
    method: 'POST', redirect: 'error',
    headers: { 'User-Agent': browserAgent, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: session.cookie, Referer: `${session.origin}/translator` },
    body: new URLSearchParams({ fromLang: 'auto-detect', to: 'zh-Hans', text, token: session.token, key: session.key }),
  });
  const json = await response.json().catch(() => null);
  const result = Array.isArray(json) ? json[0]?.translations?.[0]?.text : '';
  if (!result) throw new Error('必应翻译未返回结果');
  return result;
}

// 必应翻译：中国大陆走 cn.bing.com，境外自动使用 www.bing.com，无需密钥。
async function bing(text) {
  if (bingSession && Date.now() < bingSession.expires) {
    try { return await bingRequest(bingSession, text); } catch { bingSession = null; }
  }
  let failure;
  for (const origin of bingHosts) {
    try {
      const session = await bingSessionFrom(origin);
      const result = await bingRequest(session, text);
      bingSession = session;
      return result;
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

// 有道翻译演示接口：中国大陆可直接访问。
async function youdao(text) {
  const endpoint = new URL('https://aidemo.youdao.com/trans');
  endpoint.search = new URLSearchParams({ q: text, from: 'auto', to: 'zh-CHS' });
  const json = await (await readJson(endpoint, { method: 'POST' })).json();
  if (json?.errorCode !== '0' || !Array.isArray(json.translation)) throw new Error('有道翻译未返回结果');
  return json.translation.join('\n');
}

async function google(text) {
  const endpoint = new URL('https://translate.googleapis.com/translate_a/single');
  endpoint.search = new URLSearchParams({ client: 'gtx', sl: 'auto', tl: 'zh-CN', dt: 't', q: text });
  const json = await (await readJson(endpoint, { signal: AbortSignal.timeout(4500) })).json();
  return json[0].map((part) => typeof part?.[0] === 'string' ? part[0] : '').join('');
}

const providers = [bing, youdao, google].map((run) => ({ run, pauseUntil: 0 }));

async function translateSkill(title, description) {
  const text = [title, description].filter(Boolean).join('\n');
  if (!text || !/[a-z]{2}/i.test(text) || (han.test(title) && (!description || han.test(description)))) return '';
  const items = await translations();
  if (items.has(text)) return items.get(text);
  for (let offset = 0; offset < providers.length; offset++) {
    const index = (preferred + offset) % providers.length;
    const provider = providers[index];
    if (Date.now() < provider.pauseUntil) continue;
    try {
      const chinese = (await provider.run(text)).replace(/\s*\n\s*/g, ' · ').trim().slice(0, 1000);
      if (!han.test(chinese) || chinese === text) continue;
      preferred = index;
      items.set(text, chinese);
      if (items.size > 1000) items.delete(items.keys().next().value);
      save(items);
      return chinese;
    } catch {
      provider.pauseUntil = Date.now() + 60_000;
    }
  }
  return '';
}

module.exports = { translateSkill };
