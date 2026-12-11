import { Preview, Thumb, parseModel } from '/viewer.js';

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, '');
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  for (const k of kids.flat()) n.append(k instanceof Node ? k : document.createTextNode(k ?? ''));
  return n;
};

async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
  if (opts.json) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.json); }
  if (opts.form) init.body = opts.form;
  const r = await fetch('/api' + path, init);
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/login') { showLogin(); throw new Error('Bitte erneut anmelden.'); }
  if (!r.ok) throw new Error(data.error || 'Fehler (' + r.status + ')');
  return data;
}

let toastTimer;
function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}

/* ---------- Formatierung ---------- */
const fmtDate = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' });
};
const fmtDur = (min) => { const h = Math.floor(min / 60), m = min % 60; return h ? `${h} Std. ${m} Min.` : `${m} Min.`; };
const fmtG = (g) => g.toLocaleString('de-DE', { maximumFractionDigits: 1 }) + ' g';

/* ---------- State ---------- */
let me = null, config = null, previews = [];

/* ---------- Login / Start ---------- */
function showLogin() {
  me = null;
  ['#paneOrders', '#paneMine', '#paneUsers'].forEach((s) => $(s).replaceChildren());
  $('#appView').classList.add('hidden');
  $('#loginView').classList.remove('hidden');
  closeOverlay();
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#loginError').textContent = '';
  try {
    const { user } = await api('/login', { method: 'POST', json: { username: $('#loginUser').value, password: $('#loginPass').value } });
    $('#loginPass').value = '';
    await start(user);
  } catch (err) { $('#loginError').textContent = err.message; }
});
$('#logoutBtn').addEventListener('click', async () => { await api('/logout', { method: 'POST' }).catch(() => {}); showLogin(); });
$('#pwBtn').addEventListener('click', openPasswordDialog);

async function start(user) {
  me = user;
  config = await api('/config');
  $('#loginView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#whoName').textContent = me.username;
  $('#whoRole').textContent = me.role === 'admin' ? 'Chef' : 'Kunde';
  buildTabs();
}

function buildTabs() {
  const tabs = me.role === 'admin'
    ? [['orders', 'Alle Bestellungen'], ['users', 'Benutzer']]
    : [['mine', 'Meine Bestellungen']];
  const nav = $('#tabs');
  nav.replaceChildren(...tabs.map(([id, label]) =>
    el('button', { class: 'tab', role: 'tab', 'data-tab': id, onclick: () => selectTab(id) }, label)));
  selectTab(tabs[0][0]);
}

function selectTab(id) {
  document.querySelectorAll('.tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === id)));
  ['orders', 'mine', 'users'].forEach((p) => $('#pane' + p[0].toUpperCase() + p.slice(1)).classList.toggle('hidden', p !== id));
  previews.length = 0;
  if (id === 'orders') renderOrders($('#paneOrders'), true);
  if (id === 'mine') renderOrders($('#paneMine'), false);
  if (id === 'users') renderUsers();
}

/* ---------- Bestelltabelle ---------- */
async function renderOrders(pane, admin) {
  pane.replaceChildren(el('p', { class: 'muted' }, 'Lade …'));
  let orders;
  try { ({ orders } = await api('/orders')); } catch (e) { pane.replaceChildren(el('p', { class: 'error' }, e.message)); return; }

  const head = el('div', { class: 'pane-head' },
    el('div', {}, el('h2', {}, admin ? 'Alle Bestellungen' : 'Meine Bestellungen'),
      el('span', { class: 'muted' }, `${orders.length} ${orders.length === 1 ? 'Bestellung' : 'Bestellungen'}`)),
    el('button', { class: 'btn primary', onclick: openWizard }, '+ Neuer Druckauftrag'));

  let body;
  if (!orders.length) body = el('div', { class: 'empty' }, 'Noch keine Bestellungen.');
  else {
    const cols = admin
      ? ['Benutzer', 'Voransicht', 'Dauer', 'Filament', 'Material', 'Ort', 'Datum', '']
      : ['Voransicht', 'Material', 'Ort', 'Datum'];
    const rows = orders.map((o) => {
      const canvas = el('canvas', { class: 'thumb', title: 'Ziehen zum Drehen' });
      new Thumb(canvas, async () => (await fetch(`/api/orders/${o.id}/file`, { credentials: 'same-origin' })).arrayBuffer(), o.fileName);
      const prev = el('td', {}, canvas, el('div', { class: 'thumb-hint' }, o.fileName.length > 24 ? o.fileName.slice(0, 22) + '…' : o.fileName));
      const cells = admin
        ? [el('td', {}, o.user), prev,
          el('td', {}, '≈ ' + fmtDur(o.durationMin)),
          el('td', {}, fmtG(o.filamentG), el('span', { class: 'sub' }, `(${fmtG(o.filamentBaseG)} + 20 %)`)),
          el('td', {}, o.material), el('td', {}, o.location), el('td', {}, fmtDate(o.date)),
          el('td', { class: 'actions' },
            el('a', { class: 'btn small', href: `/api/orders/${o.id}/file?download=1` }, 'Datei'),
            el('button', { class: 'btn small danger', onclick: () => delOrder(o, pane) }, 'Löschen'))]
        : [prev, el('td', {}, o.material), el('td', {}, o.location), el('td', {}, fmtDate(o.date))];
      return el('tr', {}, cells);
    });
    body = el('div', { class: 'tablewrap' }, el('table', {},
      el('thead', {}, el('tr', {}, cols.map((c) => el('th', {}, c)))), el('tbody', {}, rows)));
  }
  pane.replaceChildren(head, el('div', { class: 'card' }, body));
}

async function delOrder(o, pane) {
  if (!confirm(`Bestellung von „${o.user}“ (${o.fileName}) wirklich löschen?`)) return;
  try { await api('/orders/' + o.id, { method: 'DELETE' }); renderOrders(pane, true); } catch (e) { toast(e.message, true); }
}

/* ---------- Benutzerverwaltung (Chef) ---------- */
async function renderUsers() {
  const pane = $('#paneUsers');
  const { users } = await api('/users');
  const form = el('form', { class: 'card inline-form', onsubmit: async (e) => {
    e.preventDefault();
    try {
      await api('/users', { method: 'POST', json: { username: $('#nuName').value, password: $('#nuPass').value } });
      toast('Benutzer angelegt'); renderUsers();
    } catch (err) { toast(err.message, true); }
  } },
    el('label', {}, 'Neuer Benutzername', el('input', { id: 'nuName', required: true, minlength: 3, autocomplete: 'off' })),
    el('label', {}, 'Passwort (min. 8 Zeichen)', el('input', { id: 'nuPass', type: 'text', required: true, minlength: 8, autocomplete: 'off' })),
    el('button', { class: 'btn primary', type: 'submit' }, 'Benutzer anlegen'));
  const rows = users.map((u) => el('tr', {},
    el('td', {}, u.username), el('td', {}, u.role === 'admin' ? 'Chef' : 'Kunde'), el('td', {}, String(u.orders)),
    el('td', { class: 'actions' },
      el('button', { class: 'btn small', onclick: async () => {
        const p = prompt(`Neues Passwort für ${u.username} (min. 8 Zeichen):`);
        if (!p) return;
        try { await api(`/users/${u.id}/password`, { method: 'POST', json: { password: p } }); toast('Passwort geändert'); } catch (e) { toast(e.message, true); }
      } }, 'Passwort setzen'),
      u.role === 'admin' ? '' : el('button', { class: 'btn small danger', onclick: async () => {
        if (!confirm(`Benutzer „${u.username}“ samt allen Bestellungen löschen?`)) return;
        try { await api('/users/' + u.id, { method: 'DELETE' }); renderUsers(); } catch (e) { toast(e.message, true); }
      } }, 'Löschen'))));
  pane.replaceChildren(
    el('div', { class: 'pane-head' }, el('h2', {}, 'Benutzer')),
    form,
    el('div', { class: 'card tablewrap' }, el('table', {},
      el('thead', {}, el('tr', {}, ['Benutzername', 'Rolle', 'Bestellungen', ''].map((c) => el('th', {}, c)))), el('tbody', {}, rows))));
}

/* ---------- Dialoge ---------- */
let activePreview = null;
function openOverlay(node) {
  $('#dialog').replaceChildren(node);
  $('#overlay').classList.remove('hidden');
}
function closeOverlay() {
  if (activePreview) { activePreview.destroy(); activePreview = null; }
  $('#overlay').classList.add('hidden');
  $('#dialog').replaceChildren();
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#overlay').classList.contains('hidden')) closeOverlay(); });

function openPasswordDialog() {
  const err = el('p', { class: 'error' });
  const form = el('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    try {
      await api('/password', { method: 'POST', json: { oldPassword: $('#pwOld').value, newPassword: $('#pwNew').value } });
      closeOverlay(); toast('Passwort geändert');
    } catch (x) { err.textContent = x.message; }
  } },
    el('h2', {}, 'Passwort ändern'),
    el('label', {}, 'Altes Passwort', el('input', { id: 'pwOld', type: 'password', autocomplete: 'current-password', required: true })),
    el('label', {}, 'Neues Passwort (min. 8 Zeichen)', el('input', { id: 'pwNew', type: 'password', autocomplete: 'new-password', required: true, minlength: 8 })),
    err,
    el('div', { class: 'dialog-actions' },
      el('button', { class: 'btn', type: 'button', onclick: closeOverlay }, 'Abbrechen'),
      el('button', { class: 'btn primary', type: 'submit' }, 'Speichern')));
  openOverlay(form);
}

/* ---------- Bestell-Assistent ---------- */
function openWizard() {
  const data = { file: null, fileName: '', size: null, material: null, location: null, date: null };
  const STEPS = ['Datei', 'Material', 'Ort', 'Datum', 'Prüfen'];
  let step = 0, weekOffset = 0;

  const frame = (title, body, { next = 'Weiter', canNext, onNext, last } = {}) => {
    const bar = el('ol', { class: 'steps' }, STEPS.map((_, i) => el('li', { class: i < step ? 'done' : i === step ? 'now' : '' })));
    const back = step > 0
      ? el('button', { class: 'btn', type: 'button', onclick: () => go(step - 1) }, '← Zurück')
      : el('button', { class: 'btn', type: 'button', onclick: closeOverlay }, 'Abbrechen');
    const nextBtn = el('button', { class: 'btn primary', id: 'nextBtn', disabled: !canNext, onclick: onNext || (() => go(step + 1)) }, last ? 'Bestellen' : next + ' →');
    return el('div', {}, bar,
      el('div', { class: 'stepno' }, `Schritt ${step + 1} von ${STEPS.length}`),
      el('h2', {}, title), body,
      el('div', { class: 'dialog-actions' }, back, el('div', { class: 'right' }, nextBtn)));
  };
  const enable = (on) => { const b = $('#nextBtn'); if (b) b.disabled = !on; };

  function go(i) {
    if (activePreview) { activePreview.destroy(); activePreview = null; }
    step = i; render();
  }

  function render() {
    if (step === 0) renderFile();
    else if (step === 1) renderChoice('Aus welchem Material soll gedruckt werden?', config.materials, 'material');
    else if (step === 2) renderChoice('Wo soll der Druck abgeholt werden?', config.locations, 'location');
    else if (step === 3) renderDate();
    else renderSummary();
  }

  /* 1: Datei */
  function renderFile() {
    const info = el('p', { class: 'meta' });
    const holder = el('div', { class: 'preview3d' });
    const input = el('input', { type: 'file', accept: '.stl,.obj', class: 'hidden' });
    const drop = el('div', { class: 'drop', tabindex: 0, role: 'button' },
      el('strong', {}, 'Datei auswählen oder hierher ziehen'), el('br'),
      el('span', {}, `.stl oder .obj · max. ${config.maxUploadMB} MB`),
      el('br'), el('span', { class: 'meta' }, 'In Blender: Datei → Exportieren → STL'));
    const err = el('p', { class: 'error' });

    const take = async (f) => {
      err.textContent = '';
      if (!f) return;
      if (!/\.(stl|obj)$/i.test(f.name)) { err.textContent = 'Bitte eine .stl- oder .obj-Datei wählen.'; return; }
      if (f.size > config.maxUploadMB * 1024 * 1024) { err.textContent = 'Die Datei ist zu groß.'; return; }
      try {
        const { geometry, size } = parseModel(await f.arrayBuffer(), f.name);
        data.file = f; data.fileName = f.name; data.size = size;
        if (!activePreview) activePreview = new Preview(holder);
        holder.classList.remove('hidden');
        activePreview.setGeometry(geometry);
        info.replaceChildren(el('b', {}, f.name), ` · ${size.map((v) => v.toFixed(0)).join(' × ')} mm · Mit der Maus drehen, mit dem Mausrad zoomen`);
        const [bx, by, bz] = config.printer.volume;
        const flat = (size[0] <= bx && size[1] <= by) || (size[0] <= by && size[1] <= bx);
        if (!(flat && size[2] <= bz)) { err.textContent = `Achtung: Das Modell ist größer als der Bauraum (${bx} × ${by} × ${bz} mm).`; enable(false); }
        else enable(true);
      } catch (e) { err.textContent = 'Datei konnte nicht gelesen werden: ' + e.message; enable(false); }
    };
    input.addEventListener('change', () => take(input.files[0]));
    drop.addEventListener('click', () => input.click());
    drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); take(e.dataTransfer.files[0]); });

    openOverlay(frame('Deine 3D-Datei', el('div', { class: 'stack' }, drop, input, holder, info, err), { canNext: !!data.file }));
    holder.classList.add('hidden');
    if (data.file) take(data.file);
  }

  /* 2 + 3: Auswahl-Karten */
  function renderChoice(title, options, key) {
    const wrap = el('div', { class: 'choices' });
    options.forEach((o) => {
      const b = el('button', { class: 'choice', type: 'button', 'aria-pressed': String(data[key] === o), onclick: () => {
        data[key] = o;
        wrap.querySelectorAll('.choice').forEach((c) => c.setAttribute('aria-pressed', String(c === b)));
        enable(true);
      } }, o);
      wrap.append(b);
    });
    if (options.length === 1 && !data[key]) data[key] = options[0]; // nur eine Möglichkeit -> vorausgewählt
    wrap.querySelectorAll('.choice').forEach((c) => c.setAttribute('aria-pressed', String(c.textContent === data[key])));
    openOverlay(frame(title, wrap, { canNext: !!data[key] }));
  }

  /* 4: Datum – Wochenansicht, erste 3 Tage gesperrt */
  function renderDate() {
    const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
    const ymd = (d) => d.toISOString().slice(0, 10);
    const today = parse(config.today);
    const wd = (today.getUTCDay() + 6) % 7; // Montag = 0
    const weekStart = new Date(today); weekStart.setUTCDate(today.getUTCDate() - wd + weekOffset * 7);

    const grid = el('div', { class: 'week' });
    for (let i = 0; i < 7; i++) {
      const d = new Date(weekStart); d.setUTCDate(weekStart.getUTCDate() + i);
      const s = ymd(d);
      const blocked = s < config.minDate;
      const b = el('button', { class: 'day', type: 'button', disabled: blocked,
        title: blocked ? 'Noch nicht verfügbar' : '', 'aria-pressed': String(data.date === s),
        onclick: () => {
          data.date = s;
          grid.querySelectorAll('.day').forEach((c) => c.setAttribute('aria-pressed', String(c === b)));
          label.textContent = 'Gewählt: ' + fmtDate(s);
          enable(true);
        } },
        el('span', { class: 'wd' }, d.toLocaleDateString('de-DE', { weekday: 'short', timeZone: 'UTC' })),
        el('span', { class: 'dn' }, String(d.getUTCDate())),
        el('span', { class: 'mo' }, d.toLocaleDateString('de-DE', { month: 'short', timeZone: 'UTC' })));
      grid.append(b);
    }
    const label = el('p', { class: 'meta' }, data.date ? 'Gewählt: ' + fmtDate(data.date) : 'Bitte einen Tag wählen.');
    const range = `${weekStart.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', timeZone: 'UTC' })} – ${new Date(weekStart.getTime() + 6 * 864e5).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })}`;
    const nav = el('div', { class: 'weekhead' },
      el('button', { class: 'btn small', type: 'button', disabled: weekOffset <= 0, onclick: () => { weekOffset--; renderDate(); } }, '‹ Woche'),
      el('strong', {}, range),
      el('button', { class: 'btn small', type: 'button', onclick: () => { weekOffset++; renderDate(); } }, 'Woche ›'));
    const note = el('p', { class: 'meta' }, `Die ersten 3 Tage ab heute sind grau und nicht wählbar. Frühester Termin: ${fmtDate(config.minDate)}.`);
    openOverlay(frame('Wunschtermin', el('div', { class: 'stack' }, nav, grid, label, note), { canNext: !!data.date }));
  }

  /* 5: Zusammenfassung */
  function renderSummary() {
    const sum = el('dl', { class: 'summary' },
      el('dt', {}, 'Benutzer'), el('dd', {}, me.username),
      el('dt', {}, 'Datei'), el('dd', {}, `${data.fileName} (${data.size.map((v) => v.toFixed(0)).join(' × ')} mm)`),
      el('dt', {}, 'Material'), el('dd', {}, data.material),
      el('dt', {}, 'Ort'), el('dd', {}, data.location),
      el('dt', {}, 'Datum'), el('dd', {}, fmtDate(data.date)));
    const err = el('p', { class: 'error' });
    const body = el('div', { class: 'stack' }, sum, err,
      el('p', { class: 'meta' }, 'Zum Ändern kannst du mit „Zurück“ zu jedem Schritt gehen.'));
    openOverlay(frame('Bestellung prüfen', body, { last: true, canNext: true, onNext: async () => {
      const b = $('#nextBtn'); b.disabled = true; b.textContent = 'Sende …'; err.textContent = '';
      const fd = new FormData();
      fd.append('material', data.material); fd.append('location', data.location); fd.append('date', data.date);
      fd.append('file', data.file, data.fileName);
      try {
        await api('/orders', { method: 'POST', form: fd });
        closeOverlay(); toast('Bestellung aufgegeben ✓');
        selectTab(me.role === 'admin' ? 'orders' : 'mine');
      } catch (e) { err.textContent = e.message; b.disabled = false; b.textContent = 'Bestellen'; }
    } }));
  }

  render();
}

/* ---------- Start ---------- */
(async () => {
  try { const { user } = await api('/me'); user ? await start(user) : showLogin(); } catch { showLogin(); }
})();
