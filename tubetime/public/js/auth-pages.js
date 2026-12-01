// Sign in / create account, email confirmation, password reset, and invite pages.
(() => {
  const $ = id => document.getElementById(id);
  const q = new URLSearchParams(location.search);
  TT.sky();
  // Where to go after signing in. Only same-site paths.
  const safe = p => (typeof p === 'string' && /^\/(?![/\\])/.test(p) ? p : TT.BASE + '/');
  const next = safe(q.get('next') || TT.store.get('tt.next') || TT.BASE + '/');
  const done = () => { TT.store.del('tt.next'); location.replace(next); };
  const msg = (text, ok) => { const m = $('msg'); m.textContent = text; m.className = 'msg ' + (ok ? 'ok' : 'err'); };

  const pages = {
    login() {
      if (q.get('error')) { $('topErr').textContent = q.get('error'); $('topErr').hidden = false; }
      if (q.get('next')) TT.store.set('tt.next', next); // survives the email-confirm round trip
      TT.auth('/providers').then(p => {
        for (const k of ['google', 'facebook']) if (p[k]) { $(k).hidden = false; $(k).href = `${TT.BASE}/auth/${k}?next=${encodeURIComponent(next)}`; }
        $('sso').hidden = !p.google && !p.facebook;
      }).catch(() => {});

      const form = $('form');
      let mode = 'login';
      function setMode(m) {
        mode = m;
        document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-selected', b.dataset.mode === m));
        document.querySelector('.tabs').hidden = m === 'forgot';
        $('nameField').hidden = m !== 'signup';
        $('pwField').hidden = m === 'forgot';
        form.password.required = m !== 'forgot';
        form.password.autocomplete = m === 'signup' ? 'new-password' : 'current-password';
        $('pwLabel').textContent = m === 'signup' ? 'Password (10+ characters)' : 'Password';
        $('submit').textContent = { login: 'Sign in', signup: 'Create account', forgot: 'Email me a reset link' }[m];
        $('forgotBtn').hidden = m !== 'login';
        $('backBtn').hidden = m !== 'forgot';
        msg('');
      }
      document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => setMode(b.dataset.mode));
      $('forgotBtn').onclick = () => setMode('forgot');
      $('backBtn').onclick = () => setMode('login');

      form.onsubmit = async e => {
        e.preventDefault();
        const body = { email: form.email.value, password: form.password.value, name: form.name.value };
        if (!/^\S+@\S+\.\S+$/.test(body.email)) return msg('Enter a valid email');
        if (mode !== 'forgot' && !body.password) return msg('Enter your password');
        $('submit').disabled = true;
        try {
          if (mode === 'login') { await TT.auth('/login', { method: 'POST', body }); return done(); }
          const r = await TT.auth(mode === 'signup' ? '/signup' : '/forgot', { method: 'POST', body });
          msg(mode === 'signup' ? `Almost there! We sent a confirmation link to ${body.email}.` : r.message, true);
        } catch (err) { msg(err.message, err.unverified); }
        $('submit').disabled = false;
      };
      if (q.get('signup')) setMode('signup');
    },

    async verify() {
      try {
        await TT.auth('/verify', { method: 'POST', body: { token: q.get('token') } });
        $('status').textContent = 'Email confirmed ✦ Taking you in…';
        setTimeout(done, 700);
      } catch (err) { $('status').textContent = err.message; $('next').hidden = false; }
    },

    reset() {
      const form = $('form');
      form.onsubmit = async e => {
        e.preventDefault();
        try {
          await TT.auth('/reset', { method: 'POST', body: { token: q.get('token'), password: form.password.value } });
          msg('Saved ✦', true); setTimeout(done, 500);
        } catch (err) { msg(err.message); }
      };
    },

    async join() {
      const token = q.get('token') || '';
      let invite;
      try { invite = await TT.api('/invites/' + encodeURIComponent(token), { redirect: false }); }
      catch (err) { $('status').textContent = err.message; return; }
      const who = invite.inviter ? `${invite.inviter} invited you` : "You've been invited";
      $('status').textContent = `${who} to help keep ${invite.child}'s tube log.`;
      const me = await TT.auth('/me').catch(() => null);
      if (!me) {
        const back = location.pathname + location.search;
        $('signinBtn').href = TT.BASE + '/login?next=' + encodeURIComponent(back);
        $('signinBtn').hidden = false;
        return;
      }
      $('joinBtn').hidden = false;
      $('joinBtn').textContent = `Join as ${me.user.name || me.user.email}`;
      $('joinBtn').onclick = async () => {
        try {
          const { child_id } = await TT.api('/invites/accept', { method: 'POST', body: { token } });
          TT.setChild(child_id); location.replace(TT.BASE + '/');
        } catch (err) { $('msg').textContent = err.message; }
      };
    },
  };
  pages[document.body.dataset.page]?.();
})();
