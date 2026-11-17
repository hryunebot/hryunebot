// Хрюнебот: тесты Telegram-бота (1.3.99) — SQLite вместо D1, Telegram и архив подменены. Запуск: node tools/bot-check.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, copyFileSync, rmSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRV = fileURLToPath(new URL('../server/', import.meta.url));
const TMPD = join(tmpdir(), 'hryu-bot-' + process.pid);
mkdirSync(TMPD, { recursive: true });
for (const f of readdirSync(join(SRV, 'src'))) copyFileSync(join(SRV, 'src', f), join(TMPD, f));
writeFileSync(join(TMPD, 'package.json'), '{"type":"module"}');
const srv = (await import(pathToFileURL(join(TMPD, 'index.js')).href)).default;
const aq = await import(pathToFileURL(join(TMPD, 'autoqueue.js')).href);
const bot = await import(pathToFileURL(join(TMPD, 'bot.js')).href);
process.on('exit', () => { try { rmSync(TMPD, { recursive: true, force: true }); } catch { /* ignore */ } });

const sq = new DatabaseSync(':memory:');
sq.exec(readFileSync(join(SRV, 'schema.sql'), 'utf8'));
sq.exec("INSERT OR IGNORE INTO groups (id, name, code, min_votes, created) VALUES ('public', 'Загальний', 'public', 2, 0)");
class St { constructor(q) { this.q = q; this.a = []; } bind(...a) { this.a = a; return this; }
  _p() { return sq.prepare(this.q); }
  async first() { return this._p().get(...this.a) ?? null; } async all() { return { results: this._p().all(...this.a) }; }
  async run() { const r = this._p().run(...this.a); return { meta: { changes: r.changes } }; } }
const DB = { prepare: (q) => new St(q), batch: async (ss) => { const r = []; for (const s of ss) r.push(await (/^\s*SELECT/i.test(s.q) ? s.all() : s.run())); return r; } };
const sent = [];
let mid = 100;
const tgFetch = async (url, init) => {
  const method = url.split('/').pop(), body = JSON.parse(init.body);
  sent.push({ method, body });
  return new Response(JSON.stringify({ ok: true, result: { message_id: ++mid } }));
};
const archAuthors = { c0mm3nt: 'Comment_Author', p0st1: 'Post_Author' };
const archFetch = async (url) => {
  const id = (String(url).match(/ids=([a-z0-9]+)/) || [])[1];
  if (id === 'downid') throw new Error('timeout');
  return new Response(JSON.stringify({ data: archAuthors[id] ? [{ author: archAuthors[id], id }] : [] }));
};
const OWNER = 777777123;
const ENV = { DB, TG_TOKEN: 'test-token', TG_SECRET: 'test-tg-secret', TG_OWNER: OWNER, __tgFetch: tgFetch, __archFetch: archFetch, AUTOQUEUE: 'publish' };
let bad = 0; const ok = (d, c, extra = '') => { if (!c) bad++; console.log((c ? 'ok ' : 'FAIL') + '  ' + d + (extra ? ' — ' + extra : '')); };
const CHAT = 424242;
const msg = (text, chat = CHAT, from = {}) => ({ message: { chat: { id: chat }, text, from } });
const cb = (data, message_id = 5, chat = CHAT) => ({ callback_query: { id: 'q' + mid, data, from: {}, message: { chat: { id: chat }, message_id } } });
const last = (method) => [...sent].reverse().find((x) => !method || x.method === method);
const hook = async (u, secret = 'test-tg-secret', env = ENV) => (await srv.fetch(new Request('http://x/tg/hook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret }, body: JSON.stringify(u) }), env)).status;

const NOW = Date.now();
const put = (u, tags, ev, checked = NOW - 2 * 86400000) => sq.prepare('INSERT OR REPLACE INTO verdicts (user, name, tags, evidence, checked, updated, expires) VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(u.toLowerCase(), u, JSON.stringify(tags), JSON.stringify(ev), checked, checked, NOW + 20 * 86400000);
put('Garland_Guy', ['kons', 'deb_ork', 'watch', 'homedown'], { by: 'auto', age: 1715, sleep: 1094, lagH: 30, rec: { n: 100, cyr: 99, lat: 1 }, old: { n: 50, cyr: 2, lat: 48 },
  home: { up: 37, down: 27, eUp: 40, eDown: 2 }, ork: { n: 5, up: 1, down: 4, posts: 0, comments: 5, bySub: { expectedrussians: 5 } }, watch: { n: 30, up: 26, down: 1, posts: 1, comments: 29, bySub: { pikabu: 30 } }, farm: { posts: 3, burst: 1, imgShort: 0 } });
put('Far_Away', ['clean'], { by: 'auto', age: 900, home: { up: 0, down: 0 } });
put('Owner_Mark', ['ork'], { by: 'manual', ork: { n: 20, up: 30, down: 1 } });

// ---------- вход ----------
ok('без секретов бота — 404', (await hook(msg('/start'), 'x', { DB })) === 404);
ok('чужой секрет — 403', (await hook(msg('/start'), 'wrong')) === 403);
sent.length = 0;
ok('/start — 200', (await hook(msg('/start'))) === 200);
let s = last('sendMessage');
ok('/start: коротко, что умеет, по-украински; кнопки языка', /Надішліть нік reddit/.test(s.body.text) && JSON.stringify(s.body.reply_markup).includes('l:ru'), s.body.text.slice(0, 80));
await hook(cb('l:ru'));
ok('переключение на русский — /start по-русски', /Пришлите ник reddit/.test(last('sendMessage').body.text));
await hook(cb('l:uk'));

// ---------- карточка ----------
sent.length = 0;
await hook(msg('u/Garland_Guy'));
s = last('sendMessage');
const t = s.body.text;
ok('карточка: ник, нахрюкометр, «оцінка за правилами»', /u\/Garland_Guy/.test(t) && /нахрюкометр \d+%/.test(t) && /оцінка за правилами/.test(t), t.split('\n').slice(0, 3).join(' | '));
ok('  причины метками словами (консерва, сперечальник, мінусують)', /консерва/.test(t) && /сперечальник/.test(t) && /У TJ у мінусі 27 з 64/.test(t));
ok('  когда проверено и отставание архива', /Перевірено: /.test(t) && /найновіший запис TJ в архіві був приблизно 30 годин тому/.test(t), t.split('\n').slice(-2).join(' | '));
const kb = JSON.stringify(s.body.reply_markup);
ok('  кнопки: Докладніше, актуальність, Reddit, Rosint, помилка', ['d:Garland_Guy', 'r:Garland_Guy', 'reddit.com/user/Garland_Guy', 'rosint.dev/?u=Garland_Guy', 'e:Garland_Guy'].every((x) => kb.includes(x)));
ok('  без дат активности и текстов', !/\d{2}\.\d{2}\.\d{4}.*\d{2}\.\d{2}\.\d{4}/.test(t.split('Перевірено')[0]));
await hook(cb('d:Garland_Guy'));
s = last('editMessageText');
ok('«Докладніше»: возраст, проанализировано, сабы, TJ, язык, пауза, источник и ограничения', /Вік акаунта: 4 роки/.test(s.body.text) && /Проаналізовано дописів: свіжих 100/.test(s.body.text) && /r\/pikabu 30/.test(s.body.text) && /TJ: у мінусі 27/.test(s.body.text) && /Найдовша перерва: 1094 дні/.test(s.body.text) && /Обмеження/.test(s.body.text), s.body.text.split('\n').filter((x) => x).slice(-8).join(' | ').slice(0, 300));
ok('  длинное — в той же карточке по кнопке, а не простынёй новыми сообщениями', s.method === 'editMessageText' && JSON.stringify(s.body.reply_markup).includes('b:Garland_Guy'));
await hook(msg('Far_Away'));
ok('ник вне TJ — так и сказано', /майже не пише/.test(last('sendMessage').body.text));
ok('  замера свежести архива нет — «свіжість архіву невідома»', /свіжість архіву невідома/.test(last('sendMessage').body.text));
await hook(msg('Owner_Mark'));
ok('ручной вердикт — «мітка власника»', /мітка власника/.test(last('sendMessage').body.text));
await hook(msg('AskGrok'));
ok('сервис-бот — не проверяем', /сервісний бот/.test(last('sendMessage').body.text));

// ---------- ссылки ----------
await hook(msg('https://www.reddit.com/r/tjournal_refugees/comments/abc123/some_title/c0mm3nt/'));
ok('ссылка на коммент → автор из архива → карточка/очередь', /Comment_Author/.test(last('sendMessage').body.text));
await hook(msg('https://www.reddit.com/r/tjournal_refugees/comments/p0st1/x/'));
ok('ссылка на пост → автор', /Post_Author/.test(last('sendMessage').body.text));
await hook(msg('https://www.reddit.com/r/tjournal_refugees/comments/abc/x/downid/'));
ok('архив не ответил — честно сказано', /Архів зараз не відповів/.test(last('sendMessage').body.text));
await hook(msg('https://www.reddit.com/r/tjournal_refugees/s/AbCdEf'));
ok('короткая ссылка «поділитися» — просим полную', /коротке посилання/.test(last('sendMessage').body.text));
await hook(msg('что это'));
ok('непонятное — подсказка, что прислать', /Надішліть нік reddit/.test(last('sendMessage').body.text));

// ---------- нет в базе → очередь, chat id НЕ хранится (13.11) ----------
sent.length = 0;
await hook(msg('Brand_New_Nick'));
s = last('sendMessage');
ok('ника нет в базе — «поставив у чергу, надішліть ще раз»', /поставив у чергу/.test(s.body.text) && /ще раз/.test(s.body.text), s.body.text.slice(-120));
ok('  ник в общей очереди, chat id НЕ записан', sq.prepare("SELECT status FROM queue WHERE user = 'brand_new_nick'").get()?.status === 'new' && sq.prepare('SELECT COUNT(*) n FROM tg_wait').get().n === 0);
await hook(msg('brand_new_nick', 31337));
ok('  повторный запрос того же ника — одна проверка (в очереди один раз)', sq.prepare("SELECT COUNT(*) n FROM queue WHERE user = 'brand_new_nick'").get().n === 1);
const okCheck = async () => ({ tags: ['ork?'], ev: { by: 'auto', ork: { n: 7, up: 3, down: 3, posts: 1, comments: 6, bySub: { expectedrussians: 7 } }, home: { up: 4, down: 0 } }, raw: {} });
sent.length = 0;
await aq.runAutoQueue(DB, { ...ENV, AUTOQUEUE_PER_RUN: '3' }, { now: NOW, check: okCheck, onResult: (user, v) => bot.notifyWaiters(DB, ENV, user, v) });
ok('проверка готова — бот никому сам не пишет (некому: chat id нет)', !sent.some((x) => x.method === 'editMessageText' || x.method === 'sendMessage'));
await hook(msg('Brand_New_Nick'));
ok('  спросил ещё раз — карточка с результатом', /орк ❓/.test(last('sendMessage').body.text), last('sendMessage').body.text.slice(0, 120));
sq.exec("INSERT INTO tg_wait (chat_id, message_id, user, lang, t) VALUES (555, 1, 'x', 'uk', 0)");
await bot.tgCleanup(DB);
ok('  чистка стирает остатки tg_wait старой версии', sq.prepare('SELECT COUNT(*) n FROM tg_wait').get().n === 0);

// ---------- «перевірити актуальність» ----------
sq.exec("DELETE FROM queue WHERE status = 'new'"); // в этом шаге — только обновление Garland_Guy
sent.length = 0;
await hook(cb('r:Garland_Guy', 9));
ok('актуальність: старый вердикт — в очередь обновления, chat id не записан', /Поставив на оновлення/.test(last('sendMessage').body.text) && sq.prepare("SELECT status FROM queue WHERE user = 'garland_guy'").get().status === 'refresh' && sq.prepare('SELECT COUNT(*) n FROM tg_wait').get().n === 0);
await aq.runAutoQueue(DB, ENV, { now: NOW + 1000, check: async () => { throw new Error('comments: timeout'); }, onResult: (user, v) => bot.notifyWaiters(DB, ENV, user, v) });
await hook(msg('Garland_Guy'));
s = last('sendMessage');
ok('  обновление сорвалось — при новом запросе прежний результат с пометкой', s && /Оновлення .* не вдалося/.test(s.body.text) && /консерва/.test(s.body.text), s && s.body.text.slice(-160));
await hook(cb('r:Owner_Mark', 10));
ok('  ручной вердикт владельца автоматика не обновляет', /ручний вердикт власника/.test(last('sendMessage').body.text));

// ---------- сообщение об ошибке ----------
sent.length = 0;
await hook(cb('e:Garland_Guy'));
ok('«Повідомити про помилку» — просит текст', /Напишіть одним повідомленням/.test(last('sendMessage').body.text) && last('sendMessage').body.reply_markup.force_reply);
await hook(msg('він не консерва, я його знаю з 2019'));
const rep = sq.prepare('SELECT * FROM tg_reports').all();
ok('текст сохранён для владельца — без chat id', rep.length === 1 && rep[0].user === 'garland_guy' && !JSON.stringify(rep).includes(String(CHAT)), JSON.stringify(rep));
ok('  переслан владельцу', sent.some((x) => x.method === 'sendMessage' && x.body.chat_id === OWNER && /garland_guy/.test(x.body.text)), JSON.stringify(sent.map((x) => [x.method, x.body.chat_id, String(x.body.text || '').slice(0, 30)])));
ok('  человеку — «дякуємо»', /Дякуємо/.test(last('sendMessage').body.text));
ok('в состоянии чата — хеш, не номер чата', sq.prepare('SELECT chat FROM tg_state').all().every((r) => /^[0-9a-f]{32}$/.test(r.chat) && r.chat !== String(CHAT)));

// ---------- лимит ----------
let lim = '';
for (let i = 0; i < 32; i++) { await hook(msg('Garland_Guy', 999)); lim = last('sendMessage').body.text; }
ok('лимит: 30 запросов в час с чата', /Забагато запитів/.test(lim));

// ---------- русский ----------
await hook(cb('l:ru', 1, 5555)); sent.length = 0;
await hook(msg('u/Garland_Guy', 5555));
ok('карточка по-русски', /оценка по правилам/.test(last('sendMessage').body.text) && /В TJ в минусе 27 из 64/.test(last('sendMessage').body.text));

// ---------- привязка чата владельца одноразовым кодом ----------
{
  const ENV2 = { ...ENV, TG_OWNER: 'без числа', TG_CLAIM: 'claim-code-0123456789abcdef' };
  const h2 = async (u) => (await srv.fetch(new Request('http://x/tg/hook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-tg-secret' }, body: JSON.stringify(u) }), ENV2)).status;
  await h2(msg('/owner wrong-code-0123456789abcdef', 88880000));
  ok('чужой код владельца — не привязывает', !sq.prepare("SELECT 1 FROM tg_state WHERE chat = '__owner__'").get());
  await h2(msg('/owner claim-code-0123456789abcdef', 88880000));
  ok('верный код — чат владельца привязан', sq.prepare("SELECT report_user FROM tg_state WHERE chat = '__owner__'").get()?.report_user === '88880000');
  await bot.tgCleanup(DB, Date.now() + 10 * 86400e3);
  ok('  чистка по расписанию привязку владельца не стирает', sq.prepare("SELECT report_user FROM tg_state WHERE chat = '__owner__'").get()?.report_user === '88880000');
  await h2(msg('/owner claim-code-0123456789abcdef', 55550000));
  ok('  повтор того же кода из другого чата владельца не перехватывает', sq.prepare("SELECT report_user FROM tg_state WHERE chat = '__owner__'").get()?.report_user === '88880000');
  sent.length = 0;
  await h2(cb('e:Garland_Guy', 3, 9999)); await h2(msg('ще одна помилка', 9999));
  ok('  сообщения об ошибке идут в привязанный чат', sent.some((x) => x.method === 'sendMessage' && x.body.chat_id === 88880000 && /garland_guy/.test(x.body.text)), JSON.stringify(sent.map((x) => [x.method, x.body.chat_id, String(x.body.text || '').slice(0, 25)])));
}

// ---------- админка ----------
const K = 'adm-key-0123456789';
sq.prepare('INSERT INTO admin (id,key_hash) VALUES (1,?)').run(Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('admin:' + K))).toString('hex'));
const rr = await srv.fetch(new Request('http://x/admin/tg/reports', { headers: { 'x-admin-key': K } }), ENV);
ok('владелец видит сообщения об ошибках', rr.status === 200 && (await rr.json()).reports.length >= 1);
const r403 = await srv.fetch(new Request('http://x/admin/tg/reports'), ENV);
ok('  без ключа — 403', r403.status === 403);
// панель владельца /panel/ → GET /admin/stats: только числа
const rs = await srv.fetch(new Request('http://x/admin/stats', { headers: { 'x-admin-key': K } }), ENV);
const S = rs.status === 200 ? await rs.json() : {};
ok('панель: /admin/stats отдаёт сводку', rs.status === 200 && S.verdicts && S.verdicts.n >= 1 && Array.isArray(S.verdicts.tags) && S.installs && Array.isArray(S.installs.byDay) && S.queue && S.runs24 && Array.isArray(S.reports), JSON.stringify(S).slice(0, 300));
ok('  в сводке нет токенов/хешей участников', !/token_hash|key_hash|member/.test(JSON.stringify(S)));
ok('  без ключа — 403', (await srv.fetch(new Request('http://x/admin/stats'), ENV)).status === 403);

// ---------- п.11: ручной вердикт владельца (панель) ----------
{
  const A = async (m, p, b) => { const r = await srv.fetch(new Request('http://x' + p, { method: m, headers: { 'x-admin-key': K, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }), ENV); return [r.status, await r.json().catch(() => ({}))]; };
  sq.prepare('INSERT OR REPLACE INTO verdicts (user, name, tags, evidence, checked, updated, expires) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('clowny', 'Clowny', JSON.stringify(['clown?', 'homedown']), JSON.stringify({ by: 'auto', clown: { n: 9, up: 3, down: 3 } }), NOW - 86400000, NOW - 86400000, NOW + 86400000);
  let [s0, g] = await A('GET', '/admin/verdict?user=' + encodeURIComponent('https://www.reddit.com/user/Clowny/'));
  ok('ручной: найти по ссылке на профиль', s0 === 200 && g.verdict && g.verdict.tags[0] === 'clown?' && g.manual === null, JSON.stringify(g).slice(0, 200));
  [s0, g] = await A('POST', '/admin/verdict/manual', { user: 'Clowny', tags: ['clown', 'homedown'], reason: 'читал сам — клоун' });
  let row = sq.prepare("SELECT * FROM verdicts WHERE user = 'clowny'").get();
  const ev0 = JSON.parse(row.evidence);
  ok('  «клоун?» → «клоун»: метки, by=manual, цифры автопроверки на месте, живёт год', s0 === 200 && JSON.parse(row.tags)[0] === 'clown' && ev0.by === 'manual' && ev0.clown.n === 9 && row.expires > NOW + 300 * 86400000, JSON.stringify(row));
  ok('  причина — только в verdict_manual, наружу (/verdicts) не уходит', !JSON.stringify(await (await srv.fetch(new Request('http://x/verdicts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ users: ['clowny'] }) }), ENV)).json()).includes('читал'));
  await A('POST', '/admin/verdicts', { items: [{ user: 'Clowny', tags: ['clean'], evidence: { by: 'auto' } }] });
  ok('  пакетная заливка (check-tj) ручной вердикт не перезаписывает', JSON.parse(sq.prepare("SELECT tags FROM verdicts WHERE user = 'clowny'").get().tags)[0] === 'clown');
  [s0, g] = await A('POST', '/admin/verdict/manual', { user: 'Clowny', tags: ['ork', 'clean'] });
  ok('  «clean» вместе с другими метками — отказ', s0 === 400);
  [s0, g] = await A('POST', '/admin/verdict/manual', { user: 'Clowny', tags: ['clown'], reason: 'вторая правка' });
  [s0, g] = await A('GET', '/admin/verdicts/manual');
  ok('  список ручных решений', s0 === 200 && g.items.length === 1 && g.items[0].reason === 'вторая правка');
  [s0, g] = await A('POST', '/admin/verdict/auto', { user: 'clowny' });
  row = sq.prepare("SELECT * FROM verdicts WHERE user = 'clowny'").get();
  ok('  «вернуть автоматике»: метки как были ДО первой ручной правки, by=auto, ник на перепроверку', s0 === 200 && JSON.stringify(JSON.parse(row.tags)) === '["clown?","homedown"]' && JSON.parse(row.evidence).by === 'auto'
    && sq.prepare("SELECT status FROM queue WHERE user = 'clowny'").get().status === 'refresh' && !sq.prepare("SELECT 1 FROM verdict_manual WHERE user = 'clowny'").get(), JSON.stringify(row));
  [s0, g] = await A('POST', '/admin/verdict/manual', { user: 'Brand_New_Manual', tags: ['ork'], reason: 'нет в базе' });
  ok('  ручной вердикт нику, которого нет в базе', s0 === 200 && JSON.parse(sq.prepare("SELECT evidence FROM verdicts WHERE user = 'brand_new_manual'").get().evidence).by === 'manual');
  ok('  без ключа — 403', (await srv.fetch(new Request('http://x/admin/verdict/manual', { method: 'POST', body: '{}' }), ENV)).status === 403);
}

console.log(bad ? `\nОШИБОК: ${bad}` : '\nВсе проверки бота пройдены.');
process.exit(bad ? 1 : 0);
