// Хрюнебот в Telegram — для людей без расширения (1.3.99).
// Человек присылает ник, ссылку на профиль, пост или коммент → бот находит ник и отвечает карточкой из ОБЩЕЙ базы
// (вердикты автопроверки и владельца + спільний шар довірених). Те же правила и тексты, что в расширении (score.js, i18n.js).
// Нет вердикта — ник уходит в общую очередь (автоочередь проверит через архив), человек спрашивает ещё раз позже.
// Не показывает: даты активности человека и тексты его комментов. Личные данные пользователей расширения (свои метки,
// заметки, жалобы, синхронизация) в бот не попадают. Права довірених и голосование — только в расширении.
// Хранит (13.11, после опасений «взломают бота — слив как у Гаюна»): chat id НЕ хранится вовсе (tg_wait не используется);
// язык и «жду текст ошибки» — по HMAC-хешу чата (tg_state);
// сообщения об ошибке — текст и ник, без chat id (tg_reports).
import { archiveFresh, hitsFromVerdict, hitName, hitWhy, hitUnsure, isWeakHit, trustedPoints, trustOf, botPoints, botPercent, homeVotes, num,
  isServiceBot, setLang, T, N } from './check.gen.js';
import { VOTER_JOIN, TRUSTED_JOIN, PERSON, trustTagMin, trustComplaintMin } from './trust.js';

const HOUR = 3600000, DAY = 86400000;
const RATE = 30; // запросов ника в час с одного чата
const PUBLIC_TAGS = ['зрадойоб', 'орк', 'новорег', 'консерва'];
const ARCH = 'https://arctic-shift.photon-reddit.com/api';
export const TG = { waitMs: 2 * DAY, reportMs: 10 * 60000 };

const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const day = (t) => (t ? new Date(t).toLocaleDateString(LOCALE_OF(), { timeZone: 'Europe/Kyiv' }) : '');
let curLang = 'uk';
const LOCALE_OF = () => (curLang === 'ru' ? 'ru-RU' : 'uk-UA');
// Тексты собираются синхронно сразу после setLang — между ними нет await (иначе другой запрос мог бы сменить язык)
const lang = (l) => { curLang = l === 'ru' ? 'ru' : 'uk'; setLang(curLang); };

async function hmac(env, s) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(env.TG_SECRET || 'tg')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('chat:' + s)))].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
// chat id владельца из секрета TG_OWNER — только число (если вставили «Id: 123…» — берём цифры)
export function ownerChatEnv(env) { const m = String(env.TG_OWNER || '').match(/-?\d{5,}/); return m ? Number(m[0]) : null; }
// …или чат, привязанный одноразовой командой «/owner <TG_CLAIM>» (хранится в tg_state под ключом __owner__)
export async function ownerChat(env, db) {
  const e = ownerChatEnv(env);
  if (e || !db) return e;
  const r = await db.prepare("SELECT report_user FROM tg_state WHERE chat = '__owner__'").first().catch(() => null);
  return r && /^-?\d{5,}$/.test(r.report_user || '') ? Number(r.report_user) : null;
}
// токен из секрета — только сама форма «цифры:символы» (при вставке в окно wrangler на Windows прилипают невидимые символы)
export const tgToken = (env) => { const m = String(env.TG_TOKEN || '').match(/\d{6,}:[A-Za-z0-9_-]{30,}/); return m ? m[0] : String(env.TG_TOKEN || '').trim(); };
export async function tgApi(env, method, body) {
  const f = env.__tgFetch || fetch; // тесты подменяют Telegram
  const r = await f(`https://api.telegram.org/bot${tgToken(env)}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return r.json().catch(() => ({ ok: false }));
}

// ---------- что прислали ----------
// Ник: «Name», «u/Name», ссылка на профиль; пост/коммент: ссылка reddit (автора ищем в открытом архиве, reddit не трогаем).
export function parseTarget(text) {
  const t = String(text || '').trim();
  let m = t.match(/reddit\.com\/(?:user|u)\/([A-Za-z0-9_-]{1,32})/i) || t.match(/^\/?u\/([A-Za-z0-9_-]{1,32})\/?$/i);
  if (m) return { nick: m[1] };
  m = t.match(/reddit\.com\/r\/[A-Za-z0-9_]+\/comments\/([a-z0-9]{3,12})\/[^/\s]*\/([a-z0-9]{3,12})/i);
  if (m) return { comment: m[2].toLowerCase() };
  m = t.match(/reddit\.com\/r\/[A-Za-z0-9_]+\/comments\/([a-z0-9]{3,12})/i) || t.match(/redd\.it\/([a-z0-9]{3,12})/i);
  if (m) return { post: m[1].toLowerCase() };
  if (/reddit\.com\/r\/[A-Za-z0-9_]+\/s\//i.test(t)) return { share: true }; // короткая ссылка «поделиться» — без reddit не раскрыть
  if (/^[A-Za-z0-9_-]{3,32}$/.test(t)) return { nick: t };
  return null;
}
async function authorOf(env, kind, id) {
  const f = env.__archFetch || fetch;
  const url = `${ARCH}/${kind === 'comment' ? 'comments' : 'posts'}/ids?ids=${id}&fields=author,id`;
  try {
    const r = await f(url, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Hryunebot-bot/1.0 (open-source reddit tagger)' } });
    const j = await r.json();
    const a = j && Array.isArray(j.data) && j.data[0] && j.data[0].author;
    return a && /^[A-Za-z0-9_-]{1,32}$/.test(a) && a !== '[deleted]' ? { nick: a } : { none: true };
  } catch { return { error: true }; }
}

// ---------- данные ника из общей базы ----------
async function lookup(db, env, user) {
  const v = await db.prepare('SELECT name, tags, evidence, checked, upd_fail FROM verdicts WHERE user = ? AND expires > ?').bind(user, Date.now()).first();
  const ph = PUBLIC_TAGS.map(() => '?').join(',');
  const [tags, comp] = await db.batch([
    db.prepare(`SELECT v.tag, COUNT(DISTINCT ${PERSON}) c FROM votes v ${VOTER_JOIN('v', env)} WHERE v.group_id = 'public' AND v.user = ? AND v.tag IN (${ph}) GROUP BY v.tag HAVING c >= ?`)
      .bind(user, ...PUBLIC_TAGS, trustTagMin(env)),
    db.prepare(`SELECT COUNT(DISTINCT ${PERSON}) p FROM complaints c ${VOTER_JOIN('c', env)} WHERE c.group_id = 'public' AND c.user = ?`).bind(user),
  ]);
  const p = (comp.results[0] || {}).p || 0;
  let verdict = null;
  if (v) { try { verdict = { name: v.name, tags: JSON.parse(v.tags), ev: v.evidence ? JSON.parse(v.evidence) : {}, checked: v.checked, updFail: v.upd_fail }; } catch { /* битая строка */ } }
  return { verdict, ptags: tags.results || [], people: p >= trustComplaintMin(env) ? p : 0 };
}
// Метки и нахрюкометр — как в расширении (autoHits + botScore): «свій» прячет слабые и делит баллы
export function view(data) {
  const v = data.verdict;
  let hits = v ? hitsFromVerdict(v, {}) : [];
  const tv = v && v.ev && v.ev.home ? trustOf(v.ev.home) : null;
  let hidden = [];
  if (tv && tv.trusted) { hidden = hits.filter(isWeakHit); hits = hits.filter((x) => !isWeakHit(x)).map((x) => ({ ...x, points: trustedPoints(x, tv.way) })); }
  const auto = Math.max(0, hits.reduce((a, h) => a + (h.points || 0), 0));
  const pct = botPercent(botPoints(data.people, data.people, auto), 7);
  return { hits, hidden, trust: tv && tv.trusted ? tv : null, pct };
}

// ---------- карточка ----------
export function cardText(nick, data, l, detailed) {
  lang(l);
  const v = data.verdict, w = view(data), ev = (v && v.ev) || {};
  const out = [];
  out.push(`🐽 <b>u/${esc(nick)}</b> — ${esc(T('нахрюкометр {p}%', { p: w.pct }))}`);
  out.push(`<i>${esc(T('оценка по правилам Хрюнебота, а не факт'))}</i>`);
  out.push('');
  if (w.trust) out.push(`✅ <b>${esc(T('свой'))}</b> — ${esc(hitWhy({ trust: w.trust }))}`);
  for (const h of w.hits) out.push(`${esc(h.verdict === 'debater' ? '🥊' : hitName(h).split(' ')[0])} <b>${esc(hitName(h).replace(/^\S+ /, ''))}${hitUnsure(h) ? ' ❓' : ''}</b> — ${esc(hitWhy(h))}`);
  if (w.hidden.length) out.push(esc(T('Скрыто, потому что свой: {h}', { h: w.hidden.map((x) => hitName(x) + (hitUnsure(x) ? '?' : '')).join(', ') })));
  for (const t of data.ptags) out.push(`👥 ${esc(T('Общая метка «{t}» — поставили: {n}', { t: t.tag, n: N(t.c, 'человек|человека|человек') }))}`);
  if (data.people) out.push(`⚠ ${esc(T('Жалобы: {p}', { p: N(data.people, 'человек|человека|человек') }))}`);
  if (v && !w.hits.length && !w.trust && !data.ptags.length) out.push(`✓ ${esc(T('Проверено — меток нет'))}`);
  const home = ev.home || {};
  if (v && !(num(home.up) + num(home.down)) && !w.hits.some((h) => h.kind)) out.push(`ℹ ${esc(T('В r/tjournal_refugees почти не пишет — правила Хрюнебота рассчитаны на TJ, поэтому оценка тут ограничена.'))}`);
  out.push('');
  if (v) {
    out.push(esc(T('Проверено: {d} · {w}', { d: day(v.checked), w: ev.by === 'manual' ? T('метка владельца') : T('автопроверка Хрюнебота') })));
    if (ev.by !== 'manual') out.push(`<i>${esc(archiveFresh(ev))}</i>`);
    if (v.updFail) out.push(`⚠ ${esc(T('Обновление {u} не удалось (архив не ответил) — показан прежний результат от {d}', { u: day(v.updFail), d: day(v.checked) }))}`);
  }
  if (detailed && v) out.push('', ...detailsLines(v, w));
  return out.join('\n');
}
function detailsLines(v, w) {
  const ev = v.ev || {}, out = [`<b>${esc(T('Подробнее'))}</b>`];
  const age = num(ev.age);
  if (age) out.push(esc(T('Возраст аккаунта: {a}', { a: age < 365 ? N(age, 'день|дня|дней') : N(Math.floor(age / 365.25), 'год|года|лет') })));
  const rec = ev.rec || {}, old = ev.old || {};
  if (rec.n || old.n) out.push(esc(T('Проанализировано записей: свежих {r}, более старых {o} (архив видит до ~100 последних каждого вида)', { r: num(rec.n), o: num(old.n) })));
  for (const k of ['ork', 'clown', 'watch']) {
    const o = ev[k];
    if (!o || !num(o.n)) continue;
    const subs = o.bySub && typeof o.bySub === 'object' ? Object.entries(o.bySub).filter(([, n]) => num(n)).map(([s, n]) => `r/${String(s).replace(/[^\w]/g, '')} ${num(n)}`).join(', ') : '';
    out.push(esc(T('Сабы правила {i}: {s} — оценки там +{u}/−{d}', { i: { ork: '👹', clown: '🤡', watch: '👀' }[k], s: subs || N(num(o.n), 'запись|записи|записей'), u: num(o.up), d: num(o.down) })));
  }
  const home = ev.home || {};
  if (num(home.up) + num(home.down)) {
    const hv = homeVotes({ a: { up: num(home.up), down: num(home.down) }, b: { up: num(home.eUp), down: num(home.eDown) } }, ['a']);
    out.push(esc(T('TJ: в минусе {d} из {t}', { d: hv.down, t: N(hv.up + hv.down, 'оценённой записи|оценённых записей|оценённых записей') })) + (num(home.eUp) + num(home.eDown) ? esc(T(', вне TJ в плюсе {u} из {e}', { u: num(home.eUp), e: num(home.eUp) + num(home.eDown) })) : ''));
  }
  if (num(rec.cyr) + num(rec.lat)) out.push(esc(T('Язык: сейчас кириллицей {c}% записей', { c: Math.round(100 * num(rec.cyr) / (num(rec.cyr) + num(rec.lat))) })) + (num(old.cyr) + num(old.lat) ? esc(T(', раньше — {o}%', { o: Math.round(100 * num(old.cyr) / (num(old.cyr) + num(old.lat))) })) : ''));
  if (num(ev.sleep) >= 90) out.push(esc(T('Самая долгая пауза: {s}', { s: N(num(ev.sleep), 'день|дня|дней') })));
  const f = ev.farm || {};
  if (num(f.burst) >= 4 || (num(f.posts) && num(f.imgShort) * 2 >= num(f.posts))) out.push(esc(T('Признаки фермы кармы: до {b} сабов за сутки, коротких картинок {p}%', { b: num(f.burst), p: num(f.posts) ? Math.round(100 * num(f.imgShort) / num(f.posts)) : 0 })));
  out.push('', esc(T('Откуда метки: автопроверка Хрюнебота по открытому архиву ArcticShift (reddit не трогаем) по одним правилам с расширением; «общие» — от пользователей расширения (установки старше недели, один человек — один голос); «метка владельца» — ручной вердикт.')));
  out.push(esc(T('Ограничения: архив видит не всё (удалённое до индексации, только ~100 последних записей каждого вида) и отстаёт от reddit; «❓» — мало оценок или они смешанные. Это оценка по правилам, а не приговор.')));
  out.push(esc(T('Свежесть архива — общий показатель по TJ: она не подтверждает, что история этого ника полная.')));
  return out;
}
function keyboard(nick, l, detailed) {
  lang(l);
  const n = encodeURIComponent(nick);
  return { inline_keyboard: [
    [{ text: detailed ? T('◀ Коротко') : T('Подробнее'), callback_data: (detailed ? 'b:' : 'd:') + nick }, { text: T('Проверить актуальность'), callback_data: 'r:' + nick }],
    [{ text: T('Открыть Reddit'), url: `https://www.reddit.com/user/${n}/` }, { text: T('Открыть Rosint'), url: `https://rosint.dev/?u=${n}` }],
    [{ text: T('Сообщить об ошибке'), callback_data: 'e:' + nick }],
  ] };
}

// ---------- состояние чата ----------
async function state(db, env, chatId) {
  const chat = await hmac(env, chatId);
  const s = await db.prepare('SELECT * FROM tg_state WHERE chat = ?').bind(chat).first();
  return { chat, ...(s || {}) };
}
async function setState(db, st, patch) {
  const s = { lang: st.lang || null, report_user: st.report_user || null, report_until: st.report_until || null, hits: st.hits || 0, hits_t: st.hits_t || 0, ...patch };
  await db.prepare('INSERT OR REPLACE INTO tg_state (chat, lang, report_user, report_until, hits, hits_t) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(st.chat, s.lang, s.report_user, s.report_until, s.hits, s.hits_t).run();
  Object.assign(st, s);
}
const langOf = (st, from) => st.lang || (String((from && from.language_code) || '').startsWith('ru') ? 'ru' : 'uk');

// ---------- ответ на ник ----------
async function answerNick(db, env, chatId, l, nick, reqRefresh) {
  const user = nick.toLowerCase();
  if (isServiceBot(user)) { lang(l); return tgApi(env, 'sendMessage', { chat_id: chatId, text: T('u/{u} — сервисный бот (пишет, когда его позовут). Не проверяем.', { u: nick }) }); }
  const data = await lookup(db, env, user);
  const name = (data.verdict && data.verdict.name) || nick;
  if (data.verdict) return tgApi(env, 'sendMessage', { chat_id: chatId, text: cardText(name, data, l, false), parse_mode: 'HTML', reply_markup: keyboard(name, l, false), disable_web_page_preview: true });
  // в базе нет — в общую очередь; chat id НЕ запоминаем (связки «человек — ник» на сервере нет), человек спросит снова
  const { requestRefresh } = await import('./index.js');
  const q = await requestRefresh(db, nick);
  lang(l);
  const text = cardText(nick, data, l, false).split('\n').slice(0, 2).join('\n') + '\n\n' + esc(q.status === 'limit'
    ? T('Ника нет в общей базе, а очередь проверки на сегодня заполнена — попробуйте завтра.')
    : T('Ника ещё нет в общей базе — поставил в очередь проверки через открытый архив. Пришлите ник ещё раз через час-два. Ваш чат и запросы я не запоминаю.'));
  return tgApi(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
}

// Автоочередь проверила ник (v — вердикт или null при ошибке) → обновить сообщения тех, кто ждал
export async function notifyWaiters(db, env, user, v) {
  if (!env.TG_TOKEN) return;
  const rows = (await db.prepare('SELECT chat_id, message_id, lang FROM tg_wait WHERE user = ?').bind(user).all()).results || [];
  if (!rows.length) return;
  const data = await lookup(db, env, user);
  for (const w of rows) {
    const name = (data.verdict && data.verdict.name) || user;
    if (data.verdict) {
      await tgApi(env, 'editMessageText', { chat_id: w.chat_id, message_id: w.message_id, text: cardText(name, data, w.lang, false), parse_mode: 'HTML', reply_markup: keyboard(name, w.lang, false), disable_web_page_preview: true });
      await db.prepare('DELETE FROM tg_wait WHERE chat_id = ? AND message_id = ?').bind(w.chat_id, w.message_id).run();
    } else if (!v) {
      lang(w.lang);
      await tgApi(env, 'editMessageText', { chat_id: w.chat_id, message_id: w.message_id, parse_mode: 'HTML',
        text: `🐽 <b>u/${esc(name)}</b>\n\n${esc(T('Проверить пока не удалось: архив не ответил полностью. Это не значит «чисто» — повторю позже и обновлю сообщение.'))}` });
    }
  }
}

// ---------- обработка обновления Telegram ----------
export async function handleUpdate(db, env, u) {
  const now = Date.now();
  if (u.callback_query) {
    const cq = u.callback_query, chatId = cq.message && cq.message.chat && cq.message.chat.id, mid = cq.message && cq.message.message_id;
    const st = await state(db, env, chatId), l = langOf(st, cq.from);
    const [kind, arg] = String(cq.data || '').split(':');
    await tgApi(env, 'answerCallbackQuery', { callback_query_id: cq.id });
    if (kind === 'l') { await setState(db, st, { lang: arg === 'ru' ? 'ru' : 'uk' }); return startText(env, chatId, arg === 'ru' ? 'ru' : 'uk'); }
    const nick = String(arg || '');
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(nick)) return null;
    if (kind === 'd' || kind === 'b') {
      const data = await lookup(db, env, nick.toLowerCase());
      if (!data.verdict) return null;
      return tgApi(env, 'editMessageText', { chat_id: chatId, message_id: mid, text: cardText(nick, data, l, kind === 'd'), parse_mode: 'HTML', reply_markup: keyboard(nick, l, kind === 'd'), disable_web_page_preview: true });
    }
    if (kind === 'r') {
      const { requestRefresh } = await import('./index.js');
      const q = await requestRefresh(db, nick);
      lang(l);
      const msg = q.status === 'queued' ? T('Поставил на обновление через архив — пришлите ник ещё раз через час-два. Ваш чат я не запоминаю.')
        : q.status === 'fresh' ? T('Проверено меньше суток назад — данные актуальные.')
        : q.status === 'manual' ? T('Это ручной вердикт владельца — автоматика его не обновляет.')
        : q.status === 'busy' ? T('Уже в очереди на проверку.') : T('Сегодня слишком много запросов на обновление — попробуйте завтра.');
      return tgApi(env, 'sendMessage', { chat_id: chatId, text: msg, reply_to_message_id: mid });
    }
    if (kind === 'e') {
      await setState(db, st, { report_user: nick.toLowerCase(), report_until: now + TG.reportMs });
      lang(l);
      return tgApi(env, 'sendMessage', { chat_id: chatId, text: T('Напишите одним сообщением, что не так с карточкой u/{u}. Владелец получит текст и ник — без вашего имени и номера чата.', { u: nick }), reply_markup: { force_reply: true } });
    }
    return null;
  }
  const m = u.message;
  if (!m || !m.chat || typeof m.text !== 'string') return null;
  const chatId = m.chat.id, text = m.text.trim().slice(0, 2000);
  const st = await state(db, env, chatId), l = langOf(st, m.from);
  if (/^\/start\b|^\/help\b/.test(text)) return startText(env, chatId, l);
  if (/^\/lang\b/.test(text)) return langPick(env, chatId);
  // привязка чата владельца: одноразовый код из секрета TG_CLAIM (после привязки секрет удаляется)
  const om = text.match(/^\/owner\s+(\S{16,})$/);
  // одноразово: если владелец уже привязан, код не действует (перепривязка — удалить строку __owner__ в базе)
  if (om && env.TG_CLAIM && om[1] === env.TG_CLAIM && !(await db.prepare("SELECT 1 FROM tg_state WHERE chat = '__owner__'").first())) {
    await db.prepare("INSERT OR REPLACE INTO tg_state (chat, report_user) VALUES ('__owner__', ?)").bind(String(chatId)).run();
    return tgApi(env, 'sendMessage', { chat_id: chatId, text: '✅ Цей чат тепер отримує повідомлення про помилки в картках.' });
  }
  // ждём текст сообщения об ошибке
  if (st.report_user && st.report_until > now && !text.startsWith('/')) {
    const ru = st.report_user; // setState ниже его обнулит
    await db.prepare('INSERT INTO tg_reports (user, text, t) VALUES (?, ?, ?)').bind(ru, text.slice(0, 1000), now).run();
    await setState(db, st, { report_user: null, report_until: null });
    const owner = await ownerChat(env, db);
    if (owner) await tgApi(env, 'sendMessage', { chat_id: owner, text: `⚠ u/${ru}\n${text.slice(0, 1000)}` });
    lang(l);
    return tgApi(env, 'sendMessage', { chat_id: chatId, text: T('Спасибо! Передал владельцу — он посмотрит.') });
  }
  // лимит запросов с чата
  const fresh = now - (st.hits_t || 0) > HOUR;
  if (!fresh && (st.hits || 0) >= RATE) { lang(l); return tgApi(env, 'sendMessage', { chat_id: chatId, text: T('Слишком много запросов — попробуйте через час.') }); }
  await setState(db, st, { hits: fresh ? 1 : (st.hits || 0) + 1, hits_t: fresh ? now : st.hits_t });
  const tgt = parseTarget(text);
  lang(l);
  if (!tgt) return tgApi(env, 'sendMessage', { chat_id: chatId, text: T('Пришлите ник reddit (например u/name), ссылку на профиль, пост или комментарий.') });
  if (tgt.share) return tgApi(env, 'sendMessage', { chat_id: chatId, text: T('Это короткая ссылка «поделиться» — её не раскрыть без reddit. Откройте её и пришлите полную ссылку или ник.') });
  let nick = tgt.nick;
  if (!nick) {
    const a = await authorOf(env, tgt.comment ? 'comment' : 'post', tgt.comment || tgt.post);
    lang(l);
    if (a.error) return tgApi(env, 'sendMessage', { chat_id: chatId, text: T('Архив сейчас не ответил — не смог узнать автора. Пришлите ник или попробуйте позже.') });
    if (a.none) return tgApi(env, 'sendMessage', { chat_id: chatId, text: T('В архиве нет автора этой записи (удалена или ещё не попала в архив). Пришлите ник.') });
    nick = a.nick;
  }
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(nick)) return tgApi(env, 'sendMessage', { chat_id: chatId, text: T('Пришлите ник reddit (например u/name), ссылку на профиль, пост или комментарий.') });
  return answerNick(db, env, chatId, l, nick);
}
function startText(env, chatId, l) {
  lang(l);
  return tgApi(env, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', disable_web_page_preview: true,
    text: `🐽 <b>${esc(T('Хрюнебот'))}</b>\n\n${esc(T('Пришлите ник reddit, ссылку на профиль, пост или комментарий — покажу карточку из общей базы Хрюнебота: метки, нахрюкометр (оценка по правилам, а не факт), почему так и когда проверено.'))}\n\n${esc(T('Если ника нет в базе — поставлю его в очередь проверки, спросите позже. Ваш чат и запросы не храню. Даты активности и тексты людей не показываю.'))}`,
    reply_markup: { inline_keyboard: [[{ text: 'Українська', callback_data: 'l:uk' }, { text: 'Русский', callback_data: 'l:ru' }]] } });
}
function langPick(env, chatId) {
  return tgApi(env, 'sendMessage', { chat_id: chatId, text: 'Мова / Язык', reply_markup: { inline_keyboard: [[{ text: 'Українська', callback_data: 'l:uk' }, { text: 'Русский', callback_data: 'l:ru' }]] } });
}

// Webhook: Telegram шлёт POST /tg/hook с заголовком секрета (задаётся при setWebhook)
export async function handleWebhook(req, env) {
  if (!env.TG_TOKEN || !env.TG_SECRET) return new Response('off', { status: 404 });
  if (req.headers.get('x-telegram-bot-api-secret-token') !== env.TG_SECRET) return new Response('forbidden', { status: 403 });
  const u = await req.json().catch(() => null);
  if (u) { try { await handleUpdate(env.DB, env, u); } catch (e) { console.log('tg:', e && e.message); } }
  return new Response('ok'); // Telegram всегда получает 200 — иначе будет повторять одно и то же
}
// Владелец: подключить webhook, команды и описание (POST /admin/tg/setup)
export async function setupBot(env, origin) {
  const r1 = await tgApi(env, 'setWebhook', { url: origin + '/tg/hook', secret_token: env.TG_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
  lang('uk');
  await tgApi(env, 'setMyCommands', { commands: [{ command: 'start', description: 'Що вміє бот' }, { command: 'lang', description: 'Мова / Язык' }] });
  await tgApi(env, 'setMyDescription', { description: T('Пришлите ник reddit, ссылку на профиль, пост или комментарий — покажу карточку из общей базы Хрюнебота: метки, нахрюкометр (оценка по правилам, а не факт), почему так и когда проверено.') + '\n\n' + T('Чат и запросы не храню. Не хотите светить Telegram — пользуйтесь расширением Хрюнебота, ему Telegram не нужен.') });
  // проверка секретов: токен — getMe; TG_OWNER — пробное сообщение владельцу (сюда будут приходить ошибки)
  const me = await tgApi(env, 'getMe', {});
  const owner = await ownerChat(env, env.DB);
  const ping = owner ? await tgApi(env, 'sendMessage', { chat_id: owner, text: '✅ Хрюнебот підключено. Сюди приходитимуть повідомлення про помилки в картках.' }) : null;
  return { webhook: !!(r1 && r1.ok), error: r1 && r1.description, bot: me && me.ok ? me.result.username : null,
    owner: owner ? (ping && ping.ok ? 'ok' : 'не доставлено: ' + ((ping && ping.description) || '?')) : 'TG_OWNER без числа' };
}
// Чистка: старые ожидания и состояния
export async function tgCleanup(db, now = Date.now()) {
  await db.batch([
    db.prepare('DELETE FROM tg_wait'), // chat id больше не храним — подчищаем остатки старой версии
    db.prepare("DELETE FROM tg_state WHERE COALESCE(hits_t, 0) < ? AND lang IS NULL AND chat != '__owner__'").bind(now - DAY),
  ]);
}
