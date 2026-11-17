// Reddit Tagger — общий сервер для групп (Cloudflare Workers + D1).
//
// Группа: создатель получает код приглашения, остальные входят по коду.
// Метка группы показывается у ника, когда её поставили не меньше min_votes участников.

import { runAutoQueue, autoMode } from './autoqueue.js';
import { syncRoutes } from './sync.js';
import { handleWebhook, notifyWaiters, setupBot, tgCleanup } from './bot.js';
import { acctOf, newCode, trustStatus, trustTagMin, trustComplaintMin, VOTER_JOIN, TRUSTED_JOIN, PERSON, TRUST, normNick, approvePending } from './trust.js';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization,x-admin-key',
};
const DAY = 86400000;
const DAILY_TAG_LIMIT = 1000; // меток в сутки на участника
const DAILY_COMPLAINT_LIMIT = 300; // жалоб в сутки на участника
const USER_RE = /^[A-Za-z0-9_-]{1,32}$/;
// Вердикты автопроверки: только известные коды меток; «clean» — проверен, ничего не нашли (чтобы другие не перепроверяли).
const VERDICT_TAGS = new Set(['kons', 'kons?', 'homedown', 'ork', 'ork?', 'clown', 'clown?', 'watch', 'watch?', 'debater', 'deb_ork', 'deb_clown', 'deb_watch', 'novoreg', 'hidden', 'clean']);
const VERDICT_TTL = 30 * DAY;
const ALPH = 'abcdefghjkmnpqrstuvwxyz23456789';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } });

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
const fail = (status, msg) => { throw new HttpError(status, msg); };

const rnd = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => ALPH[b % ALPH.length]).join('');
async function sha(s) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const cleanTag = (t) => String(t ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
const cleanSub = (s) => (s ? String(s).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 30) : '') || null;
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

async function auth(db, req) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) fail(401, 'Нет токена');
  const row = await db
    .prepare('SELECT m.token_hash, m.blocked, g.id, g.name, g.code, g.min_votes FROM members m JOIN groups g ON g.id = m.group_id WHERE m.token_hash = ?')
    .bind(await sha(token))
    .first();
  if (!row) fail(401, 'Токен не найден — войдите в группу заново');
  return { member: row.token_hash, blocked: !!row.blocked, group: { id: row.id, name: row.name, code: row.code, minVotes: row.min_votes } };
}
// п.15: устройство, отключённое сменой ключа синхронизации, новых голосов и жалоб не шлёт (принятые остаются в счёте)
function notBlocked(a) {
  if (a.blocked) fail(403, 'Устройство отключено сменой ключа синхронизации — введите новый ключ');
}

// Все токены той же личности синхронизации (п.15), включая сам токен; без синхронизации — только он.
// И все установки того же подтверждённого аккаунта (acct) — в т.ч. отключённые сменой ключа: их принятые голоса считаются,
// пока личность их не поменяет. Параметры: member, member, member.
const SAME_PERSON = `SELECT ? UNION SELECT token_hash FROM sync_devices WHERE ident = (SELECT ident FROM sync_devices WHERE token_hash = ?)
  UNION SELECT token_hash FROM members WHERE acct IS NOT NULL AND acct = (SELECT acct FROM members WHERE token_hash = ?)`;
// п.16: насколько архив отстаёт (общий замер автоочереди по r/tjournal_refugees). null — замера ещё нет / устарел.
export async function archiveLag(db) {
  const st = await db.prepare('SELECT newest, measured FROM archive_state WHERE id = 1').first().catch(() => null);
  if (!st || !st.newest || Date.now() - st.measured > 6 * 3600000) return null;
  return { lagH: Math.max(0, Math.round((st.measured - st.newest) / 3600000)), measured: toHour(st.measured) };
}
const REFRESH_DAY = 300;
// Поставить ник на обновление. Возвращает { status: 'queued' | 'fresh' | 'manual' | 'busy' | 'limit' | 'bad' }
export async function requestRefresh(db, raw) {
  const name = String(raw || '').replace(/^\/?u\//i, '');
  if (!USER_RE.test(name)) return { status: 'bad' };
  const user = name.toLowerCase(), now = Date.now();
  const v = await db.prepare('SELECT checked, evidence FROM verdicts WHERE user = ?').bind(user).first();
  if (v) {
    let by = 'auto'; try { by = (JSON.parse(v.evidence || '{}') || {}).by || 'auto'; } catch { /* старый формат */ }
    if (by === 'manual') return { status: 'manual' };
    if (now - v.checked < 24 * 3600000) return { status: 'fresh', checked: toDay(v.checked) };
  }
  const q = await db.prepare('SELECT status FROM queue WHERE user = ?').bind(user).first();
  if (q && (q.status === 'refresh' || q.status === 'new')) return { status: 'busy' };
  const day = await db.prepare("SELECT COUNT(*) n FROM queue WHERE status = 'refresh' AND last > ?").bind(now - 86400000).first();
  if (day && day.n >= REFRESH_DAY) return { status: 'limit' };
  await db.prepare(`INSERT INTO queue (user, name, first, last, reports, status) VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(user) DO UPDATE SET status = excluded.status, last = excluded.last, tries = 0, lease = 0, err = NULL`)
    .bind(user, name, now, now, v ? 'refresh' : 'new').run();
  return { status: 'queued' };
}
const PUBLIC = 'public'; // общий слой для всех пользователей: жалобы + базовые метки
// В общий слой идут только базовые метки (свои — нет); видны, когда метку поставили 3+ разных человека (владелец, 09.11).
const PUBLIC_TAGS = new Set(['зрадойоб', 'орк', 'новорег', 'консерва']);
const PUBLIC_TAG_MIN = 3;
const PUBLIC_TAG_LIMIT = 200; // меток в сутки на участника общего слоя
// Очередь новых ников (1.3.80): не больше 30 за раз и 200 в сутки от участника; предварительные цифры — до 1000 символов.
const QUEUE_BATCH = 30, QUEUE_DAY = 200, QUEUE_EV_MAX = 1000;
const JOINS_PER_IP_DAY = 5;

// Анонимность жалобщиков: время храним грубо, чтобы нельзя было сопоставить
// «кто когда сидел на reddit» или «какой IP вошёл → какой участник появился».
const HOUR = 3600000;
const toDay = (t) => Math.floor(t / DAY) * DAY;
const toHour = (t) => Math.floor(t / HOUR) * HOUR;

// Не больше 5 вступлений/групп в сутки с одного IP. Хэш IP солится текущей датой,
// поэтому завтра тот же адрес даст другой хэш — связать IP между днями нельзя.
async function checkJoinRate(db, req) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const day = toDay(Date.now());
  const h = await sha(`rt-salt:${day}:${ip}`);
  await db.prepare('DELETE FROM joins WHERE created < ?').bind(day).run(); // вчерашние записи не нужны
  const r = await db.prepare('SELECT COUNT(*) n FROM joins WHERE ip_hash = ?').bind(h).first();
  if (r.n >= JOINS_PER_IP_DAY) fail(429, 'Слишком много новых входов с этого адреса, попробуйте завтра');
  await db.prepare('INSERT INTO joins (ip_hash, created) VALUES (?, ?)').bind(h, day).run();
}

const notPublic = (group) => { if (group.id === PUBLIC) fail(403, 'В общем слое только жалобы'); };

async function addMember(db, groupId) {
  const token = rnd(32);
  await db.prepare('INSERT INTO members (token_hash, group_id, created) VALUES (?, ?, ?)').bind(await sha(token), groupId, toDay(Date.now())).run();
  return token;
}

// ---------- админка владельца ----------
// Владелец видит не людей, а постоянный обезличенный номер участника («Ж-3fa9c1»),
// чтобы находить спамеров и стирать их жалобы. IP и время входа не раскрываются.
// Ключ админа: сервер хранит только его sha256 в таблице admin (как пароль на сайте).
// Номера жалобщиков солятся этим хэшем, поэтому без базы их не пересчитать.
async function adminAuth(db, req) {
  const key = (req.headers.get('x-admin-key') || '').trim();
  const row = await db.prepare('SELECT key_hash FROM admin WHERE id = 1').first();
  if (!row) fail(403, 'Ключ админа на сервере не задан');
  if (key.length < 16 || (await sha('admin:' + key)) !== row.key_hash) fail(403, 'Неверный ключ админа');
  return row.key_hash;
}
const pseudo = async (salt, member) => 'Ж-' + (await sha('who:' + salt + member)).slice(0, 6);

async function adminGroup(db, code) {
  const c = String(code || PUBLIC).trim().toLowerCase();
  const g = await db.prepare('SELECT id, name, code FROM groups WHERE code = ?').bind(c).first();
  if (!g) fail(404, 'Группа не найдена');
  return g;
}

const routes = {
  'GET /': async () => json({ ok: true, app: 'reddit-tagger' }),

  // Создать группу
  'POST /groups': async (db, body, req) => {
    await checkJoinRate(db, req);
    const name = String(body.name || '').trim().slice(0, 60) || 'Моя группа';
    const minVotes = Math.min(Math.max(parseInt(body.minVotes) || 2, 1), 50);
    const id = rnd(12);
    const code = rnd(10);
    await db.prepare('INSERT INTO groups (id, name, code, min_votes, created) VALUES (?, ?, ?, ?, ?)').bind(id, name, code, minVotes, Date.now()).run();
    const token = await addMember(db, id);
    return json({ token, group: { name, code, minVotes } });
  },

  // Вступить по коду
  'POST /join': async (db, body, req) => {
    const code = String(body.code || '').trim().toLowerCase();
    const g = await db.prepare('SELECT id, name, code, min_votes FROM groups WHERE code = ?').bind(code).first();
    if (!g) fail(404, 'Группа с таким кодом не найдена');
    await checkJoinRate(db, req);
    const token = await addMember(db, g.id);
    return json({ token, group: { name: g.name, code: g.code, minVotes: g.min_votes } });
  },

  'GET /me': async (db, _b, req) => {
    const { group } = await auth(db, req);
    const m = await db.prepare('SELECT COUNT(*) n FROM members WHERE group_id = ?').bind(group.id).first();
    return json({ group, members: m.n });
  },

  // Поставить свои метки: { items: [{ user, tags: [...], sub }] } — заменяет прежние метки этого участника на юзера.
  'POST /vote': async (db, body, req) => {
    const a = await auth(db, req); notBlocked(a);
    const { member, group } = a;
    const pub = group.id === PUBLIC;
    const items = (Array.isArray(body.items) ? body.items : [body]).slice(0, 100);
    // общий слой: базовые метки — от всех; НОВЫЕ (свои) — только от довірених (владелец 13.11)
    const canNew = pub && !!(await db.prepare('SELECT 1 FROM members m JOIN trusted t ON t.acct = m.acct AND t.revoked IS NULL WHERE m.token_hash = ?').bind(member).first());
    const used = await db.prepare('SELECT COUNT(*) n FROM votes WHERE member = ? AND created > ?').bind(member, Date.now() - DAY).first();
    let budget = (pub ? PUBLIC_TAG_LIMIT : DAILY_TAG_LIMIT) - used.n;
    const now = Date.now();
    const stmts = [];
    for (const it of items) {
      const name = String(it.user || '').replace(/^\/?u\//i, '');
      if (!USER_RE.test(name)) continue;
      const user = name.toLowerCase();
      const tags = [...new Set((it.tags || []).map(cleanTag).filter((t) => t && (!pub || PUBLIC_TAGS.has(t) || canNew)))].slice(0, 10);
      // п.15: голос — личности, а не устройства: правка с любого её устройства сразу заменяет голоса всех её устройств
      // (снял метку на телефоне — комп, даже выключенный, больше не голосует)
      stmts.push(db.prepare(`DELETE FROM votes WHERE group_id = ? AND user = ? AND member IN (${SAME_PERSON})`).bind(group.id, user, member, member, member));
      for (const tag of tags) {
        if (budget-- <= 0) fail(429, 'Лимит меток на сегодня исчерпан');
        stmts.push(db.prepare('INSERT INTO votes (group_id, member, user, name, tag, sub, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(group.id, member, user, name, tag, cleanSub(it.sub), now));
      }
    }
    if (stmts.length) await db.batch(stmts);
    return json({ ok: true });
  },

  // Метки группы для списка ников: { users: [...] } → { users: { ник: { метка: голосов } } }
  'POST /lookup': async (db, body, req, env) => {
    const { group } = await auth(db, req);
    const pub = group.id === PUBLIC; // общий слой: базовые метки и жалобы — установки 7+ дней, один человек = один голос; новые метки — только довірені
    const names = [...new Set((body.users || []).map((u) => String(u).toLowerCase()).filter((u) => USER_RE.test(u)))].slice(0, 400);
    const out = {};
    const complaints = {};
    for (const part of chunk(names, pub ? 45 : 90)) { // у D1 лимит 100 параметров на запрос (в общем слое ники дважды)
      const ph = part.map(() => '?').join(',');
      const [v, c] = await db.batch(pub ? [
        // базовые метки — любые установки 7+ дней (один человек = один голос), новые — только довірені аккаунты
        db.prepare(`SELECT v.user, v.tag, COUNT(DISTINCT ${PERSON}) c FROM votes v ${VOTER_JOIN('v', env)}
            WHERE v.group_id = ? AND v.user IN (${ph}) AND v.tag IN ('зрадойоб', 'орк', 'новорег', 'консерва') GROUP BY v.user, v.tag HAVING c >= ?
          UNION ALL SELECT v.user, v.tag, COUNT(DISTINCT tm.acct) c FROM votes v ${TRUSTED_JOIN('v')}
            WHERE v.group_id = ? AND v.user IN (${ph}) AND v.tag NOT IN ('зрадойоб', 'орк', 'новорег', 'консерва') GROUP BY v.user, v.tag HAVING c >= ?`)
          .bind(group.id, ...part, trustTagMin(env), group.id, ...part, trustTagMin(env)),
        // общий слой: один аккаунт = ОДИН голос против ника (n = p) — повторные жалобы/причины не добавляют голосов
        db.prepare(`SELECT c.user, COUNT(DISTINCT ${PERSON}) n, COUNT(DISTINCT ${PERSON}) p FROM complaints c ${VOTER_JOIN('c', env)}
            WHERE c.group_id = ? AND c.user IN (${ph}) GROUP BY c.user HAVING p >= ?`).bind(group.id, ...part, trustComplaintMin(env)),
      ] : [
        db.prepare(`SELECT user, tag, COUNT(*) c FROM votes WHERE group_id = ? AND user IN (${ph}) GROUP BY user, tag HAVING c >= ?`).bind(group.id, ...part, group.minVotes),
        db.prepare(`SELECT user, COUNT(*) n, COUNT(DISTINCT member) p FROM complaints WHERE group_id = ? AND user IN (${ph}) GROUP BY user HAVING p >= ?`)
          .bind(group.id, ...part, 1),
      ]);
      for (const r of v.results) (out[r.user] ??= {})[r.tag] = r.c;
      for (const r of c.results) complaints[r.user] = { n: r.n, p: r.p };
    }
    // Вердикты автопроверки (выгрузил владелец) — общие для всех, независимо от группы.
    const verdicts = {};
    const now = Date.now();
    for (const part of chunk(names, 90)) {
      const ph = part.map(() => '?').join(',');
      const r = await db.prepare(`SELECT user, tags, evidence, checked, upd_fail FROM verdicts WHERE expires > ? AND user IN (${ph})`).bind(now, ...part).all();
      for (const x of r.results) {
        try { verdicts[x.user] = { tags: JSON.parse(x.tags), ev: x.evidence ? JSON.parse(x.evidence) : null, checked: toDay(x.checked), ...(x.upd_fail ? { updFail: toDay(x.upd_fail) } : {}) }; } catch { /* битая строка — пропускаем */ }
      }
    }
    return json({ users: out, complaints, verdicts, minVotes: pub ? trustTagMin(env) : group.minVotes, trusted: pub });
  },

  // Вердикты владельца — открыто, без входа (это публичные выводы из публичных данных reddit):
  // { users: [...] } → { verdicts: { ник: { tags, ev, checked } } }
  'POST /verdicts': async (db, body) => {
    const names = [...new Set((body.users || []).map((u) => String(u).toLowerCase()).filter((u) => USER_RE.test(u)))].slice(0, 400);
    const verdicts = {};
    const now = Date.now();
    for (const part of chunk(names, 90)) {
      const ph = part.map(() => '?').join(',');
      const r = await db.prepare(`SELECT user, tags, evidence, checked, upd_fail FROM verdicts WHERE expires > ? AND user IN (${ph})`).bind(now, ...part).all();
      for (const x of r.results) {
        try { verdicts[x.user] = { tags: JSON.parse(x.tags), ev: x.evidence ? JSON.parse(x.evidence) : null, checked: toDay(x.checked), ...(x.upd_fail ? { updFail: toDay(x.upd_fail) } : {}) }; } catch { /* битая строка */ }
      }
    }
    return json({ verdicts, archive: await archiveLag(db) });
  },
  // п.16 / бот: «перевірити актуальність» — поставить ник на обновление через архив (без входа, как /verdicts).
  // Не чаще раза в сутки на ник; ручной вердикт владельца не обновляется; всего не больше REFRESH_DAY запросов в сутки.
  'POST /refresh': async (db, body) => json(await requestRefresh(db, body && body.user)),

  // Очередь новых ников: { items: [{ user, tags, ev }] } — ники, которые расширение проверило само и которых нет на сервере.
  // Только общий слой (токен выдаётся автоматически). Метки/цифры — предварительные: не публикуются, только подсказка владельцу.
  // Один ник — одна строка; от одного участника ник засчитывается один раз.
  'POST /queue': async (db, body, req) => {
    const { member, group } = await auth(db, req);
    if (group.id !== PUBLIC) fail(403, 'Только общий слой');
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, QUEUE_BATCH);
    const used = await db.prepare('SELECT COUNT(*) n FROM queue_rep WHERE member = ? AND created > ?').bind(member, Date.now() - DAY).first();
    let budget = QUEUE_DAY - used.n;
    const now = Date.now();
    const out = { added: 0, dup: 0, known: 0, skipped: 0 };
    const seen = new Set();
    for (const it of items) {
      const name = String(it.user || '').replace(/^\/?u\//i, '');
      if (!USER_RE.test(name)) { out.skipped++; continue; }
      const user = name.toLowerCase();
      if (seen.has(user)) { out.dup++; continue; }
      seen.add(user);
      if (budget <= 0) { out.skipped++; continue; }
      // уже есть действующий вердикт — в очередь не нужно
      const v = await db.prepare('SELECT 1 FROM verdicts WHERE user = ? AND expires > ?').bind(user, now).first();
      if (v) { out.known++; continue; }
      const rep = await db.prepare('INSERT OR IGNORE INTO queue_rep (user, member, created) VALUES (?, ?, ?)').bind(user, member, now).run();
      const fresh = (rep.meta?.changes || 0) > 0;
      if (fresh) budget--;
      const q = await db.prepare('SELECT status FROM queue WHERE user = ?').bind(user).first();
      if (q) {
        out.dup++;
        if (fresh) await db.prepare('UPDATE queue SET reports = reports + 1, last = ? WHERE user = ?').bind(now, user).run();
        continue;
      }
      const tags = [...new Set((it.tags || []).map(String).filter((t) => VERDICT_TAGS.has(t)))];
      let ev = null;
      try { ev = it.ev ? JSON.stringify(it.ev) : null; } catch { ev = null; }
      if (ev && ev.length > QUEUE_EV_MAX) ev = null;
      await db.prepare('INSERT INTO queue (user, name, first, last, reports, pre_tags, pre_ev, status) VALUES (?, ?, ?, ?, 1, ?, ?, ?)')
        .bind(user, name, now, now, JSON.stringify(tags), ev, 'new').run();
      out.added++;
    }
    return json({ ok: true, ...out });
  },

  // Жалоба на пост/коммент: { user, thing, sub, reason, link, undo? }
  'POST /complain': async (db, body, req, env) => {
    const a = await auth(db, req); notBlocked(a);
    const { member, group } = a;
    const name = String(body.user || '').replace(/^\/?u\//i, '');
    if (!USER_RE.test(name)) fail(400, 'Некорректный ник');
    const user = name.toLowerCase();
    const thing = String(body.thing || '').slice(0, 30) || 'manual-' + rnd(10);
    if (body.undo) {
      await db.prepare(`DELETE FROM complaints WHERE group_id = ? AND user = ? AND thing = ? AND member IN (${SAME_PERSON})`).bind(group.id, user, thing, member, member, member).run();
      return json({ ok: true });
    }
    const used = await db.prepare('SELECT COUNT(*) n FROM complaints WHERE member = ? AND created > ?').bind(member, Date.now() - DAY).first();
    if (used.n >= DAILY_COMPLAINT_LIMIT) fail(429, 'Лимит жалоб на сегодня исчерпан');
    const link = /^https:\/\/(www\.|old\.)?reddit\.com\//.test(String(body.link || '')) ? String(body.link).slice(0, 300) : null;
    await db
      .prepare('INSERT OR IGNORE INTO complaints (group_id, member, user, name, thing, sub, reason, link, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(group.id, member, user, name, thing, cleanSub(body.sub), cleanTag(body.reason) || null, link, toHour(Date.now()))
      .run();
    const c = group.id === PUBLIC
      ? await db.prepare(`SELECT COUNT(DISTINCT ${PERSON}) n, COUNT(DISTINCT ${PERSON}) p FROM complaints c ${VOTER_JOIN('c', env)} WHERE c.group_id = ? AND c.user = ?`).bind(group.id, user).first()
      : await db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT member) p FROM complaints WHERE group_id = ? AND user = ?').bind(group.id, user).first();
    const hidden = group.id === PUBLIC && c.p < trustComplaintMin(env); // ниже порога чужие жалобы не раскрываем
    return json({ ok: true, complaints: hidden ? { n: 0, p: 0 } : { n: c.n, p: c.p } });
  },

  // Встречи: { items: [{ user, sub, thing }] }. Засчитываются только юзеры, у которых в группе есть метки.
  'POST /sightings': async (db, body, req) => {
    const { group } = await auth(db, req);
    notPublic(group);
    const now = Date.now();
    const stmts = [];
    for (const it of (body.items || []).slice(0, 200)) {
      const user = String(it.user || '').toLowerCase();
      const thing = String(it.thing || '').slice(0, 30);
      const sub = cleanSub(it.sub);
      if (!USER_RE.test(user) || !thing || !sub) continue;
      stmts.push(
        db.prepare('INSERT OR IGNORE INTO sightings (group_id, user, thing, sub, created) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM votes WHERE group_id = ? AND user = ?) OR EXISTS (SELECT 1 FROM complaints WHERE group_id = ? AND user = ?)')
          .bind(group.id, user, thing, sub, now, group.id, user, group.id, user),
      );
    }
    if (stmts.length) await db.batch(stmts);
    return json({ ok: true, n: stmts.length });
  },

  // Все жалобы группы (последние 1000), с пометкой, какие мои.
  'GET /complaints': async (db, _b, req, env) => {
    const { member, group } = await auth(db, req);
    // В общем слое: мои жалобы + жалобы засчитанных установок (7+ дней) на тех, на кого пожаловались минимум N разных людей.
    const pubSql = `SELECT member, user, name, thing, sub, reason, link, created FROM complaints
        WHERE group_id = ?1 AND (member = ?2 OR (
          member IN (SELECT c2.member FROM complaints c2 ${VOTER_JOIN('c2', env)} WHERE c2.group_id = ?1)
          AND user IN (SELECT c.user FROM complaints c ${VOTER_JOIN('c', env)} WHERE c.group_id = ?1 GROUP BY c.user HAVING COUNT(DISTINCT ${PERSON}) >= ?3)))
        ORDER BY created DESC, user, thing LIMIT 1000`;
    const grpSql = `SELECT member, user, name, thing, sub, reason, link, created FROM complaints
        WHERE group_id = ?1 AND (member = ?2 OR user IN (SELECT user FROM complaints WHERE group_id = ?1 GROUP BY user HAVING COUNT(DISTINCT member) >= ?3))
        ORDER BY created DESC, user, thing LIMIT 1000`; // не по порядку вставки, чтобы не выдавать очерёдность
    const { results } = await db
      .prepare(group.id === PUBLIC ? pubSql : grpSql)
      .bind(group.id, member, group.id === PUBLIC ? trustComplaintMin(env) : 1)
      .all();
    return json({
      complaints: results.map((r) => ({
        user: r.user, name: r.name, thing: r.thing, sub: r.sub, reason: r.reason, link: r.link, created: toDay(r.created),
        mine: r.member === member,
      })),
    });
  },

  // ---------- админка (заголовок x-admin-key) ----------

  // Все жалобы группы с обезличенным номером жалобщика. ?group=код (по умолчанию общий слой).
  'GET /admin/complaints': async (db, _b, req) => {
    const salt = await adminAuth(db, req);
    const g = await adminGroup(db, new URL(req.url).searchParams.get('group'));
    const { results } = await db
      .prepare('SELECT member, name, thing, sub, reason, link, created FROM complaints WHERE group_id = ? ORDER BY created DESC, user, thing LIMIT 5000')
      .bind(g.id)
      .all();
    const ids = new Map();
    for (const r of results) if (!ids.has(r.member)) ids.set(r.member, await pseudo(salt, r.member));
    const per = {};
    const rows = results.map((r) => {
      const who = ids.get(r.member);
      per[who] = (per[who] || 0) + 1;
      return { who, name: r.name, thing: r.thing, sub: r.sub, reason: r.reason, link: r.link, created: toDay(r.created) };
    });
    // Метки участников (в общем слое — только базовые), чтобы видеть накрутку
    const vr = await db.prepare('SELECT member, name, tag, created FROM votes WHERE group_id = ? ORDER BY created DESC, user, tag LIMIT 5000').bind(g.id).all();
    const votes = [];
    for (const r of vr.results) {
      if (!ids.has(r.member)) ids.set(r.member, await pseudo(salt, r.member));
      const who = ids.get(r.member);
      per[who] = (per[who] || 0) + 1;
      votes.push({ who, name: r.name, tag: r.tag, created: toDay(r.created) });
    }
    const members = await db.prepare('SELECT COUNT(*) n FROM members WHERE group_id = ?').bind(g.id).first();
    return json({ group: { name: g.name, code: g.code }, members: members.n, complaints: rows, votes, perWho: per });
  },

  // Стереть все жалобы и метки одного участника (спамер): { who: 'Ж-3fa9c1', group? }
  'POST /admin/purge': async (db, body, req) => {
    const salt = await adminAuth(db, req);
    const g = await adminGroup(db, body.group);
    const { results } = await db.prepare('SELECT member FROM complaints WHERE group_id = ?1 UNION SELECT member FROM votes WHERE group_id = ?1').bind(g.id).all();
    let removed = 0;
    for (const r of results) {
      if ((await pseudo(salt, r.member)) !== body.who) continue;
      const [a, b] = await db.batch([
        db.prepare('DELETE FROM complaints WHERE group_id = ? AND member = ?').bind(g.id, r.member),
        db.prepare('DELETE FROM votes WHERE group_id = ? AND member = ?').bind(g.id, r.member),
      ]);
      removed += (a.meta?.changes || 0) + (b.meta?.changes || 0);
    }
    return json({ ok: true, removed });
  },

  // Выгрузить вердикты автопроверки (только владелец): { items: [{ user, tags: ['kons', …], evidence: {…} }] }
  // Повторная выгрузка того же ника заменяет вердикт и продлевает его ещё на 30 дней.
  'POST /admin/verdicts': async (db, body, req) => {
    await adminAuth(db, req);
    const now = Date.now();
    const stmts = [];
    for (const it of (Array.isArray(body.items) ? body.items : []).slice(0, 200)) {
      const name = String(it.user || '').replace(/^\/?u\//i, '');
      if (!USER_RE.test(name)) continue;
      const tags = [...new Set((it.tags || []).map(String).filter((t) => VERDICT_TAGS.has(t)))];
      if (!tags.length) continue;
      let ev = null;
      try { ev = it.evidence ? JSON.stringify(it.evidence) : null; } catch { ev = null; }
      if (ev && ev.length > 2000) ev = null; // только цифры, без длинных текстов
      // Три даты (1.3.89, владелец + ГПТ): checked — последнее реальное сканирование (присылает скрипт, не позже «сейчас»;
      // нет — значит, сканировали сейчас), updated — когда записали/поменяли вердикт, expires — срок хранения от записи.
      // Перезаливка по новым правилам не «омолаживает» проверку.
      const c = Number(it.checked);
      const checked = Number.isFinite(c) && c > 0 && c <= now ? Math.floor(c) : now;
      // ручной вердикт владельца (п.11) пакетная заливка (check-tj, перезаливки) НЕ трогает
      stmts.push(db.prepare(`INSERT INTO verdicts (user, name, tags, evidence, checked, updated, expires) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(user) DO UPDATE SET name = excluded.name, tags = excluded.tags, evidence = excluded.evidence, checked = excluded.checked,
            updated = excluded.updated, expires = excluded.expires, upd_fail = NULL
          WHERE COALESCE(json_extract(verdicts.evidence, '$.by'), 'auto') != 'manual'`)
        .bind(name.toLowerCase(), name, JSON.stringify(tags), ev, checked, now, now + VERDICT_TTL));
    }
    await db.prepare('DELETE FROM verdicts WHERE expires < ?').bind(now).run(); // просроченные чистим заодно
    if (stmts.length) await db.batch(stmts);
    return json({ ok: true, saved: stmts.length });
  },

  // п.11 Ручной вердикт владельца (панель /panel/): посмотреть ник — вердикт + ручная пометка (причина видна ТОЛЬКО владельцу)
  'GET /admin/verdict': async (db, _b, req) => {
    await adminAuth(db, req);
    const user = String(new URL(req.url).searchParams.get('user') || '').trim().replace(/^.*reddit\.com\/(?:u|user)\//i, '').replace(/^\/?u\//i, '').replace(/[/?#].*$/, '').toLowerCase();
    if (!USER_RE.test(user)) fail(400, 'Некорректный ник');
    const [v, m, q] = await db.batch([
      db.prepare('SELECT name, tags, evidence, checked, updated, expires, upd_fail FROM verdicts WHERE user = ?').bind(user),
      db.prepare('SELECT reason, prev_tags, t FROM verdict_manual WHERE user = ?').bind(user),
      db.prepare('SELECT status, checked, err FROM queue WHERE user = ?').bind(user),
    ]);
    const r = v.results[0], mm = m.results[0];
    return json({ user, verdict: r ? { name: r.name, tags: JSON.parse(r.tags), ev: r.evidence ? JSON.parse(r.evidence) : null, checked: r.checked,
      updated: r.updated, expires: r.expires, updFail: r.upd_fail || null } : null,
      manual: mm ? { reason: mm.reason, prevTags: mm.prev_tags ? JSON.parse(mm.prev_tags) : null, t: mm.t } : null, queue: q.results[0] || null });
  },
  // Поставить ручной вердикт: { user, tags, reason }. Цифры автопроверки сохраняются (окно ника объясняет метку ими),
  // ev.by = 'manual' — автоматика (обновление, продление, check-tj) его не перезаписывает. Живёт год.
  'POST /admin/verdict/manual': async (db, body, req) => {
    await adminAuth(db, req);
    const name = String(body.user || '').replace(/^\/?u\//i, '');
    if (!USER_RE.test(name)) fail(400, 'Некорректный ник');
    const user = name.toLowerCase(), now = Date.now();
    const tags = [...new Set((Array.isArray(body.tags) ? body.tags : []).map(String).filter((t) => VERDICT_TAGS.has(t)))];
    if (!tags.length) fail(400, 'Нужна хотя бы одна метка (или clean)');
    if (tags.includes('clean') && tags.length > 1) fail(400, '«clean» — только без других меток');
    const reason = String(body.reason || '').trim().slice(0, 300);
    const old = await db.prepare('SELECT name, tags, evidence, checked FROM verdicts WHERE user = ?').bind(user).first();
    let ev = {};
    try { ev = old && old.evidence ? JSON.parse(old.evidence) : {}; } catch { ev = {}; }
    const wasManual = ev.by === 'manual';
    ev.by = 'manual';
    let evs = JSON.stringify(ev);
    if (evs.length > 2000) evs = JSON.stringify({ by: 'manual' });
    await db.batch([
      db.prepare(`INSERT INTO verdicts (user, name, tags, evidence, checked, updated, expires, upd_fail) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(user) DO UPDATE SET tags = excluded.tags, evidence = excluded.evidence, updated = excluded.updated, expires = excluded.expires, upd_fail = NULL`)
        .bind(user, (old && old.name) || name, JSON.stringify(tags), evs, (old && old.checked) || now, now, now + 365 * DAY),
      // «как было» запоминаем только при ПЕРВОМ ручном решении (повторная правка не затирает автоматический оригинал)
      db.prepare(`INSERT INTO verdict_manual (user, reason, prev_tags, t) VALUES (?, ?, ?, ?)
          ON CONFLICT(user) DO UPDATE SET reason = excluded.reason, t = excluded.t`)
        .bind(user, reason || null, wasManual ? null : (old ? old.tags : null), now),
    ]);
    return json({ ok: true, user, tags });
  },
  // Снять ручное решение: вернуть автоматике. Метки — как были до ручного решения, и ник — в очередь на перепроверку.
  'POST /admin/verdict/auto': async (db, body, req) => {
    await adminAuth(db, req);
    const user = String(body.user || '').replace(/^\/?u\//i, '').toLowerCase();
    if (!USER_RE.test(user)) fail(400, 'Некорректный ник');
    const now = Date.now();
    const [v, m] = await db.batch([
      db.prepare('SELECT name, tags, evidence FROM verdicts WHERE user = ?').bind(user),
      db.prepare('SELECT prev_tags FROM verdict_manual WHERE user = ?').bind(user),
    ]);
    const r = v.results[0];
    if (!r) fail(404, 'Вердикта нет');
    let ev = {};
    try { ev = r.evidence ? JSON.parse(r.evidence) : {}; } catch { ev = {}; }
    ev.by = 'auto';
    const prev = m.results[0] && m.results[0].prev_tags;
    await db.batch([
      db.prepare('UPDATE verdicts SET tags = ?, evidence = ?, updated = ?, expires = ? WHERE user = ?')
        .bind(prev || r.tags, JSON.stringify(ev), now, now + VERDICT_TTL, user),
      db.prepare('DELETE FROM verdict_manual WHERE user = ?').bind(user),
      db.prepare(`INSERT INTO queue (user, name, first, last, reports, status) VALUES (?, ?, ?, ?, 0, 'refresh')
          ON CONFLICT(user) DO UPDATE SET status = 'refresh', lease = 0`).bind(user, r.name, now, now),
    ]);
    return json({ ok: true, user, tags: JSON.parse(prev || r.tags) });
  },
  // Список ручных решений
  'GET /admin/verdicts/manual': async (db, _b, req) => {
    await adminAuth(db, req);
    const { results } = await db.prepare(`SELECT m.user, v.name, v.tags, m.reason, m.t FROM verdict_manual m LEFT JOIN verdicts v ON v.user = m.user ORDER BY m.t DESC LIMIT 500`).all();
    return json({ items: results.map((x) => ({ user: x.user, name: x.name || x.user, tags: x.tags ? JSON.parse(x.tags) : [], reason: x.reason, t: x.t })) });
  },

  // Снять вердикт с ника (только владелец): { user }
  'POST /admin/verdicts/delete': async (db, body, req) => {
    await adminAuth(db, req);
    const user = String(body.user || '').replace(/^\/?u\//i, '').toLowerCase();
    if (!USER_RE.test(user)) fail(400, 'Некорректный ник');
    const r = await db.prepare('DELETE FROM verdicts WHERE user = ?').bind(user).run();
    return json({ ok: true, removed: r.meta?.changes || 0 });
  },

  // Очередь для проверки (только владелец): ?status=new|error&limit=N. Сначала те, у кого расширение что-то нашло,
  // потом — кого прислало больше людей; «чистые» по предварительной проверке — в конце. Ники с действующим вердиктом не отдаём.
  'GET /admin/queue': async (db, _b, req) => {
    await adminAuth(db, req);
    const p = new URL(req.url).searchParams;
    const status = ['new', 'error', 'checked'].includes(p.get('status')) ? p.get('status') : 'new';
    const limit = Math.min(Math.max(parseInt(p.get('limit')) || 200, 1), 1000);
    const { results } = await db.prepare(`SELECT q.name, q.reports, q.pre_tags, q.first, q.err FROM queue q
        WHERE q.status = ? AND NOT EXISTS (SELECT 1 FROM verdicts v WHERE v.user = q.user AND v.expires > ?)
        ORDER BY CASE WHEN q.pre_tags IS NULL OR q.pre_tags = '[]' OR q.pre_tags = '["clean"]' THEN 1 ELSE 0 END, q.reports DESC, q.first
        LIMIT ?`).bind(status, Date.now(), limit).all();
    return json({ queue: results.map((r) => ({ name: r.name, reports: r.reports, pre: r.pre_tags ? JSON.parse(r.pre_tags) : [], first: toDay(r.first), err: r.err })) });
  },

  // Отметить проверенные (только владелец): { items: [{ user, status: 'checked' | 'error', err? }] }
  'POST /admin/queue/done': async (db, body, req) => {
    await adminAuth(db, req);
    const now = Date.now();
    const stmts = [];
    for (const it of (Array.isArray(body.items) ? body.items : []).slice(0, 500)) {
      const user = String(it.user || '').replace(/^\/?u\//i, '').toLowerCase();
      if (!USER_RE.test(user)) continue;
      const st = it.status === 'error' ? 'error' : 'checked';
      stmts.push(db.prepare('UPDATE queue SET status = ?, checked = ?, err = ? WHERE user = ?').bind(st, now, st === 'error' ? String(it.err || '').slice(0, 200) : null, user));
    }
    if (stmts.length) await db.batch(stmts);
    return json({ ok: true, marked: stmts.length });
  },

  // ---- довірені (п.14) ----
  // Статус своей установки: none | pending (код, срок) | trusted | denied (причина) | revoked | expired
  'GET /trust/status': async (db, _b, req, env) => {
    const { member, group } = await auth(db, req);
    if (group.id !== PUBLIC) fail(400, 'Доверие — только для общего слоя');
    return json({ ...(await trustStatus(db, member)), tagMin: trustTagMin(env), complaintMin: trustComplaintMin(env), on: !!(env && env.TRUST_SECRET) });
  },
  // Заявка: { nick } → одноразовый код на 24 ч, привязан к этой установке (новая заявка заменяет старую)
  'POST /trust/start': async (db, body, req, env) => {
    const { member, group } = await auth(db, req);
    if (group.id !== PUBLIC) fail(400, 'Доверие — только для общего слоя');
    const nick = normNick(body && body.nick);
    if (!USER_RE.test(nick)) fail(400, 'Неверный ник');
    await acctOf(env, nick); // проверка, что сервер настроен (секрет есть)
    const st = await trustStatus(db, member);
    if (st.status === 'trusted') return json(st);
    // лимит заявок с одной установки (п.7): не больше TRUST.startsPerDay новых кодов в сутки
    const now = Date.now();
    const lim = await db.prepare("SELECT COUNT(*) n FROM trust_starts WHERE token_hash = ? AND t > ?").bind(member, now - DAY).first();
    if (lim && lim.n >= TRUST.startsPerDay) fail(429, 'Слишком много заявок — попробуйте завтра');
    const code = newCode();
    await db.batch([
      db.prepare('DELETE FROM trust_status WHERE token_hash = ?').bind(member),
      db.prepare('INSERT OR REPLACE INTO trust_pending (token_hash, nick, code, created, expires, checked, tries) VALUES (?, ?, ?, ?, ?, 0, 0)')
        .bind(member, nick, code, now, now + TRUST.codeTtl),
      db.prepare('INSERT INTO trust_starts (token_hash, t) VALUES (?, ?)').bind(member, now),
      db.prepare('DELETE FROM trust_starts WHERE t < ?').bind(now - 7 * DAY),
    ]);
    return json({ status: 'pending', code, expires: now + TRUST.codeTtl });
  },
  'POST /trust/cancel': async (db, _b, req) => {
    const { member } = await auth(db, req);
    await db.prepare('DELETE FROM trust_pending WHERE token_hash = ?').bind(member).run();
    return json({ ok: true });
  },
  // Владелец: ручной допуск / отзыв по нику (сервер хранит только HMAC-id, ника не хранит)
  'POST /admin/trust/grant': async (db, body, req, env) => {
    await adminAuth(db, req);
    const acct = await acctOf(env, body && body.user);
    await db.prepare("INSERT INTO trusted (acct, by, granted, revoked) VALUES (?, 'manual', ?, NULL) ON CONFLICT(acct) DO UPDATE SET by = 'manual', revoked = NULL")
      .bind(acct, Date.now()).run();
    return json({ ok: true, id: acct.slice(0, 8) });
  },
  // Подтвердить заявку вручную (архив отстаёт): { code } — код ОДНОЙ заявки, сверенный с человеком в знакомом канале
  'POST /admin/trust/approve': async (db, body, req, env) => {
    await adminAuth(db, req);
    return json({ ok: true, ...(await approvePending(db, env, body && body.code)) });
  },
  'POST /admin/trust/revoke': async (db, body, req, env) => {
    await adminAuth(db, req);
    const acct = await acctOf(env, body && body.user);
    const r = await db.prepare('UPDATE trusted SET revoked = ? WHERE acct = ?').bind(Date.now(), acct).run();
    return json({ ok: true, revoked: (r.meta && r.meta.changes) || 0, id: acct.slice(0, 8) });
  },
  'GET /admin/trust': async (db, _b, req, env) => {
    await adminAuth(db, req);
    const { results } = await db.prepare(`SELECT t.acct, t.by, t.granted, t.revoked,
        (SELECT COUNT(*) FROM members m WHERE m.acct = t.acct) devices FROM trusted t ORDER BY t.granted DESC LIMIT 1000`).all();
    const pend = await db.prepare('SELECT COUNT(*) n FROM trust_pending WHERE expires > ?').bind(Date.now()).first();
    // заявки в ожидании — ник виден владельцу, чтобы он мог подтвердить знакомого вручную (п.3); без «Ж-…» и без токенов
    const pl = await db.prepare('SELECT nick, code, created, COALESCE(tries, 0) tries FROM trust_pending WHERE expires > ? ORDER BY created LIMIT 200').bind(Date.now()).all();
    return json({ tagMin: trustTagMin(env), complaintMin: trustComplaintMin(env), pending: pend.n,
      requests: (pl.results || []).map((r) => ({ nick: r.nick, code: r.code, created: toDay(r.created), tries: r.tries })),
      trusted: results.map((r) => ({ id: r.acct.slice(0, 8), by: r.by, granted: toDay(r.granted), revoked: r.revoked ? toDay(r.revoked) : null, devices: r.devices })) });
  },

  // Автоочередь (1.3.91): запустить один проход вручную (как по расписанию; режим — AUTOQUEUE в wrangler.toml)
  // { users: ['ник', …] } (до 3) — проверить именно их, ВСЕГДА как тест (без публикации), с замерами по каждому
  'POST /admin/autoqueue/run': async (db, body, req, env) => {
    await adminAuth(db, req);
    const users = Array.isArray(body && body.users) ? body.users.slice(0, 3) : null;
    const e = users ? { ...(env || {}), AUTOQUEUE: 'test' } : (env || {});
    return json(await runAutoQueue(db, e, users ? { users } : {}));
  },
  // Результаты тестового режима (наружу не публикуются): для сравнения с check-tj
  'GET /admin/autoqueue/test': async (db, _b, req, env) => {
    await adminAuth(db, req);
    const { results } = await db.prepare('SELECT name, tags, evidence, t, err, tries FROM autoqueue_test ORDER BY t DESC LIMIT 1000').all();
    return json({ mode: autoMode(env || {}), items: results.map((r) => ({ name: r.name, tags: JSON.parse(r.tags), evidence: r.evidence ? JSON.parse(r.evidence) : null, t: r.t, err: r.err, tries: r.tries })) });
  },

  // Замеры запусков автоочереди: где тратится время (сеть архива, ожидание его лимита, прочее), повторы, кэш
  'GET /admin/autoqueue/runs': async (db, _b, req) => {
    await adminAuth(db, req);
    const { results } = await db.prepare('SELECT * FROM autoqueue_runs ORDER BY t DESC LIMIT 500').all();
    return json({ runs: results });
  },

  // Сводка для страницы /panel/ (только владелец, только числа: ни ников пользователей, ни токенов, ни IP).
  'GET /admin/stats': async (db, _b, req, env) => {
    await adminAuth(db, req);
    const now = Date.now(), D = 86400000, from30 = now - 30 * D, from7 = now - 7 * D;
    const day = (col) => `date(${col} / 1000, 'unixepoch')`;
    const r = await db.batch([
      db.prepare(`SELECT ${day('created')} d, COUNT(*) n FROM members WHERE group_id = 'public' AND created > ? GROUP BY d ORDER BY d`).bind(from30), // 0
      db.prepare(`SELECT (SELECT COUNT(*) FROM members WHERE group_id = 'public') pub, (SELECT COUNT(*) FROM members WHERE group_id != 'public') grp,
        (SELECT COUNT(*) FROM members WHERE group_id = 'public' AND created > ?) pub7,
        (SELECT COUNT(DISTINCT member) FROM queue_rep WHERE created > ?) helpers7, (SELECT COUNT(DISTINCT member) FROM queue_rep) helpers,
        (SELECT COUNT(*) FROM votes WHERE group_id = 'public') pv, (SELECT COUNT(*) FROM complaints WHERE group_id = 'public') pc,
        (SELECT COUNT(*) FROM votes WHERE group_id != 'public') gv, (SELECT COUNT(*) FROM complaints WHERE group_id != 'public') gc,
        (SELECT COUNT(*) FROM sync_ident) sync, (SELECT COUNT(*) FROM trusted WHERE revoked IS NULL) trusted, (SELECT COUNT(*) FROM trust_pending) pending,
        (SELECT COUNT(*) FROM tg_state WHERE chat != '__owner__') tg`).bind(from7, from7), // 1
      db.prepare(`SELECT COUNT(*) n, SUM(expires < ?) exp7, SUM(upd_fail IS NOT NULL) fail, SUM(json_extract(evidence, '$.by') = 'manual') manual FROM verdicts WHERE expires > ?`).bind(now + 7 * D, now), // 2
      db.prepare(`SELECT j.value tag, COUNT(*) n FROM verdicts v, json_each(v.tags) j WHERE v.expires > ? GROUP BY j.value ORDER BY n DESC`).bind(now), // 3
      db.prepare(`SELECT ${day('checked')} d, COUNT(*) n FROM verdicts WHERE expires > ? AND checked > ? GROUP BY d ORDER BY d`).bind(now, from30), // 4
      db.prepare(`SELECT ${day('expires')} d, COUNT(*) n FROM verdicts WHERE expires > ? AND expires < ? GROUP BY d ORDER BY d`).bind(now, now + 30 * D), // 5
      db.prepare('SELECT status, COUNT(*) n FROM queue GROUP BY status'), // 6
      db.prepare(`SELECT ${day('first')} d, COUNT(*) n FROM queue WHERE first > ? AND reports > 0 GROUP BY d ORDER BY d`).bind(from30), // 7 (без строк продления)
      db.prepare(`SELECT COUNT(*) runs, SUM(nicks) nicks, SUM(ok) ok, SUM(errors) errors, MAX(t) last FROM autoqueue_runs WHERE t > ?`).bind(now - D), // 8
      db.prepare('SELECT newest, measured FROM archive_state WHERE id = 1'), // 9
      db.prepare('SELECT id, user, text, t, done FROM tg_reports ORDER BY t DESC LIMIT 30'), // 10
      db.prepare(`SELECT SUM(err IS NULL AND checked > ?) ok24, SUM(err IS NOT NULL AND checked > ?) fail24 FROM queue WHERE status = 'renew'`).bind(now - D, now - D), // 11
    ]);
    const rows = (i) => r[i].results || [], one = (i) => rows(i)[0] || {};
    const st = Object.fromEntries(rows(6).map((x) => [x.status, x.n]));
    const a = one(9);
    return json({
      now, mode: autoMode(env || {}), perRun: Number((env && env.AUTOQUEUE_PER_RUN) || 0),
      installs: { ...one(1), byDay: rows(0) },
      verdicts: { ...one(2), tags: rows(3), byDay: rows(4), expiring: rows(5) },
      queue: { ...st, byDay: rows(7) },
      runs24: one(8), renew: { on: String((env && env.AUTOQUEUE_RENEW) || '') === '1', ...one(11) },
      archive: a.newest ? { lagH: Math.round((a.measured - a.newest) / 36e5), measured: a.measured } : null,
      reports: rows(10),
    });
  },

  // Статистика очереди (только владелец)
  'GET /admin/queue/stats': async (db, _b, req) => {
    await adminAuth(db, req);
    const now = Date.now();
    const [byStatus, reps, known] = await db.batch([
      db.prepare('SELECT status, COUNT(*) n FROM queue GROUP BY status'),
      db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT member) m FROM queue_rep'),
      db.prepare('SELECT COUNT(*) n FROM queue q WHERE q.status = ? AND EXISTS (SELECT 1 FROM verdicts v WHERE v.user = q.user AND v.expires > ?)').bind('new', now),
    ]);
    const st = Object.fromEntries(byStatus.results.map((r) => [r.status, r.n]));
    const total = Object.values(st).reduce((a, b) => a + b, 0);
    return json({ total, new: st.new || 0, checked: st.checked || 0, error: st.error || 0, reports: reps.results[0].n, reporters: reps.results[0].m,
      dup: reps.results[0].n - total, newButKnown: known.results[0].n });
  },

  // Список вердиктов для админки (только владелец)
  'GET /admin/verdicts': async (db, _b, req) => {
    await adminAuth(db, req);
    const { results } = await db.prepare('SELECT name, tags, evidence, checked, updated, expires FROM verdicts WHERE expires > ? ORDER BY checked DESC LIMIT 5000').bind(Date.now()).all();
    return json({ verdicts: results.map((r) => ({ ...r, tags: JSON.parse(r.tags), evidence: r.evidence ? JSON.parse(r.evidence) : null })) });
  },

  // Общая статистика группы
  'GET /stats': async (db, _b, req) => {
    const { group } = await auth(db, req);
    notPublic(group);
    const [tagsRes, sightRes, namesRes, meta, compUser, compSub, recent] = await db.batch([
      db.prepare('SELECT user, tag, COUNT(*) c FROM votes WHERE group_id = ? GROUP BY user, tag HAVING c >= ? LIMIT 20000').bind(group.id, group.minVotes),
      db.prepare('SELECT sub, user, COUNT(*) n FROM sightings WHERE group_id = ? GROUP BY sub, user LIMIT 50000').bind(group.id),
      db.prepare('SELECT user, MAX(name) name FROM votes WHERE group_id = ? GROUP BY user LIMIT 20000').bind(group.id),
      db.prepare('SELECT (SELECT COUNT(*) FROM members WHERE group_id = ?1) members, (SELECT COUNT(*) FROM votes WHERE group_id = ?1) votes, (SELECT COUNT(DISTINCT member) FROM votes WHERE group_id = ?1) voters, (SELECT COUNT(*) FROM complaints WHERE group_id = ?1) complaints').bind(group.id),
      db.prepare('SELECT user, MAX(name) name, COUNT(*) n, COUNT(DISTINCT member) p, MAX(created) last FROM complaints WHERE group_id = ? GROUP BY user LIMIT 20000').bind(group.id),
      db.prepare('SELECT sub, COUNT(*) n, COUNT(DISTINCT user) u FROM complaints WHERE group_id = ? AND sub IS NOT NULL GROUP BY sub').bind(group.id),
      db.prepare('SELECT name, sub, reason, link, created FROM complaints WHERE group_id = ? ORDER BY created DESC, user, thing LIMIT 50').bind(group.id),
    ]);
    for (const r of recent.results) r.created = toDay(r.created);
    for (const r of compUser.results) r.last = toDay(r.last);

    const names = Object.fromEntries(namesRes.results.map((r) => [r.user, r.name]));
    const users = {};
    const mk = (user, name) => (users[user] ??= { name: name || names[user] || user, tags: {}, total: 0, subs: {}, complaints: 0, complainers: 0 });
    for (const r of tagsRes.results) mk(r.user).tags[r.tag] = r.c;
    for (const r of compUser.results) Object.assign(mk(r.user, r.name), { complaints: r.n, complainers: r.p, lastComplaint: r.last });
    const subComp = Object.fromEntries(compSub.results.map((r) => [r.sub, r]));
    const subs = {};
    for (const r of sightRes.results) {
      const u = users[r.user];
      if (!u) continue; // у юзера нет меток выше порога и нет жалоб
      u.total += r.n;
      u.subs[r.sub] = r.n;
      const s = (subs[r.sub] ??= { name: r.sub, users: 0, total: 0, tags: {}, top: [], complaints: subComp[r.sub]?.n || 0 });
      s.users++;
      s.total += r.n;
      s.top.push({ name: u.name, n: r.n });
      for (const t of Object.keys(u.tags)) s.tags[t] = (s.tags[t] || 0) + 1;
    }
    // Сабы, где жаловались, но встреч ещё нет
    for (const r of compSub.results) subs[r.sub] ??= { name: r.sub, users: r.u, total: 0, tags: {}, top: [], complaints: r.n };
    const subList = Object.values(subs).sort((a, b) => b.users - a.users || b.complaints - a.complaints || b.total - a.total).slice(0, 300);
    for (const s of subList) s.top = s.top.sort((a, b) => b.n - a.n).slice(0, 8);
    const userList = Object.values(users)
      .map((u) => ({ ...u, votes: Object.values(u.tags).reduce((a, b) => a + b, 0) }))
      .sort((a, b) => b.complaints + b.votes - (a.complaints + a.votes) || b.total - a.total)
      .slice(0, 300);

    return json({ group, meta: meta.results[0], subs: subList, users: userList, recent: recent.results });
  },
};

Object.assign(routes, syncRoutes({ auth, fail, json, sha, PUBLIC })); // синхронизация по ключу (п.15)
// Telegram-бот (1.3.99): подключение webhook/команд и сообщения об ошибках — только владелец
routes['POST /admin/tg/setup'] = async (db, _b, req, env) => {
  await adminAuth(db, req);
  if (!env.TG_TOKEN || !env.TG_SECRET) fail(400, 'Бот не настроен: нужны секреты TG_TOKEN и TG_SECRET');
  return json(await setupBot(env, new URL(req.url).origin));
};
routes['GET /admin/tg/reports'] = async (db, _b, req) => {
  await adminAuth(db, req);
  const r = await db.prepare('SELECT id, user, text, t, done FROM tg_reports ORDER BY id DESC LIMIT 200').all();
  return json({ reports: r.results || [] });
};

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    if (req.method === 'POST' && url.pathname === '/tg/hook') return handleWebhook(req, env); // Telegram-бот (1.3.99)
    const route = routes[`${req.method} ${url.pathname.replace(/\/+$/, '') || '/'}`];
    if (!route) return json({ error: 'Не найдено' }, 404);
    try {
      const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
      return await route(env.DB, body, req, env);
    } catch (e) {
      return json({ error: e.message || String(e) }, e.status || 500);
    }
  },
  // Расписание Cloudflare (wrangler.toml [triggers]): один проход автоочереди
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runAutoQueue(env.DB, env, { onResult: (user, v) => notifyWaiters(env.DB, env, user, v) })
      .then(() => tgCleanup(env.DB)).catch((e) => console.log('autoqueue:', e && e.message)));
  },
};
