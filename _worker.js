// CrowdForge licensing backend (Cloudflare Pages advanced mode).
// Needs: KV namespace bound as LICENSES, plus the variables listed in README.md.
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const PLANS = {
  monthly:   { code: 'PLAN_MONTHLY',   days: 33 },    // 30 days + 3 grace
  quarterly: { code: 'PLAN_QUARTERLY', days: 93 },
  annual:    { code: 'PLAN_ANNUAL',    days: 368 },
  lifetime:  { code: null,             days: null },  // never expires
};
const EPOCH = Date.UTC(2024, 0, 1);
const todayStr = () => new Date().toISOString().slice(0, 10);
const norm = e => String(e || '').trim().toLowerCase();
const validEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

async function paystack(env, path, opts = {}) {
  const r = await fetch('https://api.paystack.co' + path, { ...opts, headers: { authorization: 'Bearer ' + env.PAYSTACK_SECRET_KEY, 'content-type': 'application/json' } });
  return r.json();
}
function planFromTx(env, tx) {
  const m = tx.metadata && tx.metadata.plan;
  if (m && PLANS[m]) return m;
  const code = tx.plan && (tx.plan.plan_code || tx.plan);
  if (code && code === env.PLAN_ANNUAL) return 'annual';
  if (code && code === env.PLAN_MONTHLY) return 'monthly';
  if (code && code === env.PLAN_QUARTERLY) return 'quarterly';
  return null;
}

// ---- licence keys: same format as the add-on (COH-<base32(payload + Ed25519 signature)>) ----
async function makeKey(env, email, expiresMs) {
  const name = new TextEncoder().encode(norm(email));
  const days = expiresMs == null ? 0 : Math.floor((expiresMs - EPOCH) / 864e5);
  if (name.length > 120 || days < 0 || days > 65535) throw new Error('bad expiry or email');
  const payload = new Uint8Array(4 + name.length);
  payload.set([1, days >> 8, days & 255, name.length]); payload.set(name, 4);
  const seed = Uint8Array.from(env.LICENSE_SECRET_HEX.match(/../g).map(h => parseInt(h, 16)));
  const pkcs8 = new Uint8Array([0x30,0x2e,0x02,0x01,0x00,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x04,0x22,0x04,0x20, ...seed]);
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', key, payload));
  const raw = new Uint8Array(payload.length + 64); raw.set(payload); raw.set(sig, payload.length);
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, v = 0, s = '';
  for (const b of raw) { v = (v << 8) | b; bits += 8; while (bits >= 5) { s += A[(v >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits) s += A[(v << (5 - bits)) & 31];
  return 'COH-' + s.match(/.{1,6}/g).join('-');
}
function parseKey(key) {   // -> {email, days} or null (signature is checked by regenerating the key)
  try {
    let k = String(key).toUpperCase().replace(/[^A-Z0-9]/g, ''); if (k.startsWith('COH')) k = k.slice(3);
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, v = 0; const out = [];
    for (const ch of k) { const i = A.indexOf(ch); if (i < 0) return null; v = (v << 5) | i; bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
    if (out.length < 68 || out[0] !== 1) return null;
    const payload = out.slice(0, out.length - 64);
    if (payload.length !== 4 + payload[3]) return null;
    return { email: new TextDecoder().decode(new Uint8Array(payload.slice(4))), days: (payload[1] << 8) | payload[2] };
  } catch (e) { return null; }
}
const canonKey = k => String(k).toUpperCase().replace(/[^A-Z0-9]/g, '');
const daysToDate = d => (d === 0 ? null : new Date(EPOCH + d * 864e5).toISOString().slice(0, 10));
async function keyIsGenuine(env, email, key) {
  const p = parseKey(key); if (!p || p.email !== norm(email)) return null;
  const again = await makeKey(env, p.email, p.days === 0 ? null : EPOCH + p.days * 864e5);
  return canonKey(again) === canonKey(key) ? { expires: daysToDate(p.days) } : null;
}
function laterExpiry(a, b) {   // null = lifetime = latest
  if (a === null || b === null) return null;
  return a >= b ? a : b;
}

async function licenceFromTx(env, tx) {
  const plan = planFromTx(env, tx);
  if (!plan) throw new Error('Unknown plan');
  if (tx.currency !== (env.CURRENCY || 'NGN') || tx.amount < Number(env['AMOUNT_' + plan.toUpperCase()])) throw new Error('Amount mismatch');
  const paid = Date.parse(tx.paid_at || tx.paidAt || tx.created_at || new Date().toISOString());
  const d = PLANS[plan].days, expMs = d == null ? null : paid + d * 864e5;
  const email = norm(tx.customer.email);
  return { email, plan, expires: expMs == null ? null : new Date(expMs).toISOString().slice(0, 10), key: await makeKey(env, email, expMs),
           ref: tx.reference, amount: tx.amount, currency: tx.currency, paidAt: new Date(paid).toISOString() };
}

// ---- storage (one JSON document in KV: every customer, payment and key) ----
const hasDb = env => !!env.LICENSES;
async function loadDb(env) { return JSON.parse((await env.LICENSES.get('db')) || '{"customers":{}}'); }
const saveDb = (env, d) => env.LICENSES.put('db', JSON.stringify(d));
async function saveLicence(env, lic, extra = {}) {
  if (!hasDb(env)) return { saved: false, customer: null, fresh: true };
  const d = await loadDb(env); let c = d.customers[lic.email];
  if (c && c.payments.some(p => p.ref === lic.ref)) return { saved: true, customer: c, fresh: false };
  if (!c) c = d.customers[lic.email] = { email: lic.email, status: 'active', created: new Date().toISOString(), payments: [] };
  c.payments.push({ ref: lic.ref, plan: lic.plan, amount: lic.amount, currency: lic.currency, paidAt: lic.paidAt, expires: lic.expires, key: lic.key, ...extra });
  const best = c.payments.reduce((a, b) => (laterExpiry(a.expires, b.expires) === a.expires ? a : b));
  c.plan = best.plan; c.expires = best.expires; c.key = best.key; c.lastPaid = lic.paidAt;
  await saveDb(env, d);
  return { saved: true, customer: c, fresh: true };
}
function customerView(c) {
  const t = todayStr();
  const status = c.status === 'revoked' ? 'Revoked' : (c.expires === null ? 'Lifetime' : (c.expires >= t ? 'Active' : 'Expired'));
  return { email: c.email, plan: c.plan, expires: c.expires, key: c.key, status, lastPaid: c.lastPaid, created: c.created, note: c.note || '',
           cancelled: !!c.cancelled, payments: c.payments.map(p => ({ ref: p.ref, plan: p.plan, amount: p.amount, currency: p.currency, paidAt: p.paidAt, expires: p.expires, manual: !!p.manual, emailed: !!p.emailed, emailError: p.emailError || '' })) };
}

// ---- email ----
async function sendEmail(env, to, subject, text, html) {
  if (env.GMAIL_SCRIPT_URL && env.GMAIL_SCRIPT_TOKEN) {   // sends from your own Gmail through a small Google Apps Script (no domain needed)
    try {
      const r = await fetch(env.GMAIL_SCRIPT_URL, { method: 'POST', redirect: 'follow', signal: AbortSignal.timeout(25000), headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ token: env.GMAIL_SCRIPT_TOKEN, to, subject, text, html, replyTo: env.SUPPORT_EMAIL || '' }) });
      const j = await r.json().catch(() => null);
      return j && j.ok ? { ok: true } : { ok: false, error: ('Gmail script: ' + ((j && j.error) || 'HTTP ' + r.status)).slice(0, 200) };
    } catch (e) { return { ok: false, error: ('Gmail script: ' + (e.message || e)).slice(0, 200) }; }
  }
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return { ok: false, error: 'Email is not configured (set GMAIL_SCRIPT_URL + GMAIL_SCRIPT_TOKEN, or RESEND_API_KEY + EMAIL_FROM)' };
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { authorization: 'Bearer ' + env.RESEND_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ from: env.EMAIL_FROM, to, subject, text, html, ...(env.SUPPORT_EMAIL ? { reply_to: env.SUPPORT_EMAIL } : {}) }) });
    if (r.ok) return { ok: true };
    return { ok: false, error: ('Resend: ' + (await r.text())).slice(0, 200) };
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
}
function keyEmail(env, lic) {
  const until = lic.expires ? `Valid until: ${lic.expires}` : 'Lifetime licence: this key never expires';
  const text = `Hello,

Thank you for choosing CrowdForge Pro. Your licence is ready.

Licence email: ${lic.email}
Licence key: ${lic.key}
${until}

To activate: in Blender press N, open the CrowdForge tab, open the Licence panel, enter this email and key, and click Activate Licence.${lic.expires ? '\nWhen your subscription renews we send a fresh key to this address.' : ''}

Need help? Reply to this email${env.SUPPORT_EMAIL ? ' or write to ' + env.SUPPORT_EMAIL : ''}.

Warm regards,
Cohlans Creative Studios`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#1b1535;line-height:1.55">
<p>Hello,</p><p>Thank you for choosing <b>CrowdForge Pro</b>. Your licence is ready.</p>
<table style="border-collapse:collapse;width:100%;margin:14px 0"><tr><td style="padding:6px 0;color:#6b6590">Licence email</td><td><b>${lic.email}</b></td></tr>
<tr><td style="padding:6px 0;color:#6b6590">${lic.expires ? 'Valid until' : 'Licence'}</td><td><b>${lic.expires || 'Lifetime, never expires'}</b></td></tr></table>
<p style="margin:0 0 6px;color:#6b6590">Licence key</p>
<p style="background:#f3efff;border:1px solid #d9d2f3;border-radius:8px;padding:14px;font-family:monospace;font-size:14px;word-break:break-all;margin:0 0 16px">${lic.key}</p>
<p><b>To activate:</b> in Blender press N, open the CrowdForge tab, open the Licence panel, enter this email and key, and click <b>Activate Licence</b>.${lic.expires ? '<br>When your subscription renews we send a fresh key to this address.' : ''}</p>
<p>Need help? Reply to this email${env.SUPPORT_EMAIL ? ' or write to ' + env.SUPPORT_EMAIL : ''}.</p>
<p>Warm regards,<br><b>Cohlans Creative Studios</b></p></div>`;
  return { subject: 'Your CrowdForge Pro licence key | Cohlans Creative Studios', text, html };
}
async function emailLicence(env, lic, ref) {   // sends once per payment (when the database is on) and records the result
  const m = keyEmail(env, lic);
  if (!hasDb(env)) return (await sendEmail(env, lic.email, m.subject, m.text, m.html)).ok;
  const d = await loadDb(env); const c = d.customers[lic.email]; const p = c && c.payments.find(x => x.ref === ref);
  if (p && p.emailed) return true;
  const r = await sendEmail(env, lic.email, m.subject, m.text, m.html);
  if (p) { p.emailed = r.ok ? new Date().toISOString() : ''; p.emailError = r.ok ? '' : r.error; await saveDb(env, d); }
  return r.ok;
}
const licOf = (c, p) => ({ email: c.email, plan: p.plan, expires: p.expires, key: p.key });

// ---- helpers: rate limit + admin auth ----
async function limited(env, name, ip, max, ttl) {
  if (!hasDb(env)) return false;
  const k = `rl:${name}:${ip}`; const n = Number(await env.LICENSES.get(k)) || 0;
  if (n >= max) return true;
  await env.LICENSES.put(k, String(n + 1), { expirationTtl: ttl }); return false;
}
async function safeEqual(a, b) {
  const e = new TextEncoder(); const [x, y] = (await Promise.all([crypto.subtle.digest('SHA-256', e.encode(a)), crypto.subtle.digest('SHA-256', e.encode(b))])).map(r => new Uint8Array(r));
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0;
}

// ---- API handlers ----
async function checkout({ request, env }) {
  const { email, plan } = await request.json().catch(() => ({}));
  if (!PLANS[plan] || !validEmail(norm(email))) return json({ error: 'Enter a valid email and choose a plan.' }, 400);
  const p = PLANS[plan];
  const res = await paystack(env, '/transaction/initialize', { method: 'POST', body: JSON.stringify({
    email: norm(email), amount: Number(env['AMOUNT_' + plan.toUpperCase()]), currency: env.CURRENCY || 'NGN',
    ...(p.code ? { plan: env[p.code] } : {}), callback_url: new URL('/success.html', request.url).href, metadata: { plan } }) });
  if (!res.status) return json({ error: res.message || 'Paystack could not start the payment.' }, 502);
  return json({ url: res.data.authorization_url });
}
async function verify({ request, env, ctx }) {
  const ref = new URL(request.url).searchParams.get('reference');
  if (!ref) return json({ error: 'Missing payment reference.' }, 400);
  const res = await paystack(env, '/transaction/verify/' + encodeURIComponent(ref));
  if (!res.status || res.data.status !== 'success') return json({ error: 'Payment not confirmed yet.' }, 402);
  try {
    const lic = await licenceFromTx(env, res.data);
    await saveLicence(env, lic);
    // Do not make the customer wait for Gmail: wait up to 6 seconds, then let the email finish in the background.
    const sending = emailLicence(env, lic, lic.ref).catch(() => false);
    if (ctx && ctx.waitUntil) ctx.waitUntil(sending);
    const emailed = await Promise.race([sending, new Promise(res => setTimeout(() => res('pending'), 6000))]);
    return json({ email: lic.email, plan: lic.plan, expires: lic.expires, key: lic.key, emailed });
  } catch (e) { return json({ error: 'Could not issue licence: ' + e.message }, 500); }
}
async function webhook({ request, env, ctx }) {
  const body = await request.text();
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.PAYSTACK_SECRET_KEY), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const mac = [...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(body)))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (mac !== request.headers.get('x-paystack-signature')) return json({ error: 'bad signature' }, 401);
  const ev = JSON.parse(body);
  try {
    if (ev.event === 'charge.success') {
      const v = await paystack(env, '/transaction/verify/' + encodeURIComponent(ev.data.reference));   // never trust the payload alone
      if (v.status && v.data.status === 'success') {
        const lic = await licenceFromTx(env, v.data);
        await saveLicence(env, lic);
        const sending = emailLicence(env, lic, lic.ref).catch(() => false);
        if (ctx && ctx.waitUntil) ctx.waitUntil(sending); else await sending;
      }
    } else if (hasDb(env) && (ev.event === 'subscription.disable' || ev.event === 'subscription.not_renew')) {
      const e = norm(ev.data && ev.data.customer && ev.data.customer.email), d = await loadDb(env);
      if (d.customers[e]) { d.customers[e].cancelled = true; await saveDb(env, d); }   // keeps working until the end date
    } else if (hasDb(env) && ev.event === 'refund.processed') {
      const ref = (ev.data && (ev.data.transaction_reference || (ev.data.transaction && ev.data.transaction.reference))) || '';
      const d = await loadDb(env);
      for (const c of Object.values(d.customers)) if (c.payments.some(p => p.ref === ref)) c.status = 'revoked';
      await saveDb(env, d);
    }
  } catch (e) { return json({ error: e.message }, 500); }
  return json({ ok: true });
}
// The add-on calls this when it is online. Only an explicit "revoked" switches Pro off; a newer key (after a renewal) is handed back.
async function activate({ request, env }) {
  const { email, key } = await request.json().catch(() => ({}));
  const e = norm(email), g = await keyIsGenuine(env, e, key || '');
  if (!g) return json({ valid: false, reason: 'invalid', today: todayStr() });
  let c = null; if (hasDb(env)) c = (await loadDb(env)).customers[e];
  if (c && c.status === 'revoked') return json({ valid: false, reason: 'revoked', today: todayStr() });
  const out = { valid: g.expires === null || g.expires >= todayStr(), expires: g.expires, today: todayStr() };
  if (c && c.key && canonKey(c.key) !== canonKey(key) && (c.expires === null || (g.expires !== null && c.expires > g.expires))) {
    out.key = c.key; out.expires = c.expires; out.valid = c.expires === null || c.expires >= todayStr();
  }
  if (!out.valid) out.reason = 'expired';
  return json(out);
}
async function recover({ request, env }) {
  const ip = request.headers.get('cf-connecting-ip') || 'x';
  if (await limited(env, 'recover', ip, 8, 3600)) return json({ error: 'Too many attempts. Try again in an hour.' }, 429);
  const { email, reference } = await request.json().catch(() => ({}));
  const e = norm(email); if (!validEmail(e)) return json({ error: 'Enter your email.' }, 400);
  if (!hasDb(env)) return json({ error: 'Key recovery is not switched on yet. Please contact support.' }, 503);
  const c = (await loadDb(env)).customers[e];
  if (reference) {   // proof of purchase: the Paystack reference on the receipt
    const p = c && c.payments.find(x => x.ref === String(reference).trim());
    if (!p) return json({ error: 'We could not match that email and reference.' }, 404);
    return json({ email: c.email, plan: c.plan, expires: c.expires, key: c.key });
  }
  if (c && c.status !== 'revoked') {   // never show the key here: it is only emailed to the address that paid
    const p = c.payments.find(x => x.key === c.key) || c.payments[c.payments.length - 1];
    await sendEmail(env, c.email, keyEmail(env, licOf(c, p)).subject, keyEmail(env, licOf(c, p)).text, keyEmail(env, licOf(c, p)).html);
  }
  return json({ ok: true });
}
async function admin({ request, env }) {
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 10) return json({ error: 'Set ADMIN_PASSWORD (at least 10 characters) in Cloudflare.' }, 503);
  if (!hasDb(env)) return json({ error: 'Bind the KV namespace as LICENSES in Cloudflare (see README).' }, 503);
  const ip = request.headers.get('cf-connecting-ip') || 'x';
  const b = await request.json().catch(() => ({}));
  const failKey = `rl:adminfail:${ip}`;
  if ((Number(await env.LICENSES.get(failKey)) || 0) >= 8) return json({ error: 'Too many wrong passwords. Wait 15 minutes.' }, 429);
  if (!(await safeEqual(String(b.password || ''), env.ADMIN_PASSWORD))) {
    await env.LICENSES.put(failKey, String((Number(await env.LICENSES.get(failKey)) || 0) + 1), { expirationTtl: 900 });
    return json({ error: 'Wrong password.' }, 401);
  }
  const d = await loadDb(env), act = b.action || 'list', email = norm(b.email);
  if (act === 'revoke' || act === 'restore') {
    if (!d.customers[email]) return json({ error: 'Customer not found.' }, 404);
    d.customers[email].status = act === 'revoke' ? 'revoked' : 'active'; await saveDb(env, d);
  } else if (act === 'note') {
    if (!d.customers[email]) return json({ error: 'Customer not found.' }, 404);
    d.customers[email].note = String(b.note || '').slice(0, 300); await saveDb(env, d);
  } else if (act === 'resend') {
    const c = d.customers[email]; if (!c) return json({ error: 'Customer not found.' }, 404);
    const p = c.payments.find(x => x.key === c.key) || c.payments[c.payments.length - 1], m = keyEmail(env, licOf(c, p));
    const r = await sendEmail(env, c.email, m.subject, m.text, m.html);
    p.emailed = r.ok ? new Date().toISOString() : p.emailed; p.emailError = r.ok ? '' : r.error; await saveDb(env, d);
    if (!r.ok) return json({ error: r.error }, 502);
  } else if (act === 'issue') {   // free / complimentary licence (reviewers, gifts, support fixes)
    if (!validEmail(email)) return json({ error: 'Enter a valid email.' }, 400);
    const days = b.plan === 'lifetime' ? null : (b.plan === 'custom' ? Math.max(1, Math.min(400, parseInt(b.days) || 30)) : (PLANS[b.plan] || {}).days);
    if (days === undefined) return json({ error: 'Choose a plan.' }, 400);
    const expMs = days == null ? null : Date.now() + days * 864e5;
    const lic = { email, plan: b.plan === 'custom' ? 'gift' : b.plan, expires: expMs == null ? null : new Date(expMs).toISOString().slice(0, 10), key: await makeKey(env, email, expMs),
                  ref: 'manual-' + Date.now(), amount: 0, currency: env.CURRENCY || 'NGN', paidAt: new Date().toISOString() };
    await saveLicence(env, lic, { manual: true });
    if (b.send) await emailLicence(env, lic, lic.ref);
  } else if (act !== 'list') return json({ error: 'Unknown action.' }, 400);
  const d2 = act === 'list' ? d : await loadDb(env);
  const customers = Object.values(d2.customers).map(customerView).sort((a, c) => String(c.lastPaid).localeCompare(String(a.lastPaid)));
  const revenue = {}; let count = 0;
  for (const c of customers) for (const p of c.payments) if (!p.manual) { revenue[p.currency] = (revenue[p.currency] || 0) + p.amount / 100; count++; }
  const stats = { customers: customers.length, active: customers.filter(c => c.status === 'Active' || c.status === 'Lifetime').length,
                  expired: customers.filter(c => c.status === 'Expired').length, revoked: customers.filter(c => c.status === 'Revoked').length, payments: count, revenue, today: todayStr() };
  return json({ customers, stats });
}

export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url), m = request.method;
    const routes = { 'POST /api/checkout': checkout, 'GET /api/verify': verify, 'POST /api/webhook': webhook, 'POST /api/activate': activate, 'POST /api/recover': recover, 'POST /api/admin': admin };
    const h = routes[m + ' ' + u.pathname];
    try { if (h) return await h({ request, env, ctx }); } catch (e) { return json({ error: 'Server error: ' + e.message }, 500); }
    if (u.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
    return env.ASSETS.fetch(request);
  }
};
