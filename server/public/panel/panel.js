// Панель владельца: сводка GET /admin/stats (числа) + ручной вердикт (п.11). Ключ админа — в localStorage этого браузера.
(() => {
  const $ = (s) => document.querySelector(s);
  const KEY = 'hryu_admin_key';
  const getKey = () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } };
  const setKey = (v) => { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch { /* приватный режим */ } };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => Number(n || 0).toLocaleString('ru-RU');
  const ago = (t) => { if (!t) return '—'; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'только что' : m < 60 ? m + ' мин назад' : m < 1440 ? Math.round(m / 60) + ' ч назад' : Math.round(m / 1440) + ' дн. назад'; };
  const dt = (t) => new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

  const TAGS = {
    ork: '👹 орк', 'ork?': '🤷 орк?', clown: '🤡 клоун', 'clown?': '🤡 клоун?', watch: '👀 слежу', 'watch?': '👀 слежу?',
    kons: '🥫 консерва', 'kons?': '🥫 консерва?', homedown: '👎 минусуют тут', debater: '🥊 спорщик (орк)', deb_ork: '🥊 спорщик (орк)',
    deb_clown: '🥊 спорщик (клоун)', deb_watch: '🥊 спорщик (слежу)', clean: '✓ меток нет', novoreg: '❗ новорег', hidden: '🙈 профиль скрыт',
  };

  // столбики по дням: последние N дней, пустые дни = 0
  function dayChart(el, rows, days, future) {
    const map = Object.fromEntries((rows || []).map((r) => [r.d, r.n]));
    const list = [];
    for (let i = 0; i < days; i++) {
      const t = future ? Date.now() + i * 864e5 : Date.now() - (days - 1 - i) * 864e5;
      const d = new Date(t).toISOString().slice(0, 10);
      list.push({ d, n: map[d] || 0 });
    }
    if (!list.some((x) => x.n)) { el.innerHTML = '<div class="empty">пока пусто</div>'; return; }
    const lbl = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
    // пустые дни по краям не рисуем (прошлое — слева, будущее — справа), но не меньше 7 столбиков
    const nz = list.map((x, i) => (x.n ? i : -1)).filter((i) => i >= 0);
    let from = 0, to = list.length - 1;
    if (future) to = Math.max(nz[nz.length - 1], Math.min(6, list.length - 1));
    else from = Math.min(nz[0], Math.max(0, list.length - 7));
    const shown = list.slice(from, to + 1);
    const max = Math.max(1, ...shown.map((x) => x.n));
    const W = 640, H = 190, top = 18, bottom = 22, n = shown.length, bw = W / n;
    const every = n <= 16 ? 1 : n <= 24 ? 2 : 3; // подпись даты под каждым / через один / через два
    const bars = shown.map((x, i) => {
      const h = Math.round((H - top - bottom) * x.n / max);
      const y = H - bottom - h, cx = (i * bw + bw / 2).toFixed(1);
      return `<rect x="${(i * bw + 2).toFixed(1)}" y="${y}" width="${(bw - 4).toFixed(1)}" height="${Math.max(h, x.n ? 2 : 0)}" rx="2" fill="#c74f7f"><title>${lbl(x.d)}: ${x.n}</title></rect>`
        + (x.n ? `<text x="${cx}" y="${y - 4}" text-anchor="middle" font-size="12" fill="#e7e9ee">${fmt(x.n)}</text>` : '')
        + ((i % every === 0 || i === n - 1) ? `<text x="${cx}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#9097a6">${lbl(x.d)}</text>` : '');
    }).join('');
    // строка цифр под графиком
    const today = new Date().toISOString().slice(0, 10), yest = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    const total = list.reduce((a, x) => a + x.n, 0), best = list.reduce((a, x) => (x.n > a.n ? x : a), list[0]);
    const map2 = Object.fromEntries(list.map((x) => [x.d, x.n]));
    const parts = future
      ? [`всего: <b>${fmt(total)}</b>`, `первые: <b>${lbl(list[nz[0]].d)}</b> (${fmt(list[nz[0]].n)})`, `больше всего: <b>${fmt(best.n)}</b> (${lbl(best.d)})`]
      : [`всего: <b>${fmt(total)}</b>`, `сегодня: <b>${fmt(map2[today] || 0)}</b>`, `вчера: <b>${fmt(map2[yest] || 0)}</b>`,
        `в среднем: <b>${fmt(Math.round(total / Math.max(1, shown.length)))}</b>/день`, `рекорд: <b>${fmt(best.n)}</b> (${lbl(best.d)})`];
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="график по дням">${bars}</svg><div class="sum">${parts.join(' · ')}</div>`;
  }

  function render(s) {
    const i = s.installs || {}, v = s.verdicts || {}, q = s.queue || {}, r = s.runs24 || {};
    const lim14 = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
    const exp14 = (v.expiring || []).filter((x) => x.d <= lim14).reduce((a, x) => a + x.n, 0);
    const firstExp = (v.expiring || [])[0] ? v.expiring[0].d.slice(8, 10) + '.' + v.expiring[0].d.slice(5, 7) : '';
    const kpi = (n, label, sub, warn) => `<div class="kpi${warn ? ' warn' : ''}"><b>${fmt(n)}</b><span>${label}</span>${sub ? `<small>${sub}</small>` : ''}</div>`;
    $('#kpis').innerHTML = [
      kpi(i.pub, 'установок', `+${fmt(i.pub7)} за 7 дней`),
      kpi(i.helpers7, 'помогали за 7 дней', `всего помогало: ${fmt(i.helpers)}`),
      kpi(v.n, 'ников в базе', `${fmt(v.manual)} ручных`),
      kpi(exp14, 'сгорят за 14 дней', firstExp ? `первые сгорают ${firstExp}${s.renew && s.renew.on ? '; продление идёт' : '; продление выкл.'}` : 'вердикт живёт 30 дней', exp14 > 0),
      kpi(q.new || 0, 'ждут проверки', `ошибок: ${fmt(q.error || 0)}`),
      kpi(i.tg, 'чатов в боте', `сообщений об ошибках: ${fmt((s.reports || []).length)}`),
    ].join('');

    dayChart($('#chInstalls'), i.byDay, 30);
    dayChart($('#chChecked'), v.byDay, 30);
    dayChart($('#chExpiring'), v.expiring, 30, true);
    dayChart($('#chQueue'), q.byDay, 30);

    const tags = (v.tags || []);
    const tmax = Math.max(1, ...tags.map((t) => t.n));
    $('#tags').innerHTML = tags.length ? tags.map((t) => `<div class="bar"><span>${esc(TAGS[t.tag] || t.tag)}</span>
      <div class="track"><div class="fill" data-w="${(100 * t.n / tmax).toFixed(1)}"></div></div><span class="num">${fmt(t.n)} <small>${v.n ? Math.round(100 * t.n / v.n) : 0}%</small></span></div>`).join('')
      : '<p class="mut">пусто</p>';
    document.querySelectorAll('#tags .fill').forEach((f) => { f.style.width = f.dataset.w + '%'; }); // CSP: без инлайн-стилей

    const dl = (pairs) => pairs.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('');
    $('#queue').innerHTML = dl([
      ['Режим', `${esc(s.mode)}, по ${fmt(s.perRun)} ника за запуск`],
      ['Ждут проверки', fmt(q.new || 0)],
      ['Ждут обновления', fmt(q.refresh || 0)],
      ['Проверено всего', fmt((q.checked || 0) + (q.renew || 0))],
      ['Ошибки архива', fmt(q.error || 0)],
      ['Продление вердиктов', s.renew && s.renew.on ? `вкл.: за сутки продлено ${fmt(s.renew.ok24)}, не вышло ${fmt(s.renew.fail24)}` : 'выкл.'],
      ['Запусков за сутки', `${fmt(r.runs)} (ников ${fmt(r.nicks)}, ок ${fmt(r.ok)}, ошибок ${fmt(r.errors)})`],
      ['Последний запуск', ago(r.last)],
      ['Свежесть архива', s.archive ? `отстаёт на ~${fmt(s.archive.lagH)} ч (замер ${ago(s.archive.measured)})` : 'нет замера'],
      ['Обновление не удалось', fmt(v.fail)],
    ]);
    $('#part').innerHTML = dl([
      ['Установок всего', fmt(i.pub)],
      ['Новых за 7 дней', fmt(i.pub7)],
      ['Присылали ники (7 дней)', fmt(i.helpers7)],
      ['Присылали ники (всего)', fmt(i.helpers)],
      ['Общий слой: метки / жалобы', `${fmt(i.pv)} / ${fmt(i.pc)}`],
      ['Группы: участников', fmt(i.grp)],
      ['Группы: метки / жалобы', `${fmt(i.gv)} / ${fmt(i.gc)}`],
      ['Синхронизация (ключей)', fmt(i.sync)],
      ['Довірені / заявки', `${fmt(i.trusted)} / ${fmt(i.pending)}`],
    ]);

    const reps = s.reports || [];
    $('#reports').innerHTML = reps.length ? reps.map((x) => `<div class="rep"><div class="meta">u/${esc(x.user || '—')} · ${dt(x.t)}${x.done ? ' · ✓ разобрано' : ''}</div>
      <div class="txt">${esc(x.text)}</div></div>`).join('') : '<p class="mut">пока нет</p>';

    $('#updated').textContent = 'обновлено ' + new Date(s.now).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }

  async function load() {
    const key = getKey();
    if (!key) return showLogin();
    $('#refresh').disabled = true;
    try {
      const res = await fetch('/admin/stats', { headers: { 'x-admin-key': key }, cache: 'no-store' });
      const body = await res.json().catch(() => ({}));
      if (res.status === 403) { setKey(''); return showLogin('Ключ не подошёл.'); }
      if (!res.ok) throw new Error(body.error || res.status);
      $('#login').hidden = true; $('#app').hidden = false; $('#refresh').hidden = false; $('#logout').hidden = false;
      render(body);
    } catch (e) {
      $('#updated').textContent = 'сервер не ответил: ' + (e && e.message);
    } finally { $('#refresh').disabled = false; }
  }
  function showLogin(msg) {
    $('#app').hidden = true; $('#login').hidden = false; $('#refresh').hidden = true; $('#logout').hidden = true;
    $('#loginErr').hidden = !msg; $('#loginErr').textContent = msg || '';
    $('#key').focus();
  }

  // ---------- п.11: ручной вердикт ----------
  const api = async (method, path, body) => {
    const res = await fetch(path, { method, headers: { 'x-admin-key': getKey(), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    const j = await res.json().catch(() => ({}));
    if (res.status === 403) { setKey(''); showLogin('Ключ не подошёл.'); throw new Error('нет доступа'); }
    if (!res.ok) throw new Error(j.error || res.status);
    return j;
  };
  // группы взаимоисключающих меток: в каждой — «нет» или одна
  const GROUPS = [
    ['Орк', ['ork', 'ork?']], ['Клоун', ['clown', 'clown?']], ['Слежу', ['watch', 'watch?']], ['Консерва', ['kons', 'kons?']],
    ['Спорщик', ['deb_ork', 'deb_clown', 'deb_watch']],
  ];
  const SINGLE = ['homedown', 'novoreg', 'hidden'];
  const tagChip = (t) => '<span class="chip">' + esc(TAGS[t] || t) + '</span>';
  const ruleLine = (ev, kind, label) => {
    const o = ev && ev[kind];
    if (!o || !o.n) return '';
    const subs = o.bySub ? ' · ' + Object.entries(o.bySub).map(([k, n]) => esc(k) + ' ' + fmt(n)).join(', ') : '';
    return '<div>' + label + ': записей ' + fmt(o.n) + ', плюсов ' + fmt(o.up) + ', минусов ' + fmt(o.down) + subs + '</div>';
  };

  async function mvShow(nick) {
    const out = $('#mvOut');
    out.innerHTML = '<p class="mut">ищу…</p>';
    let d;
    try { d = await api('GET', '/admin/verdict?user=' + encodeURIComponent(nick)); } catch (e) { out.innerHTML = '<p class="err">' + esc(e.message) + '</p>'; return; }
    const v = d.verdict, cur = v ? v.tags : [], ev = (v && v.ev) || {}, manual = ev.by === 'manual';
    const quick = cur.filter((t) => /\?$/.test(t)).map((t) => '<button type="button" class="btn" data-quick="' + esc(t) + '">' + esc(TAGS[t] || t) + ' → ' + esc(TAGS[t.slice(0, -1)] || t.slice(0, -1)) + '</button>').join(' ');
    const grp = GROUPS.map(([label, opts]) => {
      const sel = opts.find((t) => cur.includes(t)) || (label === 'Спорщик' && cur.includes('debater') ? 'deb_ork' : '');
      return '<label class="mvrow"><span>' + label + '</span><select data-grp="' + label + '"><option value="">нет</option>'
        + opts.map((t) => '<option value="' + t + '"' + (t === sel ? ' selected' : '') + '>' + esc(TAGS[t] || t) + '</option>').join('') + '</select></label>';
    }).join('') + SINGLE.map((t) => '<label class="mvrow"><span>' + esc(TAGS[t] || t) + '</span><input type="checkbox" data-single="' + t + '"' + (cur.includes(t) ? ' checked' : '') + '></label>').join('');
    const badge = manual ? '<span class="chip man">✋ ручной</span>' : v ? '<span class="chip">🤖 автопроверка</span>' : '<span class="chip">в базе нет</span>';
    out.innerHTML =
      '<div class="mvhead"><b>u/' + esc((v && v.name) || d.user) + '</b> ' + badge + '</div>'
      + '<div class="mvtags">' + (cur.length ? cur.map(tagChip).join(' ') : '<span class="mut">меток нет</span>') + '</div>'
      + (v ? '<div class="mut">проверено ' + dt(v.checked) + ' · сгорит ' + dt(v.expires) + '</div>' : '')
      + '<div class="mvnums">' + ruleLine(ev, 'ork', '👹 орк') + ruleLine(ev, 'clown', '🤡 клоун') + ruleLine(ev, 'watch', '👀 слежу')
      + (ev.home ? '<div>TJ: плюсов ' + fmt(ev.home.up) + ', минусов ' + fmt(ev.home.down) + '</div>' : '') + '</div>'
      + (d.manual && d.manual.reason ? '<div class="mvreason">Причина: ' + esc(d.manual.reason) + ' <span class="mut">(' + dt(d.manual.t) + ')</span></div>' : '')
      + (quick ? '<div class="mvquick">' + quick + '</div>' : '')
      + '<details class="mvedit"' + (quick ? '' : ' open') + '><summary>Выставить метки вручную</summary><div class="mvgrid">' + grp + '</div></details>'
      + '<input id="mvReason" type="text" maxlength="300" placeholder="причина (видишь только ты), необязательно">'
      + '<div class="mvbtns"><button type="button" class="btn" id="mvSave">Сохранить вручную</button>'
      + (manual ? '<button type="button" class="btn ghost" id="mvAuto">Вернуть автоматике</button>' : '') + '</div>'
      + '<p id="mvMsg" class="mut"></p>';
    $('#mvReason').value = (d.manual && d.manual.reason) || '';
    const save = async (tags) => {
      if (!tags.length) tags = ['clean'];
      $('#mvMsg').textContent = 'сохраняю…';
      try {
        await api('POST', '/admin/verdict/manual', { user: (v && v.name) || d.user, tags, reason: $('#mvReason').value });
        await mvShow(d.user);
        $('#mvMsg').textContent = '✓ сохранено. В боте — сразу, в расширении — при следующей загрузке страницы reddit (или «перевірити заново»).';
        mvList();
      } catch (e) { $('#mvMsg').textContent = 'ошибка: ' + e.message; }
    };
    out.querySelectorAll('[data-quick]').forEach((b) => b.addEventListener('click', () => {
      const q = b.dataset.quick;
      save(cur.map((t) => (t === q ? q.slice(0, -1) : t)).filter((t) => t !== 'clean'));
    }));
    $('#mvSave').addEventListener('click', () => {
      const tags = [];
      out.querySelectorAll('[data-grp]').forEach((x) => { if (x.value) tags.push(x.value); });
      out.querySelectorAll('[data-single]').forEach((x) => { if (x.checked) tags.push(x.dataset.single); });
      save(tags);
    });
    if ($('#mvAuto')) $('#mvAuto').addEventListener('click', async () => {
      $('#mvMsg').textContent = 'возвращаю…';
      try {
        await api('POST', '/admin/verdict/auto', { user: d.user });
        await mvShow(d.user);
        $('#mvMsg').textContent = '✓ вернул автоматике: метки как были, ник поставлен на перепроверку.';
        mvList();
      } catch (e) { $('#mvMsg').textContent = 'ошибка: ' + e.message; }
    });
  }
  async function mvList() {
    try {
      const { items } = await api('GET', '/admin/verdicts/manual');
      $('#mvList').innerHTML = items.length ? items.map((x) => '<div class="rep"><a href="#" data-open="' + esc(x.user) + '">u/' + esc(x.name) + '</a> '
        + x.tags.map(tagChip).join(' ') + '<div class="meta">' + dt(x.t) + (x.reason ? ' · ' + esc(x.reason) : '') + '</div></div>').join('') : '<p class="mut">пока нет</p>';
      $('#mvList').querySelectorAll('[data-open]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); $('#mvNick').value = a.dataset.open; mvShow(a.dataset.open); }));
    } catch { /* сводка покажет ошибку */ }
  }
  $('#mvForm').addEventListener('submit', (e) => { e.preventDefault(); const n = $('#mvNick').value.trim(); if (n) mvShow(n); });
  $('#mvListBox').addEventListener('toggle', () => { if ($('#mvListBox').open) mvList(); });

  $('#loginForm').addEventListener('submit', (e) => { e.preventDefault(); setKey($('#key').value.trim()); $('#key').value = ''; load(); });
  $('#refresh').addEventListener('click', load);
  $('#logout').addEventListener('click', () => { setKey(''); showLogin(); });
  load();
  setInterval(() => { if (!document.hidden && getKey()) load(); }, 5 * 60000);
})();
