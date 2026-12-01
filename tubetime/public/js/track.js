// The log screen: two timers, when / which tube / side / length, and the big Log button.
(() => {
  const $ = id => document.getElementById(id);
  TT.sky();

  let kids = TT.cachedChildren();
  let child = TT.currentChild(kids);
  let evs = child ? TT.cached(child.id) : [];
  const st = { at: null, kind: null, side: null, len: null, saving: false };

  // ----- children / onboarding -----
  function showMode() {
    $('onboard').hidden = !!child;
    $('tracker').hidden = !child;
    $('dock').hidden = !child;
    TT.childPicker(kids, child, c => { child = c; evs = TT.cached(c.id); st.side = null; defaults(); renderAll(); load(); });
  }
  $('onboard').onsubmit = async e => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    try {
      const { child: c } = await TT.api('/children', { method: 'POST', body: { name: e.target.name.value } });
      kids = await TT.children(); child = kids.find(k => k.id === c.id); TT.setChild(c.id); evs = [];
      showMode(); defaults(); renderAll();
    } catch (err) { TT.toast(err.message, { err: true }); }
    btn.disabled = false;
  };

  // ----- timers -----
  const timerHTML = ms => TT.durParts(ms).map(([n, u]) => `${n}<small>${u}</small>`).join('');
  function renderTimers() {
    const s = TT.stats(evs);
    $('tNew').innerHTML = s.lastNew ? timerHTML(s.sinceNew) : '<span class="empty-big">—</span>';
    $('sNew').innerHTML = s.lastNew ? TT.esc(`${TT.when(s.lastNew.at)} · ${s.lastNew.side}`) : '&nbsp;';
    $('tDrop').innerHTML = s.last ? timerHTML(s.sinceLast) + (s.onRecord ? '<br><span class="badge">✦ record stretch!</span>' : '') : '<span class="empty-big">—</span>';
    $('sDrop').innerHTML = s.last ? TT.esc(`${TT.when(s.last.at)} · ${s.last.side}${s.last.kind === 'new' ? ' · new' : ''}`) : '&nbsp;';
    renderRecent();
  }
  function renderRecent() {
    const last = evs.slice(-3).reverse();
    $('recentCard').hidden = !last.length;
    $('recent').innerHTML = last.map(e => `<li>
      <span class="kind-pill ${e.kind}">${e.kind === 'new' ? 'New' : 'Same'}</span>
      <span class="t">${TT.esc(TT.when(e.at))}<small>${TT.sideName(e.side)}${e.length_cm != null ? ' · ' + TT.cm(e.length_cm) : ''}${kids.find(k => k.id === child?.id)?.members > 1 && e.by ? ' · ' + TT.esc(e.by) : ''}</small></span>
      <span class="ago">${TT.dur(Date.now() - e.at, { short: true })} ago</span></li>`).join('');
  }

  // ----- when -----
  const current = () => st.at || new Date();
  function renderWhen() {
    const d = current();
    $('whenTime').textContent = TT.time(d);
    $('whenDay').innerHTML = st.at ? TT.esc(TT.dayName(d)) : `${TT.esc(TT.dayName(d))} <span class="live">now</span>`;
    $('nowBtn').hidden = !st.at;
    if (document.activeElement !== $('picker')) { $('picker').max = TT.toInput(new Date()); $('picker').value = TT.toInput(d); }
    const room = Date.now() - d.getTime();
    document.querySelectorAll('.nudges .plus').forEach(b => { b.disabled = !st.at || room < 60e3 * 0.5; });
  }
  function setAt(d) {
    st.at = d >= Date.now() - 30e3 ? null : d; // caught up with now: go back to live
    renderWhen();
  }
  document.querySelectorAll('.nudges button').forEach(b => b.onclick = () => {
    const d = new Date(current().getTime() + Number(b.dataset.n) * 60e3);
    d.setSeconds(0, 0);
    setAt(new Date(Math.min(d, Date.now())));
    if (navigator.vibrate) navigator.vibrate(8);
  });
  $('nowBtn').onclick = () => setAt(new Date());
  const syncPicker = () => { const p = $('picker'); if (document.activeElement !== p) { p.max = TT.toInput(new Date()); p.value = TT.toInput(current()); } };
  $('picker').addEventListener('pointerdown', syncPicker);
  $('picker').addEventListener('focus', syncPicker);
  $('picker').onclick = e => { try { e.target.showPicker(); } catch {} };
  $('picker').oninput = $('picker').onchange = e => {
    if (!e.target.value) return;
    const d = new Date(e.target.value);
    if (!isNaN(d)) setAt(new Date(Math.min(d, Date.now())));
  };

  // ----- kind & side -----
  function renderChoices() {
    document.querySelectorAll('.kind').forEach(b => b.setAttribute('aria-pressed', b.dataset.kind === st.kind));
    document.querySelectorAll('.seg button').forEach(b => b.setAttribute('aria-pressed', b.dataset.side === st.side));
    const last = evs[evs.length - 1];
    $('sideHint').textContent = last ? (st.side === last.side ? 'same as last time' : `last time: ${TT.sideName(last.side).toLowerCase()}`) : '';
    const btn = $('logBtn');
    btn.disabled = !st.kind || !st.side || st.saving;
    btn.className = 'big-btn' + (st.kind === 'same' ? ' same' : '');
    btn.textContent = st.saving ? 'Saving…' : !st.kind ? 'Pick new or same' : !st.side ? 'Pick a side' : st.kind === 'new' ? '✦ Log new tube' : '✦ Log re-drop';
  }
  document.querySelectorAll('.kind').forEach(b => b.onclick = () => { st.kind = st.kind === b.dataset.kind ? null : b.dataset.kind; renderChoices(); });
  document.querySelectorAll('.seg button').forEach(b => b.onclick = () => { st.side = b.dataset.side; renderChoices(); });

  // ----- length -----
  function lenStart() { const l = [...evs].reverse().find(e => e.length_cm != null); return l ? l.length_cm : 20; }
  function renderLen() {
    const r = $('len');
    r.classList.toggle('blank', st.len == null);
    $('lenVal').textContent = st.len == null ? 'Not set' : TT.cm(st.len);
    $('lenVal').classList.toggle('blank', st.len == null);
    $('lenClear').hidden = st.len == null;
    if (st.len != null) r.value = st.len;
    const lastLen = [...evs].reverse().find(e => e.length_cm != null);
    $('lenHint').textContent = lastLen ? `last: ${TT.cm(lastLen.length_cm)}` : '';
  }
  $('len').oninput = e => { st.len = Number(e.target.value); renderLen(); };
  $('lenMinus').onclick = () => { st.len = Math.max(10, (st.len ?? lenStart() + 0.5) - 0.5); renderLen(); };
  $('lenPlus').onclick = () => { st.len = Math.min(40, (st.len ?? lenStart() - 0.5) + 0.5); renderLen(); };
  $('lenClear').onclick = () => { st.len = null; $('len').value = lenStart(); renderLen(); };

  // ----- log -----
  $('logBtn').onclick = async () => {
    if (!st.kind || !st.side || st.saving || !child) return;
    st.saving = true; renderChoices();
    const cid = child.id;
    const body = { at: current().toISOString(), kind: st.kind, side: st.side, length_cm: st.len };
    try {
      const { event } = await TT.api(`/children/${cid}/events`, { method: 'POST', body });
      evs.push(TT.parse(event)); evs.sort((a, b) => a.at - b.at || a.id - b.id);
      TT.remember(cid, evs);
      const wasNew = st.kind === 'new';
      st.at = null; st.kind = null; st.len = null; $('len').value = lenStart();
      if (navigator.vibrate) navigator.vibrate([15, 40, 15]);
      TT.toast(wasNew ? 'New tube logged ✦' : 'Re-drop logged ✦', {
        action: 'Undo', ms: 9000, onAction: async () => {
          try {
            await TT.api(`/children/${cid}/events/${event.id}`, { method: 'DELETE' });
            if (child.id !== cid) return TT.toast('Undone');
            evs = evs.filter(e => e.id !== event.id); TT.remember(cid, evs);
            st.kind = event.kind; st.side = event.side; st.len = event.length_cm;
            const at = new Date(event.at); st.at = Date.now() - at > 60e3 ? at : null;
            renderAll(); TT.toast('Undone');
          } catch (err) { TT.toast(err.message, { err: true }); }
        },
      });
    } catch (err) {
      TT.toast("Didn't save: " + err.message, { err: true });
    }
    st.saving = false;
    renderAll();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  function renderAll() { if (!child) return; renderTimers(); renderWhen(); renderChoices(); renderLen(); }
  function defaults() {
    const last = evs[evs.length - 1];
    if (!st.side && last) st.side = last.side;
    $('len').value = lenStart();
  }

  async function load() {
    try {
      kids = await TT.children();
      const was = child?.id;
      child = TT.currentChild(kids);
      showMode();
      if (!child) return;
      const fresh = await TT.events(child.id);
      if (child.id !== (was ?? child.id)) st.side = null;
      evs = fresh;
      $('loadErr').hidden = true;
      defaults(); renderAll();
    } catch (err) {
      $('loadErr').textContent = "Couldn't load the log: " + err.message;
      $('loadErr').hidden = false;
    }
  }

  showMode(); defaults(); renderAll();
  load();
  setInterval(() => { renderTimers(); renderWhen(); }, 15e3);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
})();
