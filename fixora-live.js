'use strict';
/* FIXORA live mode. Loaded after the website's own script.
   It keeps the existing screens and styles, and swaps the browser-only demo data for the Supabase server.
   It does nothing until fixora-config.js is filled in. */
(() => {
const CFG = window.FIXORA_CONFIG || {};
if (!CFG.supabaseUrl || !CFG.supabaseAnonKey) return;
const BASE = CFG.supabaseUrl.replace(/\/+$/, '');
const SESSION_KEY = 'fixora-session', CART_KEY = 'fixora-live-cart';
const POLICY_DATE = '3 December 2026';

/* ---------- server calls ---------- */
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* kept in memory only */ } }
};
let auth = store.get(SESSION_KEY);

async function call(path, body, token) {
  const headers = { apikey: CFG.supabaseAnonKey, 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  let res;
  try { res = await fetch(BASE + path, { method: 'POST', headers, body: JSON.stringify(body || {}) }); }
  catch (e) { throw new Error('Could not reach the FIXORA server. Check your internet and try again.'); }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  if (!res.ok) {
    const err = new Error(data?.message || data?.msg || data?.error_description || 'Something went wrong. Try again.');
    err.status = res.status; err.code = data?.error_code || data?.code;
    throw err;
  }
  return data;
}
function keep(s) {
  auth = s ? { access: s.access_token, refresh: s.refresh_token, expires: Date.now() + (s.expires_in || 3600) * 1000, email: s.user?.email } : null;
  store.set(SESSION_KEY, auth);
}
let renewing = null;
function renew() {
  renewing = renewing || call('/auth/v1/token?grant_type=refresh_token', { refresh_token: auth.refresh })
    .then(keep, e => { if (e.status >= 400 && e.status < 500) keep(null); throw e; })
    .finally(() => { renewing = null; });
  return renewing;
}
async function rpc(name, args) {
  if (!auth) throw new Error('Please sign in first.');
  if (Date.now() > auth.expires - 60000) await renew();
  try { return await call('/rest/v1/rpc/' + name, args, auth.access); }
  catch (e) {
    if (e.status !== 401 || !auth) throw e;
    await renew();
    return call('/rest/v1/rpc/' + name, args, auth.access);
  }
}
async function signIn(email, password) { keep(await call('/auth/v1/token?grant_type=password', { email, password })); }
async function signUp(email, password) {
  let res;
  try { res = await call('/auth/v1/signup', { email, password }); }
  catch (e) {
    // the same person may already have an account (for example, a technician who now books a repair)
    if (!/already/i.test(e.message)) throw e;
    try { return await signIn(email, password); } catch (x) { throw new Error('This email already has an account. Choose Sign in.'); }
  }
  if (!res?.access_token) throw new Error('Check your email, confirm your address, then choose Sign in.');
  keep(res);
}
async function signOut(to) {
  const token = auth?.access;
  keep(null); drafts = {}; photoById.clear(); idByPhoto.clear(); ui.modal = null; ui.confirm = null;
  blank(); go(to || 'home'); toast('Signed out');
  if (token) { try { await call('/auth/v1/logout', {}, token); } catch (e) { /* already signed out here */ } }
}

/* ---------- state ---------- */
const photoById = new Map(), idByPhoto = new Map();
let snapshot = '';
function blank() {
  snapshot = '';
  state = { v: 1, customers: [], techs: [], bookings: [], orders: [], messages: [], payments: [], ledger: [], payouts: [], alerts: [], delivery: null, isAdmin: false,
    settings: { rate: RATE, visitFee: VISIT, deposit: 500, minBalance: 100 }, cart: store.get(CART_KEY) || {}, seq: { booking: 0, receipt: 0, order: 0, person: 0 }, session: { customer: null, tech: null } };
  ui.staff = false;
}
save = () => { store.set(CART_KEY, state.cart); return true; };

const BILL_KEYS = ['estimate', 'approved', 'final'];
async function loadPhotos(data) {
  const want = new Set();
  data.bookings.forEach(b => {
    if (data.isAdmin && !['est_review', 'cust_approval'].includes(b.status)) return; // keep the admin page light
    (b.request.photos || []).forEach(id => want.add(id));
    BILL_KEYS.forEach(k => (b[k]?.photos || []).forEach(id => want.add(id)));
  });
  if (data.isAdmin) data.payments.filter(p => p.status === 'submitted').forEach(p => want.add(p.shot));
  const missing = [...want].filter(id => !photoById.has(id));
  for (let i = 0; i < missing.length; i += 12) {
    const got = await rpc('get_photos', { p_ids: missing.slice(i, i + 12) });
    Object.entries(got || {}).forEach(([id, src]) => { photoById.set(id, src); idByPhoto.set(src, id); });
  }
}
const resolve = list => (list || []).map(id => photoById.get(id)).filter(Boolean);

async function refresh() {
  if (!auth) { blank(); return true; }
  const account = auth.email;
  const data = await rpc('get_state', {});
  if (auth?.email !== account) return false; // signed out or switched while loading
  const next = JSON.stringify(data);
  if (next === snapshot) return false;
  await loadPhotos(data);
  if (auth?.email !== account) return false;
  data.bookings.forEach(b => {
    b.request = { photos: resolve(b.request.photos) };
    BILL_KEYS.forEach(k => { if (b[k]) b[k].photos = resolve(b[k].photos); });
  });
  const unread = (state.alerts || []).filter(a => a.unread).length, wasAdmin = state.isAdmin;
  state = { ...state, ...data };
  ui.staff = !!data.isAdmin;
  snapshot = next;
  if (wasAdmin && data.alerts.filter(a => a.unread).length > unread) toast('New admin alert');
  return true;
}

async function upload(src) {
  if (idByPhoto.has(src)) return idByPhoto.get(src);
  const id = await rpc('add_photo', { p_data: src });
  idByPhoto.set(src, id); photoById.set(id, src);
  return id;
}
const uploadAll = async list => { const ids = []; for (const src of list) ids.push(await upload(src)); return ids; };

// Payment screenshots need to stay readable, so they are shrunk less than job photos.
function shrinkShot(file) {
  return new Promise((ok, no) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); no(new Error('That file could not be read as a photo. Choose a JPG or PNG.')); };
    img.onload = () => {
      const s = Math.min(1, 1500 / Math.max(img.width, img.height)), c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * s)); c.height = Math.max(1, Math.round(img.height * s));
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); ok(c.toDataURL('image/jpeg', 0.72));
    };
    img.src = url;
  });
}

/* One server action at a time, then reload and redraw. */
let working = false;
async function act(fn, message, form) {
  if (working) return false;
  working = true; document.body.style.cursor = 'progress';
  const wasSignedIn = !!auth;
  try {
    await fn();
    snapshot = ''; await refresh();
    render(); if (message) toast(message);
    return true;
  } catch (e) {
    if (ui.modal?.processing) { ui.modal.processing = false; renderModal(); }
    if (form && form.isConnected) fail(form, e.message); else toast(e.message);
    if (wasSignedIn && !auth) { blank(); render(); }
    return false;
  } finally { working = false; document.body.style.cursor = ''; }
}

/* ---------- small shared pieces ---------- */
const lastPayment = (kind, ref) => (state.payments || []).filter(p => p.kind === kind && p.ref === ref).pop();
const rejectedNote = p => `<p class="note"><b>Payment not confirmed</b><span>${esc(p.reason)} (UTR ${esc(p.utr)}). Please check and send the proof again.</span></p>`;
const checkingNote = p => `<p class="note"><b>Payment proof received</b><span>FIXORA is checking ${money(p.amount)}, UTR ${esc(p.utr)}. You will get a message once it is confirmed.</span></p>`;
const password = (k, auto) => field('Password (8 characters or more)', input(k, 'password', `type="password" autocomplete="${auto}"`));
const emailField = k => field('Email', input(k, 'email', 'type="email" autocomplete="email" placeholder="name@example.com"'));
const signedAs = () => `<p class="small muted">Signed in as ${esc(auth.email)}. <button type="button" class="link" data-action="live-out">Use another account</button></p>`;
const table = (heads, rows, none) => rows.length ? `<div class="scroll-x"><table class="data"><thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : `<p class="muted">${none}</p>`;
const section = (title, html, none) => `<section class="stack"><h2>${title}</h2>${html ? `<div class="grid g2" style="align-items:start">${html}</div>` : `<p class="muted">${none}</p>`}</section>`;
const signed = n => (n < 0 ? '−' : '+') + money(Math.abs(n));
const KIND = { topup: 'Top-up', commission: 'Commission', adjustment: 'Adjustment', refund: 'Refund' };

demoNext = () => '';

/* ---------- customer ---------- */
authCard = () => {
  if (auth) {
    draft('profile', () => ({ name: '', mobile: '' }));
    return `<div class="card narrow"><h3>Complete your customer details</h3>${signedAs()}<form data-form="profile" novalidate>
      ${field('Full name', input('profile', 'name', 'type="text" autocomplete="name"'))}
      ${field('Mobile number (WhatsApp)', input('profile', 'mobile', 'type="tel" inputmode="numeric" autocomplete="tel" placeholder="10-digit number"'))}
      ${legalLine()}<p class="err" role="alert"></p><button class="btn btn-primary">Save and continue</button></form></div>`;
  }
  const reg = ui.auth === 'register';
  draft('reg', () => ({ name: '', mobile: '', email: '', password: '' })); draft('login', () => ({ email: '', password: '' }));
  return `<div class="card narrow">
    <div class="seg" role="group" aria-label="Register or sign in"><button data-action="auth" data-mode="register" aria-pressed="${reg}">New customer</button><button data-action="auth" data-mode="signin" aria-pressed="${!reg}">Sign in</button></div>
    ${reg ? `<form data-form="register" novalidate>
      ${field('Full name', input('reg', 'name', 'type="text" autocomplete="name"'))}
      ${field('Mobile number (WhatsApp)', input('reg', 'mobile', 'type="tel" inputmode="numeric" autocomplete="tel" placeholder="10-digit number"'))}
      ${emailField('reg')}${password('reg', 'new-password')}
      ${legalLine()}<p class="err" role="alert"></p><button class="btn btn-primary">Create account</button></form>`
    : `<form data-form="signin" novalidate>${emailField('login')}${password('login', 'current-password')}
      <p class="err" role="alert"></p><button class="btn btn-primary">Sign in</button></form>`}
    <p class="small muted">Forgot your password? Call FIXORA.</p></div>`;
};

const baseShell = customerShell;
customerShell = (tab, inner) => {
  let extra = '';
  if (tab === 'bookings' && me()) {
    const orders = {};
    state.payments.filter(p => p.kind === 'order' && p.payer === me().id).forEach(p => { orders[p.ref] = p; });
    extra = Object.values(orders).filter(p => p.status !== 'verified').map(p => `<div class="card narrow"><span class="mono">${p.ref}</span>${p.status === 'submitted' ? checkingNote(p) : `<p class="note"><b>Order not placed</b><span>${esc(p.reason)}. Add the items to your cart again, or call FIXORA.</span></p>`}</div>`).join('');
  }
  return baseShell(tab, extra + inner);
};

const baseCustomerCard = customerCard;
customerCard = b => {
  let html = baseCustomerCard(b);
  const kind = b.status === 'pay_pending' ? 'visit' : b.status === 'final_due' ? 'final' : '';
  if (!kind) return html;
  const p = lastPayment(kind, b.id);
  const button = new RegExp(`<button class="btn btn-accent" data-action="pay-${kind}"[^>]*>[^<]*</button>`);
  const due = kind === 'final' ? balanceDue(billTotal(b.final)) : 0;
  if (p?.status === 'submitted') return html.replace(button, () => checkingNote(p));
  const cash = due ? `<p class="note"><span>Paying cash? Give ${money(due)} to the technician. They record it and you get a message.</span></p>` : '';
  return html.replace(button, m => (p?.status === 'rejected' ? rejectedNote(p) : '') + m + cash);
};

const baseMessages = VIEWS.messages;
VIEWS.messages = () => baseMessages().replace('These are previews of the SMS and email for your mobile number and email. This demo does not send them.', 'Messages FIXORA creates for your email and WhatsApp are listed here.');
const baseHome = VIEWS.home;
VIEWS.home = () => baseHome().replace('by SMS and email', 'by email and WhatsApp');

/* ---------- payment window ---------- */
// UPI rules do not allow a website button or link to start a payment to a personal UPI ID: the UPI app
// refuses it "for security reasons". So the customer copies the ID and pays from inside the UPI app.
function payByUpiId(amount) {
  const t = document.createElement('template');
  t.innerHTML = qrSample(amount);
  const img = t.content.querySelector('img');
  return `<div class="stack" style="align-items:center;text-align:center">
    <b style="overflow-wrap:anywhere;user-select:all">UPI ID: ${FIXORA_UPI_ID}</b>
    <button type="button" class="btn btn-primary btn-block" data-action="copy-upi">Copy UPI ID</button>
    <ol class="small" style="text-align:left;margin:0;padding-left:20px">
      <li>Tap <b>Copy UPI ID</b>.</li>
      <li>Open Google Pay, PhonePe, Paytm or BHIM and choose to pay a <b>UPI ID</b>.</li>
      <li>Paste the ID. Check the receiver's name shows <b>${esc(FIXORA_UPI_NAME)}</b>, then pay <b>${money(amount)}</b>.</li>
      <li>Come back here, enter the 12-digit UTR number and add the screenshot.</li>
    </ol>
    ${img ? `<span class="qr">${img.outerHTML}</span>
    <p class="small muted">Or scan this QR using a second phone.</p>` : ''}
  </div>`;
}
const baseModal = modalHtml;
modalHtml = () => {
  const m = ui.modal;
  if (m?.type === 'shot') return `<div class="overlay" data-overlay><div class="modal" data-type="photo" role="dialog" aria-modal="true" tabindex="-1"><div class="row between"><h2>Payment screenshot</h2><button class="icon-btn" data-action="close" aria-label="Close photo">${icon('x', 20)}</button></div><div class="zoom"><img src="${esc(m.src)}" alt="Payment screenshot"></div></div></div>`;
  if (m?.type !== 'pay') return baseModal();
  draft('proof', () => ({ utr: '' }));
  const body = m.processing ? '<div class="spinner"></div><p style="text-align:center;padding-bottom:20px" role="status">Sending your proof…</p>'
    : `<div class="row between"><h2>${m.title}</h2><button class="icon-btn" data-action="close" aria-label="Close payment">${icon('x', 20)}</button></div>
    <p class="amount">${money(m.amount)}</p>
    ${payByUpiId(m.amount)}
    ${field('UPI reference (UTR) number, 12 digits', input('proof', 'utr', 'type="text" inputmode="numeric" autocomplete="off" maxlength="14"'))}
    <div class="field"><span>Upload payment screenshot</span><input type="file" accept="image/*" id="payment-proof"><small class="muted">After paying, attach the success screenshot. FIXORA must verify it before it is confirmed.</small></div>
    <button class="btn btn-accent" data-action="submit-payment-proof">Submit payment proof for verification</button>
    <p class="small muted">Your payment is confirmed only after FIXORA finds it in its account.</p>`;
  return `<div class="overlay" data-overlay><div class="modal" data-type="pay" role="dialog" aria-modal="true" tabindex="-1">${body}</div></div>`;
};

/* ---------- technician ---------- */
techLogin = () => {
  draft('tlogin', () => ({ email: '', password: '' }));
  return `<div class="wrap page"><div class="narrow stack"><div><p class="muted small">Technician portal</p><h1>Sign in to your jobs</h1></div>
    ${auth ? `<div class="card">${signedAs()}<p>This account has not applied as a technician yet.</p><a class="btn btn-primary" href="#join">Apply to join</a></div>`
    : `<form class="card" data-form="tech-signin" novalidate>${emailField('tlogin')}${password('tlogin', 'current-password')}<p class="err" role="alert"></p><button class="btn btn-primary">Sign in</button></form>`}
    <div class="portal tech"><h2>New to FIXORA?</h2><p>Apply to repair TVs and mobile phones. FIXORA keeps 9% of the total bill.</p><a class="btn" href="#join">Apply to join</a></div></div></div>`;
};

const baseJoin = VIEWS.join;
VIEWS.join = () => {
  const s = state.settings;
  let html = baseJoin();
  const account = auth ? signedAs() : emailField('join') + password('join', 'new-password');
  html = html.replace('<fieldset><legend>What can you repair?</legend>', () => account + '<fieldset><legend>What can you repair?</legend>');
  html = html.replace('I agree to the 9% commission on the total bill,', () => `I agree to the 9% commission on the total bill, the ${money(s.deposit)} balance deposit and ${money(s.minBalance)} minimum balance,`);
  return html.replace('FIXORA checks your identity and skills before activating your account.', () => `FIXORA checks your identity and skills. After approval you pay a ${money(s.deposit)} balance deposit. On cash jobs the 9% commission is taken from this balance. You need at least ${money(s.minBalance)} to receive jobs.`);
};

const headFor = (t, extra) => `<div class="portal-head"><div><p class="muted small">Technician portal</p><h1>${esc(t.name)}</h1></div><div class="row">${extra}<button class="btn btn-line btn-sm" data-action="tech-out">Sign out</button></div></div>`;

function depositView(t) {
  const s = state.settings, p = lastPayment('topup', t.id);
  return `<div class="wrap page"><div class="narrow stack">${headFor(t, '')}<div class="card"><h3>You are approved. One step left.</h3>
    <p>Pay the ${money(s.deposit)} balance deposit. It stays in your FIXORA balance and pays the commission on cash jobs. Keep at least ${money(s.minBalance)} to receive jobs.</p>
    <p class="small muted">Balance now: <b>${money(t.balance)}</b></p>
    ${p?.status === 'submitted' ? checkingNote(p) : `${p?.status === 'rejected' ? rejectedNote(p) : ''}<button class="btn btn-accent" data-action="pay-deposit">Pay ${money(s.deposit)} deposit</button>`}</div></div></div>`;
}

function walletBody(t) {
  const s = state.settings, p = lastPayment('topup', t.id);
  const ledger = state.ledger.filter(l => l.techId === t.id), payouts = state.payouts.filter(x => x.techId === t.id);
  const due = round2(payouts.filter(x => x.status === 'due').reduce((a, x) => a + Number(x.amount), 0));
  draft('topup', () => ({ amount: '' }));
  return `<div class="stack"><div class="revenue"><p>Your FIXORA balance</p><span class="big">${money(t.balance)}</span><p>Keep at least ${money(s.minBalance)} to receive jobs.</p>
      <dl class="split"><div><dt>FIXORA owes you</dt><dd>${money(due)}</dd></div><div><dt>Jobs</dt><dd>${t.balance >= s.minBalance ? 'Open' : 'Blocked'}</dd></div></dl></div>
    ${p?.status === 'submitted' ? checkingNote(p) : `${p?.status === 'rejected' ? rejectedNote(p) : ''}<form class="card" data-form="topup" novalidate>${field('Add to balance (₹100 or more)', input('topup', 'amount', 'type="number" min="100" step="1" inputmode="numeric"'))}<p class="err" role="alert"></p><button class="btn btn-primary">Pay by UPI</button></form>`}
    <h2>Balance history</h2>${table(['Date', 'Entry', 'Booking', 'Amount', 'Balance'], ledger.map(l => [when(l.at), `${KIND[l.kind]}${l.note && l.kind !== 'commission' ? `<br><span class="small muted">${esc(l.note)}</span>` : ''}`, l.booking || '–', signed(l.amount), `<b>${money(l.balance)}</b>`]), 'No entries yet.')}
    <h2>Payments from FIXORA</h2>${table(['Booking', 'Job type', 'Amount', 'Status'], payouts.map(x => [x.booking, x.method === 'cash' ? 'Cash job (visit fee)' : 'Online job', money(x.amount), x.status === 'paid' ? `Paid, ref ${esc(x.utr)}` : 'Due']), 'No payments yet.')}</div>`;
}

function liveTechView(tab) {
  const t = meTech();
  if (!t) return techLogin();
  if (t.status !== 'approved') return techView(tab);
  if (!t.depositPaid) return depositView(t);
  const s = state.settings;
  const toggle = `<button class="avail" role="switch" aria-checked="${t.available && !t.busy && t.canWork}" data-action="toggle-avail" ${t.busy ? 'disabled' : ''}><span>${t.busy ? 'Busy on a job' : t.available && t.canWork ? 'Available' : 'Offline'}</span><span class="knob"></span></button>`;
  const mine = state.bookings.filter(b => b.techId === t.id).slice().reverse();
  const nav = `<nav class="tabs" aria-label="Technician portal">${[['technician', 'jobs', 'Work assignments'], ['revenue', 'revenue', 'Total revenue'], ['wallet', 'wallet', 'Balance']].map(x => `<a href="#${x[0]}" ${tab === x[1] ? 'aria-current="page"' : ''}>${x[2]}</a>`).join('')}</nav>`;
  const low = t.balance < s.minBalance ? `<p class="note"><b>Your balance is ${money(t.balance)}</b><span>You need at least ${money(s.minBalance)} to receive new jobs. <a href="#wallet">Top up now</a>.</span></p>` : '';
  const page = body => `<div class="wrap page">${headFor(t, toggle)}${nav}${body}</div>`;
  if (tab === 'revenue') return page(revenueBody(t, mine));
  if (tab === 'wallet') return page(`<div class="narrow stack">${walletBody(t)}</div>`);
  const now = mine.filter(b => ACTIVE_FOR_TECH.includes(b.status)), waiting = mine.filter(b => b.status === 'final_due'), past = mine.filter(b => ['closed', 'declined'].includes(b.status));
  return page(`<div class="narrow stack">${low}
    ${now.length ? now.map(techCard).join('') : empty('No job assigned right now', t.available && t.canWork ? 'You are available. FIXORA will offer you the next matching job.' : 'Switch to Available to receive job offers.')}
    ${waiting.length ? `<h2 style="margin-top:16px">Waiting for payment</h2>${waiting.map(techCard).join('')}` : ''}
    ${past.length ? `<h2 style="margin-top:16px">Past jobs</h2>${past.map(techCard).join('')}` : ''}</div>`);
}
VIEWS.technician = () => liveTechView('jobs');
VIEWS.revenue = () => liveTechView('revenue');
VIEWS.wallet = () => liveTechView('wallet');
GROUP.wallet = 'tech';

const baseTechCard = techCard;
techCard = b => {
  const html = baseTechCard(b);
  if (b.status !== 'final_due') return html;
  const due = balanceDue(billTotal(b.final)), p = lastPayment('final', b.id);
  let box = '';
  if (p?.status === 'submitted') box = '<p class="note">The customer paid by UPI. FIXORA is checking it. Do not collect cash.</p>';
  else if (due) box = ui.confirm === 'cash:' + b.id
    ? `<div class="note"><b>Did you receive ${money(due)} in cash?</b><span>The 9% commission, ${money(earnings(b).commission)}, will be taken from your balance.</span><div class="row"><button class="btn btn-primary btn-sm" data-action="cash-yes" data-id="${b.id}">Yes, I received it</button><button class="btn btn-line btn-sm" data-action="confirm-no">Go back</button></div></div>`
    : `<button class="btn btn-accent" data-action="cash-ask" data-id="${b.id}">I received ${money(due)} in cash</button>`;
  return html.replace(/<\/div><\/article>$/, () => box + '</div></article>');
};

/* ---------- admin dashboard ---------- */
staffLogin = () => {
  draft('staff', () => ({ email: '', password: '' }));
  return `<div class="wrap page"><div class="narrow stack"><div><p class="muted small">FIXORA staff</p><h1>Company panel sign in</h1></div>
    ${auth ? `<div class="card">${signedAs()}<p>This account is not a FIXORA admin.</p></div>`
    : `<form class="card" data-form="staff-signin" novalidate>${emailField('staff')}${password('staff', 'current-password')}<p class="err" role="alert"></p><button class="btn btn-primary">Sign in</button></form>`}
    <p class="small muted">This panel is for FIXORA staff only.</p></div></div>`;
};

const PAY_KIND = { visit: 'Visit fee', final: 'Final bill', order: 'Accessory order', topup: 'Technician balance' };
const who = id => customer(id)?.name || tech(id)?.name || 'Unknown';

VIEWS.company = () => {
  if (!ui.staff) return staffLogin();
  const B = state.bookings, T = state.techs, s = state.settings;
  const proofs = state.payments.filter(p => p.status === 'submitted');
  const apps = T.filter(t => t.status === 'pending');
  const check = B.filter(b => b.status === 'est_review'), assign = B.filter(b => b.status === 'paid'), unpaid = B.filter(b => b.status === 'final_due');
  const closed = B.filter(b => b.status === 'closed'), orders = state.orders.filter(o => o.status === 'placed');
  const due = state.payouts.filter(p => p.status === 'due');
  const unread = state.alerts.filter(a => a.unread).length;
  const commission = round2(closed.reduce((a, b) => a + Number(b.commission), 0));
  const verified = kind => round2(state.payments.filter(p => p.status === 'verified' && p.kind === kind).reduce((a, p) => a + Number(p.amount), 0));
  const head = b => `<div class="row between"><span class="mono">${b.id}</span>${pill(b, true)}</div><h3>${esc(b.device)}, ${esc(b.brand)} ${esc(b.model)}</h3><p class="small muted">${esc(who(b.custId))}, +91 ${customer(b.custId)?.mobile}, ${dayText(b.date)}, ${b.slot}</p>`;

  const proofCards = proofs.map(p => {
    const k = 'rej:' + p.id; draft(k, () => ({ reason: '' }));
    const src = photoById.get(p.shot);
    return `<div class="card"><div class="row between"><span class="mono">${p.kind === 'topup' ? 'TOP-UP' : p.ref}</span><span class="price">${money(p.amount)}</span></div>
      <dl class="kv"><dt>For</dt><dd>${PAY_KIND[p.kind]}</dd><dt>From</dt><dd>${esc(who(p.payer))}</dd><dt>UTR</dt><dd class="mono">${esc(p.utr)}</dd><dt>Sent</dt><dd>${when(p.at)}</dd></dl>
      ${src ? `<div class="photos"><button type="button" class="thumb" data-action="shot" data-id="${p.shot}" aria-label="View payment screenshot"><img src="${esc(src)}" alt="Payment screenshot"></button></div>` : ''}
      <p class="small muted">Find this UTR and amount in your bank or UPI app first. A screenshot alone can be faked.</p>
      <button class="btn btn-primary" data-action="pay-verify" data-id="${p.id}">I checked my account: verify</button>
      <details ${drafts[k].reason ? 'open' : ''}><summary>Reject</summary><form data-form="reject-pay" data-id="${p.id}" novalidate>${field('Reason sent to the payer', input(k, 'reason', 'type="text" placeholder="For example, amount not received"'))}<button class="btn btn-line">Reject payment</button></form></details></div>`;
  }).join('');

  const appCards = apps.map(t => `<div class="card"><h3>${esc(t.name)}</h3><dl class="kv"><dt>Mobile</dt><dd>+91 ${t.mobile}</dd><dt>Email</dt><dd>${esc(t.email)}</dd><dt>Skills</dt><dd>${t.skills.join(', ')}</dd><dt>Experience</dt><dd>${t.exp} years</dd></dl><p class="small muted">Check identity and skills before you approve.</p><div class="row"><button class="btn btn-primary grow" data-action="tech-approve" data-id="${t.id}">Approve</button><button class="btn btn-line" data-action="tech-reject" data-id="${t.id}">Reject</button></div></div>`).join('');

  const billCards = check.map(b => {
    const k = 'back:' + b.id; draft(k, () => ({ note: '' }));
    return `<div class="card">${head(b)}<p class="small"><b>${esc(who(b.techId))}:</b> ${esc(b.estimate.notes)}</p>${billTable(b.estimate)}${gallery('Before repair photo', b, 'estimate')}
      <button class="btn btn-primary" data-action="verify" data-id="${b.id}">Verify and send to customer</button>
      <details ${drafts[k].note ? 'open' : ''}><summary>Send back to technician</summary><form data-form="sendback" data-id="${b.id}" novalidate>${field('What needs to be corrected?', area(k, 'note', 'For example: add the part price'))}<p class="err" role="alert"></p><button class="btn btn-line">Send back</button></form></details></div>`;
  }).join('');

  const assignCards = assign.map(b => {
    const k = 'offer:' + b.id; draft(k, () => ({ tech: '' }));
    const list = T.filter(t => t.canWork && t.available && !t.busy && t.skills.includes(b.device));
    const declined = b.log.filter(l => l.text.endsWith('declined the job')).pop();
    return `<div class="card">${head(b)}<p class="small">${esc(b.issue)}</p><p class="small muted">${esc(b.address)}</p>${declined ? `<p class="small" style="color:var(--warn)">${esc(declined.text)}</p>` : ''}
      ${list.length ? `<form data-form="offer" data-id="${b.id}" novalidate>${field('Assign to an available technician', `<select id="${k}-tech" data-k="${k}" data-f="tech">${list.map(t => `<option value="${t.id}" ${drafts[k].tech === t.id ? 'selected' : ''}>${esc(t.name)} (balance ${money(t.balance)})</option>`).join('')}</select>`)}<button class="btn btn-primary">Offer job</button></form>`
      : `<p class="note">No technician is free for this device. They must be approved, have at least ${money(s.minBalance)} and be set to Available.</p>`}</div>`;
  }).join('');

  const unpaidCards = unpaid.map(b => {
    const p = lastPayment('final', b.id), amount = balanceDue(billTotal(b.final));
    return `<div class="card">${head(b)}<p>Balance ${money(amount)}, technician ${esc(who(b.techId))}.</p>${p?.status === 'submitted' ? '<p class="note">UPI proof is waiting above.</p>'
      : !amount ? '<p class="note">No balance. The customer confirms to close.</p>'
      : ui.confirm === 'cash:' + b.id ? `<div class="note"><b>Record cash and deduct commission?</b><div class="row"><button class="btn btn-primary btn-sm" data-action="cash-yes" data-id="${b.id}">Yes, record cash</button><button class="btn btn-line btn-sm" data-action="confirm-no">Go back</button></div></div>`
      : `<button class="btn btn-line" data-action="cash-ask" data-id="${b.id}">Technician collected cash</button>`}</div>`;
  }).join('');

  const payoutCards = due.map(p => {
    const k = 'po:' + p.id; draft(k, () => ({ utr: '' }));
    const t = tech(p.techId);
    return `<div class="card"><div class="row between"><span class="mono">${p.booking}</span><span class="price">${money(p.amount)}</span></div><p class="small">Pay <b>${esc(t?.name)}</b>, +91 ${t?.mobile}. ${p.method === 'cash' ? 'Visit fee from a cash job.' : `Bill ${money(p.total)} less commission ${money(p.commission)}.`}</p>
      <form data-form="payout" data-id="${p.id}" novalidate>${field('Reference number after you pay', input(k, 'utr', 'type="text"'))}<p class="err" role="alert"></p><button class="btn btn-primary">Mark as paid</button></form></div>`;
  }).join('');

  const members = T.filter(t => t.status !== 'pending');
  draft('wal', () => ({ tech: '', type: 'topup', amount: '', utr: '', note: '' }));
  const walletForm = members.length ? `<form class="card" data-form="wallet" novalidate><h3>Add a top-up, correction or refund</h3>
    ${field('Technician', `<select id="wal-tech" data-k="wal" data-f="tech"><option value="">Choose</option>${members.map(t => `<option value="${t.id}" ${drafts.wal.tech === t.id ? 'selected' : ''}>${esc(t.name)} (${money(t.balance)})</option>`).join('')}</select>`)}
    ${field('Entry', `<select id="wal-type" data-k="wal" data-f="type">${[['topup', 'Verified top-up'], ['adjustment', 'Correction (+ or −)'], ['refund', 'Refund to technician']].map(o => `<option value="${o[0]}" ${drafts.wal.type === o[0] ? 'selected' : ''}>${o[1]}</option>`).join('')}</select>`)}
    <div class="two">${field('Amount (₹)', input('wal', 'amount', 'type="number" step="0.01" inputmode="decimal"'))}${field('UPI reference (needed for top-up)', input('wal', 'utr', 'type="text"'))}</div>
    ${field('Reason (needed for correction or refund)', input('wal', 'note', 'type="text"'))}<p class="err" role="alert"></p><button class="btn btn-primary">Save entry</button></form>` : '';

  // one tap opens WhatsApp or email with the confirmation or receipt already written; the staff member presses Send
  const messageCards = B.filter(b => b.visitPay && b.status !== 'declined').slice().reverse().slice(0, 8).map(b => {
    const c = customer(b.custId);
    if (!c) return '';
    const done = b.status === 'closed' && b.finalPay && b.final;
    const title = done ? 'Final receipt' : 'Slot confirmation';
    const body = done
      ? `FIXORA receipt ${b.finalPay.receipt}\nHello ${c.name}, your repair for booking ${b.id} is complete. Total bill ${money(billTotal(b.final))}. Visit fee paid earlier ${money(b.visitPay.amount)} (receipt ${b.visitPay.receipt}). Balance received ${money(b.finalPay.amount)} (receipt ${b.finalPay.receipt}). Thank you.\nHelp: +91 88849 91102`
      : `FIXORA booking confirmed\nHello ${c.name}, your slot is booked.\nBooking: ${b.id}\nDevice: ${b.device}\nDate: ${dayText(b.date)}, ${b.slot}\nPayment received: ${money(b.visitPay.amount)} (receipt ${b.visitPay.receipt}). It will be deducted from your final bill.\nHelp: +91 88849 91102`;
    return `<div class="card"><div class="row between"><span class="mono">${b.id}</span><b>${title}</b></div><p class="small">${esc(c.name)}, +91 ${c.mobile}</p>
      <a class="btn btn-primary" data-send="whatsapp" href="https://wa.me/91${c.mobile}?text=${encodeURIComponent(body)}" target="_blank" rel="noopener">Send on WhatsApp</a>
      <a class="btn btn-line" data-send="email" href="mailto:${esc(c.email)}?subject=${encodeURIComponent('FIXORA ' + title.toLowerCase() + ' ' + b.id)}&amp;body=${encodeURIComponent(body)}">Send by email</a></div>`;
  }).join('');

  const d = state.delivery || {};
  return `<div class="wrap page stack-lg"><div class="stack"><div class="row between"><div><p class="muted small">FIXORA staff</p><h1>Company panel</h1></div><div class="row"><button class="btn btn-line btn-sm" data-action="reload">Refresh</button><button class="btn btn-line btn-sm" data-action="staff-out">Sign out</button></div></div>
      <div class="counts"><div><b>${proofs.length}</b><span>Payments to verify</span></div><div><b>${apps.length}</b><span>Technician applications</span></div><div><b>${check.length}</b><span>Bills to verify</span></div><div><b>${assign.length}</b><span>Jobs to assign</span></div><div><b>${due.length}</b><span>Payouts due</span></div><div><b>${money(commission)}</b><span>Commission earned</span></div></div></div>
    <section class="stack"><h2>Alerts${unread ? ` (${unread} new)` : ''}</h2>
      <p class="small muted">Email and WhatsApp: ${d.sent || 0} sent, ${d.waiting || 0} waiting, ${d.failed || 0} failed.${d.failed ? ` Last error: ${esc(d.lastError)}` : ''}</p>
      <div class="row">${unread ? '<button class="btn btn-line btn-sm" data-action="seen">Mark all as read</button>' : ''}${d.failed ? '<button class="btn btn-line btn-sm" data-action="retry">Retry failed messages</button>' : ''}</div>
      <details><summary>Latest alerts</summary>${table(['When', 'Alert', 'Details'], state.alerts.map(a => [when(a.at), a.unread ? `<b>${esc(a.subject)}</b>` : esc(a.subject), esc(a.body)]), 'No alerts yet.')}</details></section>
    ${section('Verify UPI payments', proofCards, 'No payments are waiting.')}
    ${section('Send confirmation and receipt to customers', messageCards, 'Nothing to send yet. It appears after you verify a visit fee.')}
    ${section('Technician applications', appCards, 'No new applications.')}
    ${section('Verify technician bills', billCards, 'No bills are waiting.')}
    ${section('Assign jobs', assignCards, 'No paid bookings are waiting for a technician.')}
    ${section('Waiting for final payment', unpaidCards, 'No jobs are waiting for payment.')}
    ${section('Payouts to technicians', payoutCards, 'Nothing is due.')}
    <section class="stack"><h2>Technicians and balances</h2>${table(['Technician', 'Mobile', 'Status', 'Balance', 'Can get jobs', ''], members.map(t => [esc(t.name), '+91 ' + t.mobile, t.status === 'approved' ? (t.depositPaid ? 'Active' : 'Approved, deposit not paid') : 'Rejected', `<b>${money(t.balance)}</b>`, t.canWork ? 'Yes' : 'No', t.status === 'approved' ? `<button class="btn btn-line btn-sm" data-action="tech-reject" data-id="${t.id}">Suspend</button>` : `<button class="btn btn-line btn-sm" data-action="tech-approve" data-id="${t.id}">Approve</button>`]), 'No technicians yet.')}${walletForm}</section>
    <section class="stack"><h2>Balance entries and deductions</h2>${table(['Date', 'Technician', 'Entry', 'Booking', 'Amount', 'Balance', 'Reference / reason'], state.ledger.map(l => [when(l.at), esc(who(l.techId)), KIND[l.kind], l.booking || '–', signed(l.amount), money(l.balance), esc([l.utr, l.note].filter(Boolean).join(', '))]), 'No entries yet.')}</section>
    ${section('Accessory orders to deliver', orders.map(o => `<div class="card"><div class="row between"><span class="mono">${o.id}</span><span class="price">${money(o.total)}</span></div><p class="small">${o.items.map(i => `${esc(i.name)} × ${i.qty}`).join(', ')}</p><p class="small muted">${esc(who(o.custId))}, +91 ${customer(o.custId)?.mobile}: ${esc(o.address)}</p><button class="btn btn-line" data-action="delivered" data-id="${o.id}">Mark delivered</button></div>`).join(''), 'No orders are waiting.')}
    <section class="stack"><h2>All bookings</h2>${table(['Booking', 'Customer', 'Device', 'Technician', 'Status', 'Bill', ''], B.slice().reverse().map(b => { const bill = b.final || b.approved || b.estimate; const free = ['offered', 'scheduled', 'est_review', 'est_returned', 'cust_approval'].includes(b.status) && !b.approved; return [`<span class="mono">${b.id}</span>`, esc(who(b.custId)), esc(b.device), b.techId ? esc(who(b.techId)) : 'Not assigned', pill(b, true), bill ? money(billTotal(bill)) : '–',
      !free ? '' : ui.confirm === 'release:' + b.id ? `<button class="btn btn-danger btn-sm" data-action="release-yes" data-id="${b.id}">Confirm</button> <button class="btn btn-line btn-sm" data-action="confirm-no">Keep</button>` : `<button class="btn btn-line btn-sm" data-action="release-ask" data-id="${b.id}">Reassign</button>`]; }), 'Bookings will appear here.')}</section>
    <section class="stack"><h2>FIXORA commission, 9% of total bill</h2>${table(['Booking', 'Commission', 'Total bill', 'Paid by', 'Technician'], closed.slice().reverse().map(b => [`<span class="mono">${b.id}</span>`, `<b>${money(Number(b.commission))}</b>`, money(billTotal(b.final)), b.finalPay.method === 'cash' ? 'Cash' : 'Online', esc(who(b.techId))]), 'Commission appears here after a job is paid.')}</section>
    <section class="stack"><h2>Verified UPI money received</h2><div class="counts"><div><b>${money(verified('visit'))}</b><span>Visit fees</span></div><div><b>${money(verified('final'))}</b><span>Final balances</span></div><div><b>${money(verified('order'))}</b><span>Accessory sales</span></div><div><b>${money(verified('topup'))}</b><span>Technician top-ups</span></div></div></section></div>`;
};

/* ---------- terms and privacy ---------- */
const partners = TERMS.find(c => c[0] === 'Technician partners');
if (partners) partners[1].push(
  'After approval, a technician pays a ₹500 balance deposit by UPI. A technician receives jobs only while the balance is ₹100 or more.',
  'On a cash job, the technician collects the balance from the customer and the 9% commission is taken from the technician’s FIXORA balance. FIXORA pays the technician the visit fee it holds.',
  'On an online job, the customer pays FIXORA and FIXORA pays the technician the total bill less 9% commission.',
  'When a technician leaves, any unused balance is returned after dues are settled. A balance below zero must be paid to FIXORA.',
  'No visit fee or commission share is paid to the technician when the customer declines the repair.');
const demoClause = PRIVACY.findIndex(c => c[0] === 'This demo website');
if (demoClause >= 0) PRIVACY[demoClause] = ['Where your details are kept', [
  'Your account, bookings, photos and payment proofs are stored on our database provider, Supabase.',
  'We send updates to your email and WhatsApp number through email and WhatsApp Business service providers.',
  'Payments are made in your own UPI app. We keep the reference number and the screenshot you upload.',
  'Your sign-in, cart, language and colour choices are saved in your browser.',
  'Fonts are loaded from Google Fonts, which receives your internet address.']];
['terms', 'privacy'].forEach(k => { const base = VIEWS[k]; VIEWS[k] = () => base().replace(UPDATED, POLICY_DATE); });
const footNote = document.querySelector('.foot-note');
if (footNote) footNote.textContent = 'UPI payments are checked by FIXORA before they are confirmed. Updates are sent by email and WhatsApp.';

/* ---------- buttons ---------- */
const id = el => el.dataset.id;
Object.assign(ACTIONS, {
  'live-out': () => signOut(route()),
  'customer-out': () => signOut('home'),
  'tech-out': () => signOut('technician'),
  'staff-out': () => signOut('home'),
  'reload': () => act(async () => {}, 'Updated'),
  'pay-final': el => {
    const b = booking(id(el)), amount = balanceDue(billTotal(b.final));
    if (amount) return openPay('final', b.id, amount, 'Pay final bill');
    return act(() => rpc('close_zero_balance', { p_booking: b.id }), 'Booking closed');
  },
  'pay-deposit': () => openPay('topup', meTech().id, state.settings.deposit, 'Balance deposit'),
  'copy-upi': () => {
    const failed = () => toast('Could not copy. Press and hold the UPI ID to copy it.');
    if (!navigator.clipboard) return failed();
    navigator.clipboard.writeText(FIXORA_UPI_ID).then(() => toast('UPI ID copied. Now open your UPI app.'), failed);
  },
  'submit-payment-proof': () => {
    const m = ui.modal, file = $('#payment-proof')?.files?.[0];
    const utr = (drafts.proof?.utr || '').replace(/\s/g, '');
    if (!m) return;
    if (!/^\d{12}$/.test(utr)) return toast('Enter the 12-digit UPI reference (UTR) number from your payment app.');
    if (!file) return toast('Please upload your payment screenshot first.');
    if (!file.type.startsWith('image/')) return toast('Please choose an image screenshot.');
    if (working) return;
    return act(async () => {
      const src = await shrinkShot(file);
      m.processing = true; renderModal();
      const shot = await upload(src);
      try {
        if (m.kind === 'order') {
          const items = Object.fromEntries(cartItems().map(i => [i.key, i.qty]));
          await rpc('submit_order', { p_items: items, p_address: m.address, p_utr: utr, p_shot: shot });
          state.cart = {}; save(); delete drafts.checkout;
        } else {
          await rpc('submit_payment', { p_kind: m.kind, p_ref: m.id, p_amount: m.amount, p_utr: utr, p_shot: shot });
          delete drafts.topup;
        }
      } catch (e) { m.processing = false; renderModal(); throw e; }
      delete drafts.proof; ui.modal = null;
      if (m.kind === 'order') go('bookings');
    }, 'Payment proof sent. FIXORA will verify it.');
  },
  'approve': el => act(() => rpc('customer_decide', { p_booking: id(el), p_approve: true }), 'Approved. The technician can now start.').then(ok => { if (ok) delete drafts['fin:' + id(el)]; }),
  'decline-yes': el => { ui.confirm = null; return act(() => rpc('customer_decide', { p_booking: id(el), p_approve: false }), 'Declined'); },
  'toggle-avail': () => { const on = !(meTech().available && meTech().canWork); return act(() => rpc('set_available', { p_on: on }), on ? 'You are available for jobs' : 'You are offline'); },
  'accept': el => act(() => rpc('respond_job', { p_booking: id(el), p_accept: true }), 'Job accepted. Call the customer before you visit.'),
  'decline-job': el => act(() => rpc('respond_job', { p_booking: id(el), p_accept: false }), 'Job declined. FIXORA will reassign it.'),
  'start': el => act(() => rpc('start_repair', { p_booking: id(el) }), 'Repair started'),
  'cash-ask': el => { ui.confirm = 'cash:' + id(el); render(); },
  'cash-yes': el => { ui.confirm = null; return act(() => rpc('cash_received', { p_booking: id(el) }), 'Cash recorded'); },
  'verify': el => act(() => rpc('review_bill', { p_booking: id(el), p_ok: true, p_note: '' }), 'Verified and sent to the customer'),
  'pay-verify': el => act(() => rpc('admin_verify_payment', { p_id: id(el) }), 'Payment verified'),
  'release-ask': el => { ui.confirm = 'release:' + id(el); render(); },
  'release-yes': el => { ui.confirm = null; return act(() => rpc('admin_release_job', { p_booking: id(el) }), 'Job taken back. Assign another technician.'); },
  'tech-approve': el => act(() => rpc('admin_tech_decide', { p_tech: id(el), p_status: 'approved' }), 'Technician approved'),
  'tech-reject': el => act(() => rpc('admin_tech_decide', { p_tech: id(el), p_status: 'rejected' }), 'Technician not active'),
  'delivered': el => act(() => rpc('admin_mark_delivered', { p_order: id(el) }), 'Marked as delivered'),
  'seen': () => act(() => rpc('admin_mark_seen', {})),
  'retry': () => act(() => rpc('admin_retry_notifications', {}), 'Failed messages queued again'),
  'shot': el => { ui.modal = { type: 'shot', src: photoById.get(id(el)) }; renderModal(); }
});
['sample-customer', 'sample-tech', 'demo-go', 'reset-ask', 'reset-yes'].forEach(k => delete ACTIONS[k]);

/* ---------- forms ---------- */
const checkAccount = (form, d) => {
  if (!okEmail(d.email.trim())) { fail(form, 'Enter a valid email address.'); return false; }
  if ((d.password || '').length < 8) { fail(form, 'Use a password of at least 8 characters.'); return false; }
  return true;
};
const checkPerson = (form, d) => {
  if (d.name.trim().length < 2) { fail(form, 'Enter your full name.'); return false; }
  if (!okMobile(cleanMobile(d.mobile))) { fail(form, 'Enter a 10-digit mobile number.'); return false; }
  return true;
};
const login = (form, key, message) => {
  const d = drafts[key];
  if (!checkAccount(form, d)) return;
  return act(async () => { await signIn(d.email.trim(), d.password); delete drafts[key]; }, message, form);
};
Object.assign(FORMS, {
  register(form) {
    const d = drafts.reg;
    if (!checkPerson(form, d) || !checkAccount(form, d)) return;
    return act(async () => { await signUp(d.email.trim(), d.password); await rpc('register_customer', { p_name: d.name.trim(), p_mobile: cleanMobile(d.mobile) }); delete drafts.reg; }, 'Account created', form);
  },
  profile(form) {
    const d = drafts.profile;
    if (!checkPerson(form, d)) return;
    return act(async () => { await rpc('register_customer', { p_name: d.name.trim(), p_mobile: cleanMobile(d.mobile) }); delete drafts.profile; }, 'Saved', form);
  },
  signin: form => login(form, 'login', 'Signed in'),
  'tech-signin': form => login(form, 'tlogin', 'Signed in'),
  'staff-signin': form => login(form, 'staff', 'Signed in'),
  book(form) {
    const d = drafts.book;
    if (!d.device) return fail(form, 'Choose the device.');
    if (!d.brand.trim()) return fail(form, 'Enter the brand.');
    if (d.issue.trim().length < 5) return fail(form, 'Describe the problem in a few words.');
    if (d.address.trim().length < 8) return fail(form, 'Enter the full home address for the visit.');
    if (!d.date || d.date < today()) return fail(form, 'Choose today or a later date.');
    if (!d.slot) return fail(form, 'Choose a time slot.');
    if (!d.consent) return fail(form, 'Tick the box to accept the visit fee.');
    let ref;
    return act(async () => {
      const photos = await uploadAll(d.photos);
      ref = await rpc('create_booking', { p_device: d.device, p_brand: d.brand.trim(), p_model: d.model.trim(), p_issue: d.issue.trim(), p_address: d.address.trim(), p_date: d.date, p_slot: d.slot, p_photos: photos });
      delete drafts.book;
    }, '', form).then(ok => { if (ok) { go('bookings'); openPay('visit', ref, VISIT, 'Pay visit fee'); } });
  },
  feedback(form) {
    const ref = form.dataset.id, d = drafts['fb:' + ref];
    if (!d.rating) return fail(form, 'Choose a star rating.');
    return act(() => rpc('send_feedback', { p_booking: ref, p_rating: Number(d.rating), p_comment: d.comment.trim() }), 'Thank you for your feedback', form);
  },
  join(form) {
    const d = drafts.join, exp = Number(d.exp);
    if (!checkPerson(form, d)) return;
    if (d.exp === '' || !(exp >= 0 && exp <= 50)) return fail(form, 'Enter your years of experience, from 0 to 50.');
    if (!auth && !checkAccount(form, { email: d.email || '', password: d.password || '' })) return;
    if (!d.skills.length) return fail(form, 'Choose at least one repair skill.');
    if (!d.consent) return fail(form, 'Tick the box to accept the partner terms.');
    return act(async () => {
      if (!auth) await signUp(d.email.trim(), d.password);
      await rpc('apply_technician', { p_name: d.name.trim(), p_mobile: cleanMobile(d.mobile), p_skills: d.skills, p_exp: Math.round(exp) });
      delete drafts.join;
    }, '', form).then(ok => { if (ok) { go('technician'); toast('Application sent'); } });
  },
  topup(form) {
    const amount = round2(Number(drafts.topup.amount));
    if (!(amount >= 100 && amount <= 10000)) return fail(form, 'Top up between ₹100 and ₹10,000.');
    openPay('topup', meTech().id, amount, 'Add to balance');
  },
  estimate(form) {
    const ref = form.dataset.id, k = 'est:' + ref, bill = readBill(form, k);
    if (!bill) return;
    if (!bill.photos.length) return fail(form, 'Add a before repair photo of the device.');
    return act(async () => {
      await rpc('send_bill', { p_booking: ref, p_labour: bill.labour, p_parts: bill.parts, p_notes: bill.notes, p_photos: await uploadAll(bill.photos) });
      delete drafts[k];
    }, 'Bill sent to FIXORA', form);
  },
  final(form) {
    const b = booking(form.dataset.id), k = 'fin:' + b.id, bill = readBill(form, k);
    if (!bill) return;
    const over = billTotal(bill) > billTotal(b.approved);
    if (!over && !bill.photos.length) return fail(form, 'Add an after repair photo.');
    return act(async () => {
      const photos = await uploadAll(over ? b.approved.photos : bill.photos);
      await rpc(over ? 'send_bill' : 'send_final', { p_booking: b.id, p_labour: bill.labour, p_parts: bill.parts, p_notes: bill.notes, p_photos: photos });
      delete drafts[k];
    }, over ? 'Revised bill sent for approval' : 'Final bill sent to the customer', form);
  },
  offer(form) {
    return act(() => rpc('offer_job', { p_booking: form.dataset.id, p_tech: form.querySelector('select').value }), 'Job offered');
  },
  sendback(form) {
    const ref = form.dataset.id, note = drafts['back:' + ref].note.trim();
    if (!note) return fail(form, 'Write what needs to be corrected.');
    return act(async () => { await rpc('review_bill', { p_booking: ref, p_ok: false, p_note: note }); delete drafts['back:' + ref]; }, 'Bill sent back to the technician', form);
  },
  'reject-pay'(form) {
    const ref = form.dataset.id;
    return act(() => rpc('admin_reject_payment', { p_id: ref, p_reason: drafts['rej:' + ref].reason }), 'Payment rejected', form);
  },
  payout(form) {
    const ref = form.dataset.id, utr = drafts['po:' + ref].utr.trim();
    if (utr.length < 6) return fail(form, 'Enter the reference number of the payment you made.');
    return act(() => rpc('admin_mark_payout', { p_id: Number(ref), p_utr: utr }), 'Marked as paid', form);
  },
  wallet(form) {
    const d = drafts.wal, amount = Number(d.amount);
    if (!d.tech) return fail(form, 'Choose the technician.');
    if (!amount) return fail(form, 'Enter an amount.');
    return act(async () => { await rpc('admin_wallet_entry', { p_tech: d.tech, p_kind: d.type, p_amount: amount, p_utr: d.utr, p_note: d.note }); delete drafts.wal; }, 'Saved', form);
  }
});

/* ---------- keeping the screen current ---------- */
async function poll() {
  if (!auth || working || ui.modal || ui.confirm || document.visibilityState !== 'visible') return;
  const el = document.activeElement;
  if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
  try {
    const before = state, changed = await refresh();
    // do not redraw over something the person started while we were loading
    if (changed && state !== before && !ui.modal && !working) render();
  } catch (e) { if (!auth) { blank(); render(); } }
}
setInterval(poll, 20000);
document.addEventListener('visibilitychange', poll);
window.addEventListener('hashchange', poll);
window.addEventListener('storage', e => { if (e.key === SESSION_KEY) { auth = store.get(SESSION_KEY); blank(); render(); poll(); } });

window.FIXORA_LIVE = true;
blank(); render();
if (auth) refresh().then(() => render()).catch(e => { toast(e.message); render(); });
})();
