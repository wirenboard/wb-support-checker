#!/usr/bin/env node
// Сторож сервисов техподдержки.
//
// Раз в INTERVAL_SECONDS спрашивает у Docker состояние контейнеров и пишет в Telegram
// ТОЛЬКО при смене состояния: упал, поднялся, попал в цикл перезапуска. В тишине не пишет.
//
// Веб-интерфейса нет намеренно: наружу с хоста ничего не открыто, и открывать нечего —
// сообщения уходят исходящим запросом к api.telegram.org.
//
// Чтобы тишина не была двусмысленной («всё хорошо» или «сторож сам умер»), раз в сутки
// в HEARTBEAT_AT уходит сводка. Не пришла — значит умер сторож.

import fs from 'node:fs';

const TG_TOKEN = process.env.TG_BOT_TOKEN ?? '';
const TG_CHAT = process.env.TG_CHAT_ID ?? '';
const TG_API = process.env.TG_API ?? 'https://api.telegram.org';   // переопределяется в тестах
const DOCKER_API = process.env.DOCKER_API ?? 'http://socket-proxy:2375';
const INTERVAL = Number(process.env.INTERVAL_SECONDS ?? 60) * 1000;
const STATE_FILE = process.env.STATE_FILE ?? '/data/state.json';
const TZ = process.env.TZ_MSK ?? 'Europe/Moscow';
// Сводка раз в сутки, "ЧЧ:ММ" МСК. Пусто (по умолчанию) — выключена: сторож пишет
// только когда что-то случилось. Включать, если нужна страховка «а жив ли сам сторож».
const HEARTBEAT_AT = process.env.HEARTBEAT_AT ?? '';
const RESTART_WINDOW_MIN = Number(process.env.RESTART_WINDOW_MIN ?? 15);
const WATCH = (process.env.WATCH_STACKS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

if (!TG_TOKEN || !TG_CHAT) { console.error('нет TG_BOT_TOKEN или TG_CHAT_ID — сторожу некуда писать'); process.exit(1); }
if (!WATCH.length) { console.error('не задан WATCH_STACKS — нечего сторожить'); process.exit(1); }

const log = (...a) => console.log(new Date().toISOString(), ...a);
const nowMsk = () => new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));

async function tg(text) {
  try {
    const r = await fetch(`${TG_API}/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) log(`telegram HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  } catch (e) {
    log(`telegram недоступен: ${e.message}`);   // не роняем сторожа из-за сети
  }
}

async function containers() {
  const r = await fetch(`${DOCKER_API}/containers/json?all=true`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`containers/json HTTP ${r.status}`);
  const list = await r.json();
  const mine = list.filter((c) => WATCH.includes(c.Labels?.['com.docker.compose.project'] ?? ''));
  return Promise.all(mine.map(async (c) => {
    let insp = null;
    try {
      const i = await fetch(`${DOCKER_API}/containers/${c.Id}/json`, { signal: AbortSignal.timeout(5000) });
      if (i.ok) insp = await i.json();
    } catch { /* обойдёмся данными из списка */ }
    return {
      name: (c.Names?.[0] ?? '').replace(/^\//, '') || c.Id.slice(0, 12),
      stack: c.Labels?.['com.docker.compose.project'] ?? '—',
      state: c.State,                                  // running | exited | restarting | created | paused
      restarts: insp?.RestartCount ?? 0,
      exitCode: insp?.State?.ExitCode ?? 0,
      health: insp?.State?.Health?.Status ?? null,
    };
  }));
}

const loadState = () => {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return { seen: {}, dockerDown: false, heartbeat: null }; }
};
const saveState = (s) => {
  try {
    fs.mkdirSync(STATE_FILE.replace(/\/[^/]+$/, ''), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 1));
  } catch (e) { log(`не смог сохранить состояние: ${e.message}`); }
};

const state = loadState();
const icon = { running: '🟢', restarting: '🔁', exited: '🔴', created: '⚪', paused: '⏸' };

async function tick() {
  let list;
  try {
    list = await containers();
    if (state.dockerDown) {
      state.dockerDown = false;
      await tg('🟢 Docker API снова отвечает — состояние сервисов опять видно');
    }
  } catch (e) {
    if (!state.dockerDown) {
      state.dockerDown = true;
      await tg(`⚠️ Сторож не видит Docker API: ${e.message}\nПадение любого сервиса сейчас останется незамеченным`);
    }
    saveState(state);
    return;
  }

  for (const c of list) {
    const prev = state.seen[c.name];
    state.seen[c.name] = { state: c.state, restarts: c.restarts, health: c.health, ts: Date.now() };

    if (!prev) {                                    // первый раз видим контейнер
      if (c.state !== 'running') await tg(`${icon[c.state] ?? '❔'} ${c.name} — ${c.state}\nСтек ${c.stack}`);
      continue;
    }
    if (prev.state !== c.state) {
      const msg = c.state === 'running'
        ? `🟢 ${c.name} снова работает`
        : `${icon[c.state] ?? '❔'} ${c.name} — ${c.state}${c.state === 'exited' ? `, код ${c.exitCode}` : ''}\nСтек ${c.stack}`;
      await tg(msg);
    }
    // Рост счётчика перезапусков — контейнер падает и поднимается сам, состояние при этом
    // может успевать возвращаться в running между опросами.
    if (c.restarts > (prev.restarts ?? 0)) {
      await tg(`🔁 ${c.name} перезапустился (всего ${c.restarts})\nСтек ${c.stack}`);
    }
    if (prev.health !== c.health && c.health === 'unhealthy') {
      await tg(`⚠️ ${c.name} — healthcheck говорит unhealthy`);
    }
  }

  // Контейнер пропал из списка: стек удалён или переименован.
  for (const name of Object.keys(state.seen)) {
    if (!list.some((c) => c.name === name)) {
      await tg(`❔ ${name} пропал из списка контейнеров — стек удалён или переименован`);
      delete state.seen[name];
    }
  }

  // Суточная сводка — только если её явно включили.
  if (HEARTBEAT_AT) {
    const t = nowMsk();
    const today = t.toISOString().slice(0, 10);
    const [hh, mm] = HEARTBEAT_AT.split(':').map(Number);
    if (state.heartbeat !== today && (t.getHours() > hh || (t.getHours() === hh && t.getMinutes() >= mm))) {
      state.heartbeat = today;
      const lines = list.map((c) => `${icon[c.state] ?? '❔'} ${c.name} — ${c.state}`).join('\n');
      await tg(`Сводка за сутки:\n${lines}`);
    }
  }

  saveState(state);
}

log(`сторож запущен: стеки ${WATCH.join(', ')}, опрос раз в ${INTERVAL / 1000} с, ` +
  `сводка ${HEARTBEAT_AT ? `в ${HEARTBEAT_AT} ${TZ}` : 'выключена'}`);

// Стартовое сообщение — подтверждение деплоя, другого способа его проверить нет.
// Но если в цикл перезапуска попадёт сам сторож, оно превратится в спам, поэтому шлём
// не чаще раза в 10 минут.
const sinceLastStart = Date.now() - (state.lastStart ?? 0);
state.lastStart = Date.now();
saveState(state);
if (sinceLastStart > 10 * 60 * 1000) await tg(`✅ Сторож запущен, слежу за стеками: ${WATCH.join(', ')}`);
else log('предыдущий запуск был меньше 10 минут назад — стартовое сообщение не шлю');

await tick();
setInterval(tick, INTERVAL);
