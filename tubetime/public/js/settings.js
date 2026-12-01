// Settings: children (rename, share, remove people, delete) and the account.
(() => {
  const $ = id => document.getElementById(id);
  const esc = TT.esc;
  TT.sky();
  let me = null;
  let kids = [];
  const members = {};

  async function load() {
    try {
      [me, kids] = await Promise.all([TT.auth('/me').then(r => r.user), TT.children()]);
      await Promise.all(kids.map(async k => { members[k.id] = (await TT.api(`/children/${k.id}/members`)).members; }));
      render();
    } catch (err) {
      if (err.status === 401) return location.replace(`${TT.BASE}/login?next=${TT.BASE}/settings`);
      $('loadErr').textContent = err.message; $('loadErr').hidden = false;
    }
  }

  function render() {
    $('kids').innerHTML = kids.map(k => {
      const own = k.role === 'owner';
      const ppl = members[k.id] || [];
      return `<section class="card kid" data-id="${k.id}">
        <div class="kid-head"><h3>${esc(k.name)}</h3><span class="role">${own ? 'Owner' : 'Carer'}</span></div>
        <p class="label">Who can see and log</p>
        <ul class="people">${ppl.map(p => `<li><span class="who">${esc(p.name || p.email)}${p.you ? ' (you)' : ''}<small>${esc(p.email)} · ${p.role}</small></span>
          ${own && !p.you ? `<button class="soft small" data-act="role" data-uid="${p.id}" data-role="${p.role === 'owner' ? 'carer' : 'owner'}">${p.role === 'owner' ? 'Make carer' : 'Make owner'}</button>
          <button class="soft small danger" data-act="remove" data-uid="${p.id}">Remove</button>` : ''}</li>`).join('')}</ul>
        <div class="row-btns">
          ${own ? '<button class="soft" data-act="invite">Invite someone</button><button class="soft" data-act="rename">Rename</button><button class="soft danger" data-act="delete">Delete</button>'
                : '<button class="soft danger" data-act="leave">Leave</button>'}
        </div>
        <div class="invite-box" hidden></div>
      </section>`;
    }).join('') || '<section class="card"><p style="margin:0;font-weight:700;color:var(--muted)">No children yet. Add one below.</p></section>';

    $('acctWho').innerHTML = `Signed in as <b>${esc(me.email)}</b>${me.providers.length ? ` · ${me.providers.map(p => p[0].toUpperCase() + p.slice(1)).join(', ')}` : ''}`;
    $('pwTitle').textContent = me.has_password ? 'Change password' : 'Add a password (optional)';
    $('curField').hidden = !me.has_password;
    $('pwForm').username.value = me.email;
  }

  $('kids').onclick = async e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const card = b.closest('.kid');
    const k = kids.find(x => x.id === Number(card.dataset.id));
    const act = b.dataset.act;
    try {
      if (act === 'invite') {
        const { url } = await TT.api(`/children/${k.id}/invites`, { method: 'POST', body: { role: 'carer' } });
        const box = card.querySelector('.invite-box');
        box.hidden = false;
        box.innerHTML = `Send this link to a partner, grandparent, or nurse. It works once, for 7 days.
          <input class="input" readonly value="${esc(url)}" aria-label="Invite link">
          <div class="row-btns"><button class="soft" data-copy>Copy link</button>${navigator.share ? '<button class="soft" data-share>Share…</button>' : ''}</div>`;
        box.querySelector('[data-copy]').onclick = async () => { await navigator.clipboard.writeText(url).catch(() => box.querySelector('input').select()); TT.toast('Link copied'); };
        const sh = box.querySelector('[data-share]');
        if (sh) sh.onclick = () => navigator.share({ title: `Help log ${k.name}'s tube`, url }).catch(() => {});
        return;
      }
      if (act === 'rename') {
        const name = prompt('New name', k.name);
        if (!name) return;
        await TT.api(`/children/${k.id}`, { method: 'PATCH', body: { name } });
      } else if (act === 'delete') {
        if (prompt(`This deletes ${k.name} and every log entry, for everyone. Type ${k.name} to confirm.`) !== k.name) return;
        await TT.api(`/children/${k.id}`, { method: 'DELETE' });
      } else if (act === 'leave') {
        if (!confirm(`Stop seeing ${k.name}'s log?`)) return;
        await TT.api(`/children/${k.id}/members/${me.id}`, { method: 'DELETE' });
      } else if (act === 'remove') {
        if (!confirm('Remove this person? They won’t see the log any more.')) return;
        await TT.api(`/children/${k.id}/members/${b.dataset.uid}`, { method: 'DELETE' });
      } else if (act === 'role') {
        await TT.api(`/children/${k.id}/members/${b.dataset.uid}`, { method: 'PATCH', body: { role: b.dataset.role } });
      }
      await load();
      TT.toast('Done ✦');
    } catch (err) { TT.toast(err.message, { err: true }); }
  };

  $('addKid').onsubmit = async e => {
    e.preventDefault();
    try {
      const { child } = await TT.api('/children', { method: 'POST', body: { name: e.target.name.value } });
      e.target.reset(); TT.setChild(child.id); await load(); TT.toast(`Added ${child.name}`);
    } catch (err) { TT.toast(err.message, { err: true }); }
  };

  $('pwForm').onsubmit = async e => {
    e.preventDefault();
    const f = e.target;
    try {
      await TT.auth('/change-password', { method: 'POST', body: { current: f.current.value, password: f.password.value } });
      f.current.value = ''; f.password.value = ''; me.has_password = true; render();
      TT.toast('Password saved. Other devices were signed out.');
    } catch (err) { TT.toast(err.message, { err: true }); }
  };

  const bye = () => { TT.store.clear(); location.replace(TT.BASE + '/login'); };
  $('logout').onclick = () => TT.auth('/logout', { method: 'POST', body: {} }).then(bye, bye);
  $('logoutAll').onclick = () => confirm('Sign out on every phone and computer?') && TT.auth('/sign-out-everywhere', { method: 'POST', body: {} }).then(bye, bye);
  $('delAcct').onclick = async () => {
    const typed = prompt(`This deletes your account. Children only you can see are deleted with all their entries; shared children stay with the others.\n\nType your email (${me.email}) to confirm.`);
    if (!typed) return;
    try { await TT.auth('/delete-account', { method: 'POST', body: { confirm_email: typed } }); bye(); }
    catch (err) { TT.toast(err.message, { err: true }); }
  };

  load();
})();
