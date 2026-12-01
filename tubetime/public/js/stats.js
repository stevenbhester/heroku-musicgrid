// Stats & records for the current child, plus the full log with an edit sheet.
(() => {
  const $ = id => document.getElementById(id);
  TT.sky();
  let kids = TT.cachedChildren();
  let child = TT.currentChild(kids);
  let evs = child ? TT.cached(child.id) : [];
  const esc = TT.esc;
  const durHTML = ms => TT.durParts(ms).map(([n, u]) => `${n}<small>${u}</small>`).join('');
  const shared = () => (kids.find(k => k.id === child?.id)?.members || 1) > 1;

  function render() {
    if (!child) {
      $('main').innerHTML = `<div class="empty">${TT.STAR}<p>Add a child first, then their stats show up here.</p><a class="pill-btn" href="${TT.BASE}/">Get started</a></div>`;
      return;
    }
    if (!evs.length) {
      $('main').innerHTML = `<div class="empty">${TT.STAR}<p>No tube logs for ${esc(child.name)} yet.<br>Log the first one and the stats show up here.</p><a class="pill-btn" href="${TT.BASE}/">Log one</a></div>`;
      return;
    }
    const s = TT.stats(evs);
    const trend = s.prev7 ? (s.last7 < s.prev7 ? `down from ${s.prev7}` : s.last7 > s.prev7 ? `up from ${s.prev7}` : 'same as the week before') : 'this week';
    const lastTube = s.tubes[s.tubes.length - 1];
    let h = `<section class="tiles">
      <div class="card tile lilac"><p class="label">Since last drop</p><div class="v">${durHTML(s.sinceLast)}</div>
        <div class="d">${s.longestGap ? (s.onRecord ? '✦ new record!' : `record: ${TT.dur(s.longestGap.ms, { short: true })}`) : '&nbsp;'}</div></div>
      <div class="card tile pink"><p class="label">This tube's age</p><div class="v">${s.lastNew ? durHTML(s.sinceNew) : '—'}</div>
        <div class="d">${lastTube ? `${lastTube.redrops} re-drop${lastTube.redrops === 1 ? '' : 's'} so far` : '&nbsp;'}</div></div>
      <div class="card tile"><p class="label">Drops, last 7 days</p><div class="v">${s.last7}</div><div class="d">${trend}</div></div>
      <div class="card tile"><p class="label">All time</p><div class="v">${s.total}</div><div class="d">${s.news} new · ${s.sames} same</div></div>
    </section>`;

    const rec = [];
    const span = g => `${TT.shortDate(g.from)} → ${TT.shortDate(g.to)}`;
    if (s.longestGap) rec.push(['🏆', 'sun', 'Longest stretch, no drops', span(s.longestGap), TT.dur(s.longestGap.ms, { short: true })]);
    if (s.avgGap) rec.push(['⏱️', 'lilac', 'Average time between drops', `over ${s.gaps.length} gaps`, TT.dur(s.avgGap, { short: true })]);
    if (s.longestTube && s.news) rec.push(['💖', 'pink', 'Longest-lasting tube', `from ${TT.shortDate(s.longestTube.start)}${s.longestTube.open ? ', still going' : ''}`, TT.dur(s.longestTube.end - s.longestTube.start, { short: true })]);
    if (s.avgTubeLife) rec.push(['✨', 'pink', 'Average tube lifespan', `${s.tubes.filter(t => !t.open).length} finished tubes`, TT.dur(s.avgTubeLife, { short: true })]);
    if (s.avgRedrops != null) rec.push(['🔁', 'lilac', 'Re-drops per tube', 'on average', s.avgRedrops.toFixed(1)]);
    if (s.mostRedrops && s.mostRedrops.redrops) rec.push(['🌀', 'lilac', 'Most re-drops on one tube', `from ${TT.shortDate(s.mostRedrops.start)}`, s.mostRedrops.redrops]);
    if (s.bestCleanDays) rec.push(['🌙', 'sun', 'Most days in a row with no drop', s.cleanDays ? `current run: ${s.cleanDays}` : 'counts whole calendar days', `${s.bestCleanDays}d`]);
    if (s.busiestDay && s.busiestDay.n > 1) rec.push(['😮‍💨', '', 'Busiest day', s.busiestDay.day.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }), `${s.busiestDay.n} drops`]);
    if (s.shortestGap) rec.push(['⚡', '', 'Quickest re-drop', span(s.shortestGap), TT.dur(s.shortestGap.ms, { short: true })]);
    if (s.avgLength != null) rec.push(['📏', '', 'Average length inserted', `range ${TT.cm(s.lengthRange[0])}–${TT.cm(s.lengthRange[1])}`, TT.cm(Math.round(s.avgLength * 10) / 10)]);
    if (rec.length) h += `<h2 class="sec">Records</h2><section class="card"><ul class="records">${rec.map(([ic, tone, k, sub, v]) =>
      `<li><span class="ic ${tone}">${ic}</span><span class="k">${esc(k)}<small>${esc(sub)}</small></span><span class="val">${esc(String(v))}</span></li>`).join('')}</ul></section>`;

    const lp = Math.round(s.L / s.total * 100);
    h += `<h2 class="sec">Sides</h2><section class="card">
      <div class="split" role="img" aria-label="Left ${s.L}, right ${s.R}">${s.L ? `<div class="l" style="flex:${s.L}">L</div>` : ''}${s.R ? `<div class="r" style="flex:${s.R}">R</div>` : ''}</div>
      <div class="split-key"><span>Left · ${s.L} (${lp}%)</span><span>Right · ${s.R} (${100 - lp}%)</span></div></section>`;

    const days = [];
    const today = TT.dayStart(new Date());
    for (let i = 13; i >= 0; i--) { const d = new Date(today); d.setDate(d.getDate() - i); days.push({ d, n: s.byDay.get(d.getTime()) || 0 }); }
    const maxD = Math.max(1, ...days.map(x => x.n));
    h += `<h2 class="sec">Last two weeks</h2><section class="card"><p class="label">Drops per day</p>
      <div class="chart" data-chart="days">${days.map((x, i) => `<div class="col" data-i="${i}"><div class="bar${x.n ? '' : ' zero'}" style="height:${x.n / maxD * 100}%"></div><span class="x">${i % 2 === 1 ? '' : x.d.toLocaleDateString([], { weekday: 'narrow' })}</span></div>`).join('')}</div>
      <div class="chart-read" id="readDays">Tap a day</div></section>`;

    const buckets = ['12–3a', '3–6a', '6–9a', '9a–12', '12–3p', '3–6p', '6–9p', '9p–12'];
    const maxH = Math.max(1, ...s.hours);
    const top = s.hours.indexOf(Math.max(...s.hours));
    h += `<h2 class="sec">Time of day</h2><section class="card"><p class="label">All drops by hour</p>
      <div class="chart lilac" data-chart="hours">${s.hours.map((n, i) => `<div class="col" data-i="${i}"><div class="bar${n ? '' : ' zero'}" style="height:${n / maxH * 100}%"></div><span class="x">${buckets[i].replace('–', '-')}</span></div>`).join('')}</div>
      <div class="chart-read" id="readHours">Most drops happen <b>${buckets[top]}</b></div></section>`;

    h += `<h2 class="sec">Every entry</h2>`;
    let day = null;
    const list = [...evs].reverse();
    list.forEach((e, i) => {
      const dn = TT.dayName(e.at);
      if (dn !== day) { if (day) h += '</ul>'; h += `<p class="log-day">${esc(dn)}</p><ul class="log">`; day = dn; }
      const prev = list[i + 1];
      const extra = [e.length_cm != null ? TT.cm(e.length_cm) : '', e.note ? esc(e.note) : '', shared() && e.by ? 'by ' + esc(e.by) : ''].filter(Boolean).join(' · ');
      h += `<li><button type="button" data-id="${e.id}">
        <span class="tm">${esc(TT.time(e.at))}</span>
        <span class="mid"><span class="kind-pill ${e.kind}">${e.kind === 'new' ? 'New tube' : 'Same tube'}</span> ${TT.sideName(e.side)}
          <small>${extra || '&nbsp;'}</small></span>
        <span class="gap">${prev ? `+${TT.dur(e.at - prev.at, { short: true })}` : 'first'}</span></button></li>`;
    });
    h += '</ul>';
    $('main').innerHTML = h;

    const read = (chart, el, fmt) => {
      const cols = [...document.querySelectorAll(`[data-chart="${chart}"] .col`)];
      const pick = i => { cols.forEach((c, j) => c.classList.toggle('dim', j !== i)); $(el).innerHTML = fmt(i); };
      cols.forEach((c, i) => { c.onclick = () => pick(i); c.onmouseenter = () => pick(i); });
      document.querySelector(`[data-chart="${chart}"]`).onmouseleave = () => cols.forEach(c => c.classList.remove('dim'));
    };
    read('days', 'readDays', i => `<b>${esc(days[i].d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))}</b>: ${days[i].n} drop${days[i].n === 1 ? '' : 's'}`);
    read('hours', 'readHours', i => `<b>${buckets[i]}</b>: ${s.hours[i]} drop${s.hours[i] === 1 ? '' : 's'} (${Math.round(s.hours[i] / s.total * 100)}%)`);
    document.querySelectorAll('.log button').forEach(b => b.onclick = () => openSheet(evs.find(e => e.id === Number(b.dataset.id))));
  }

  // ----- edit sheet -----
  const sheetEl = $('sheet');
  const sh = TT.sheet(sheetEl, $('sheetBg'));
  let editing = null, pick = {};
  function seg() {
    sheetEl.querySelectorAll('.seg2').forEach(g => g.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', pick[g.dataset.field] === b.dataset.v)));
  }
  sheetEl.querySelectorAll('.seg2 button').forEach(b => b.onclick = () => { pick[b.parentNode.dataset.field] = b.dataset.v; seg(); });
  function openSheet(e) {
    editing = e; pick = { kind: e.kind, side: e.side };
    sheetEl.at.value = TT.toInput(e.at); sheetEl.at.max = TT.toInput(new Date());
    sheetEl.len.value = e.length_cm ?? ''; sheetEl.note.value = e.note || '';
    seg(); sh.open();
  }
  const closeSheet = () => { sh.close(); editing = null; };
  $('sheetBg').addEventListener('click', () => { editing = null; });
  sheetEl.onsubmit = async ev => {
    ev.preventDefault();
    const body = { at: new Date(sheetEl.at.value).toISOString(), kind: pick.kind, side: pick.side, length_cm: sheetEl.len.value === '' ? null : Number(sheetEl.len.value), note: sheetEl.note.value.trim() || null };
    try {
      const { event } = await TT.api(`/children/${child.id}/events/${editing.id}`, { method: 'PATCH', body });
      evs = evs.map(e => (e.id === event.id ? TT.parse({ ...event, by: e.by }) : e)).sort((a, b) => a.at - b.at || a.id - b.id);
      TT.remember(child.id, evs); closeSheet(); render(); TT.toast('Saved ✦');
    } catch (err) { TT.toast(err.message, { err: true }); }
  };
  $('delBtn').onclick = async () => {
    if (!editing || !confirm(`Delete the ${TT.kindName(editing.kind).toLowerCase()} entry from ${TT.when(editing.at)}?`)) return;
    try {
      await TT.api(`/children/${child.id}/events/${editing.id}`, { method: 'DELETE' });
      evs = evs.filter(e => e.id !== editing.id); TT.remember(child.id, evs); closeSheet(); render(); TT.toast('Deleted');
    } catch (err) { TT.toast(err.message, { err: true }); }
  };

  async function load() {
    try {
      kids = await TT.children();
      child = TT.currentChild(kids);
      TT.childPicker(kids, child, c => { child = c; evs = TT.cached(c.id); render(); load(); });
      if (child) evs = await TT.events(child.id);
      render();
    } catch (err) { $('loadErr').textContent = "Couldn't load: " + err.message; $('loadErr').hidden = false; }
  }
  TT.childPicker(kids, child, () => {});
  if (evs.length) render();
  load();
  setInterval(() => { if (!editing && evs.length) render(); }, 60e3);
})();
