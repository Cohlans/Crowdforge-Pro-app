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
           ref: tx.reference, amount: tx.amount, currency: tx.currency, paidAt: new Date(paid).toISOString(),
           firstName: (tx.metadata && tx.metadata.first_name) || '', lastName: (tx.metadata && tx.metadata.last_name) || '', phone: (tx.metadata && tx.metadata.phone) || '' };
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
  if (c.status === 'pending') c.status = 'active';
  if (lic.firstName && !(c.profile && c.profile.firstName)) c.profile = { ...(c.profile || {}), firstName: lic.firstName, lastName: lic.lastName || '', phone: (c.profile && c.profile.phone) || lic.phone || '' };
  c.payments.push({ ref: lic.ref, plan: lic.plan, amount: lic.amount, currency: lic.currency, paidAt: lic.paidAt, expires: lic.expires, key: lic.key, ...extra });
  const best = c.payments.reduce((a, b) => (laterExpiry(a.expires, b.expires) === a.expires ? a : b));
  c.plan = best.plan; c.expires = best.expires; c.key = best.key; c.lastPaid = lic.paidAt;
  await saveDb(env, d);
  return { saved: true, customer: c, fresh: true };
}
function customerView(c) {
  const t = todayStr(), paid = c.payments.length > 0;
  const status = c.status === 'revoked' ? 'Revoked' : (!paid ? 'Pending' : (c.expires === null ? 'Lifetime' : (c.expires >= t ? 'Active' : 'Expired')));
  return { email: c.email, plan: c.plan || '', expires: paid ? c.expires : undefined, key: c.key || '', status, lastPaid: c.lastPaid || '', created: c.created, note: c.note || '',
           cancelled: !!c.cancelled, profile: c.profile || {}, payments: c.payments.map(p => ({ ref: p.ref, plan: p.plan, amount: p.amount, currency: p.currency, paidAt: p.paidAt, expires: p.expires, manual: !!p.manual, emailed: !!p.emailed, emailError: p.emailError || '' })) };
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
  const dear = lic.firstName ? `Dear ${lic.firstName},` : 'Hello,';
  const text = `${dear}

Thank you for choosing CrowdForge Pro. Your licence is ready.

Licence email: ${lic.email}
Licence key: ${lic.key}
${until}

To activate: in Blender press N, open the CrowdForge tab, open the Licence panel, enter this email and key, and click Activate Licence.${lic.expires ? '\nWhen your subscription renews we send a fresh key to this address.' : ''}

Need help? Reply to this email${env.SUPPORT_EMAIL ? ' or write to ' + env.SUPPORT_EMAIL : ''}.

Warm regards,
Cohlans Creative Studios`;
  const header = siteUrl(env) + '/email-header.png';
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f1eefb">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1eefb"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#1b1535;line-height:1.55">
<tr><td style="padding:0;line-height:0"><img src="${esc(header)}" width="600" alt="CrowdForge Pro" style="display:block;width:100%;height:auto;border:0"></td></tr>
<tr><td style="padding:30px 36px 28px">
<p style="margin:0 0 12px;font-size:16px">${esc(dear)}</p><p style="margin:0 0 14px;font-size:16px">Thank you for choosing <b>CrowdForge Pro</b>. Your licence is ready.</p>
<table style="border-collapse:collapse;width:100%;margin:10px 0"><tr><td style="padding:6px 0;color:#6b6590">Licence email</td><td><b>${esc(lic.email)}</b></td></tr>
<tr><td style="padding:6px 0;color:#6b6590">${lic.expires ? 'Valid until' : 'Licence'}</td><td><b>${lic.expires || 'Lifetime, never expires'}</b></td></tr></table>
<p style="margin:0 0 6px;color:#6b6590;font-size:14px">Licence key</p>
<p style="background:#f3efff;border:1px solid #d9d2f3;border-radius:8px;padding:14px;font-family:monospace;font-size:14px;word-break:break-all;margin:0 0 16px">${esc(lic.key)}</p>
<p style="margin:0 0 12px;font-size:15px"><b>To activate:</b> in Blender press N, open the CrowdForge tab, open the Licence panel, enter this email and key, and click <b>Activate Licence</b>.${lic.expires ? '<br>When your subscription renews we send a fresh key to this address.' : ''}</p>
<p style="margin:0 0 14px;font-size:15px">Need help? Reply to this email${env.SUPPORT_EMAIL ? ' or write to ' + esc(env.SUPPORT_EMAIL) : ''}.</p>
<p style="margin:0;font-size:15px">Warm regards,<br><b>Cohlans Creative Studios</b></p></td></tr>
</table></td></tr></table></body></html>`;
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
const licOf = (c, p) => ({ email: c.email, plan: p.plan, expires: p.expires, key: p.key, firstName: (c.profile || {}).firstName || '' });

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
function cleanProfile(b) {
  const t = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const p = { firstName: t(b.firstName, 60), lastName: t(b.lastName, 60), phone: t(b.phone, 25), country: t(b.country, 60), state: t(b.state, 60),
              city: t(b.city, 60), address: t(b.address, 200), zip: t(b.zip, 20), marketing: b.marketing === true || b.marketing === 'true' };
  if (!p.firstName || !p.lastName) return { error: 'Please enter the first name and last name.' };
  if (p.phone && (!/^[0-9+()\-.\s]+$/.test(p.phone) || p.phone.replace(/\D/g, '').length < 7)) return { error: 'Enter a valid phone number, or leave it empty.' };
  return { profile: p };
}
async function saveProfile(env, email, profile, mode) {   // mode 'pending' (from checkout: fill in, never erase) or 'admin' (overwrite)
  const d = await loadDb(env); let c = d.customers[email];
  if (!c) c = d.customers[email] = { email, status: 'pending', created: new Date().toISOString(), payments: [] };
  const old = c.profile || {}, merged = { ...old };
  for (const k of Object.keys(profile)) {
    if (mode === 'admin') merged[k] = profile[k];
    else if (k === 'marketing') merged[k] = !!profile[k] || !!old[k];
    else if (profile[k]) merged[k] = profile[k];
  }
  c.profile = merged; await saveDb(env, d); return c;
}
async function checkout({ request, env }) {
  const b = await request.json().catch(() => ({}));
  const email = norm(b.email), plan = b.plan;
  if (!PLANS[plan] || !validEmail(email)) return json({ error: 'Enter a valid email and choose a plan.' }, 400);
  if (!b.firstName) return json({ url: '/checkout.html?plan=' + encodeURIComponent(plan) + '&email=' + encodeURIComponent(email) });   // step 1: details page comes first
  if (await limited(env, 'checkout', request.headers.get('cf-connecting-ip') || 'x', 30, 3600)) return json({ error: 'Too many attempts. Try again in an hour.' }, 429);
  const c = cleanProfile(b); if (c.error) return json({ error: c.error }, 400);
  const pr = c.profile, p = PLANS[plan];
  if (!pr.country) return json({ error: 'Please choose your country.' }, 400);
  if (hasDb(env)) {
    await saveProfile(env, email, pr, 'pending');   // we know the customer before they pay
    try { const ld = await loadLeads(env); applyLead(ld, email, pr, 'Checkout', false); await saveLeads(env, ld); } catch (e) {}   // and they become a contact for invites and newsletters
  }
  const res = await paystack(env, '/transaction/initialize', { method: 'POST', body: JSON.stringify({
    email, amount: Number(env['AMOUNT_' + plan.toUpperCase()]), currency: env.CURRENCY || 'NGN',
    ...(p.code && b.renew !== false ? { plan: env[p.code] } : {}), callback_url   // plan code = card-only auto-renewal; without it Paystack shows every payment method
   : new URL('/success.html', request.url).href,
    metadata: { plan, renew: !!(p.code && b.renew !== false), first_name: pr.firstName, last_name: pr.lastName, phone: pr.phone,
                custom_fields: [{ display_name: 'Name', variable_name: 'name', value: pr.firstName + ' ' + pr.lastName }, { display_name: 'Phone', variable_name: 'phone', value: pr.phone || '-' }, { display_name: 'Location', variable_name: 'location', value: [pr.city, pr.state, pr.country].filter(Boolean).join(', ') || '-' }] } }) });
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
  let c = null, tr = null; if (hasDb(env)) { const dbx = await loadDb(env); c = dbx.customers[e]; tr = (dbx.trash || {})[e]; }
  if ((c && c.status === 'revoked') || (!c && tr && tr.revokedOnDelete)) return json({ valid: false, reason: 'revoked', today: todayStr() });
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
  if (c && c.status !== 'revoked' && c.payments.length) {   // never show the key here: it is only emailed to the address that paid
    const p = c.payments.find(x => x.key === c.key) || c.payments[c.payments.length - 1];
    await sendEmail(env, c.email, keyEmail(env, licOf(c, p)).subject, keyEmail(env, licOf(c, p)).text, keyEmail(env, licOf(c, p)).html);
  }
  return json({ ok: true });
}
async function backupDb(env, d, note, withLeads) {   // a safety copy before anything destructive; the 10 newest are kept
  const at = new Date().toISOString(), rec = { at, note, db: { customers: d.customers, trash: d.trash || {} } };
  if (withLeads) rec.leads = await loadLeads(env);
  await env.LICENSES.put('backup:' + at, JSON.stringify(rec));
  try { const keys = (await env.LICENSES.list({ prefix: 'backup:' })).keys.map(k => k.name).sort(); for (const k of keys.slice(0, Math.max(0, keys.length - 10))) await env.LICENSES.delete(k); } catch (e) {}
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
    if (!c.payments.length) return json({ error: 'This contact has not paid and has no licence yet.' }, 400);
    const p = c.payments.find(x => x.key === c.key) || c.payments[c.payments.length - 1], m = keyEmail(env, licOf(c, p));
    const r = await sendEmail(env, c.email, m.subject, m.text, m.html);
    p.emailed = r.ok ? new Date().toISOString() : p.emailed; p.emailError = r.ok ? '' : r.error; await saveDb(env, d);
    if (!r.ok) return json({ error: r.error }, 502);
  } else if (act === 'issue') {   // free / complimentary licence (reviewers, gifts, support fixes)
    if (!validEmail(email)) return json({ error: 'Enter a valid email.' }, 400);
    const days = b.plan === 'lifetime' ? null : (b.plan === 'custom' ? Math.max(1, Math.min(400, parseInt(b.days) || 30)) : (PLANS[b.plan] || {}).days);
    if (days === undefined) return json({ error: 'Choose a plan.' }, 400);
    if (b.firstName || b.lastName) { const pc = cleanProfile({ ...b, firstName: b.firstName || '-', lastName: b.lastName || '-' }); if (pc.error) return json({ error: pc.error }, 400); await saveProfile(env, email, pc.profile, 'admin'); }
    const expMs = days == null ? null : Date.now() + days * 864e5;
    const lic = { email, plan: b.plan === 'custom' ? 'gift' : b.plan, expires: expMs == null ? null : new Date(expMs).toISOString().slice(0, 10), key: await makeKey(env, email, expMs),
                  ref: 'manual-' + Date.now(), amount: 0, currency: env.CURRENCY || 'NGN', paidAt: new Date().toISOString(),
                  firstName: String(b.firstName || '').replace(/[<>]/g, '').trim().slice(0, 60) };
    await saveLicence(env, lic, { manual: true });
    if (b.send) await emailLicence(env, lic, lic.ref);
  } else if (act === 'contact') {   // add or update a person (first name, last name and email are required)
    if (!validEmail(email)) return json({ error: 'Enter a valid email.' }, 400);
    const pc = cleanProfile(b); if (pc.error) return json({ error: pc.error }, 400);
    await saveProfile(env, email, pc.profile, 'admin');
  } else if (act === 'delete') {   // unpaid people go straight away; paying customers go to the Trash, where they can be restored
    const c = d.customers[email]; if (!c) return json({ error: 'Customer not found.' }, 404);
    const real = c.payments.some(p => !p.manual);
    if (real && b.confirm !== 'DELETE') return json({ error: 'Type DELETE to confirm.' }, 400);
    if (c.payments.length) { d.trash = d.trash || {}; d.trash[email] = { ...c, deletedAt: new Date().toISOString(), revokedOnDelete: !!b.revoke }; }
    delete d.customers[email]; await saveDb(env, d);
  } else if (act === 'untrash') {
    const t = (d.trash || {})[email]; if (!t) return json({ error: 'Not in the Trash.' }, 404);
    if (d.customers[email]) return json({ error: 'This email already exists again as a customer.' }, 409);
    const { deletedAt, revokedOnDelete, ...c } = t; d.customers[email] = c; delete d.trash[email]; await saveDb(env, d);
  } else if (act === 'purge') {   // delete forever from the Trash
    if (!(d.trash || {})[email]) return json({ error: 'Not in the Trash.' }, 404);
    if (b.confirm !== 'DELETE') return json({ error: 'Type DELETE to confirm.' }, 400);
    delete d.trash[email]; await saveDb(env, d);
  } else if (act === 'reset') {   // start afresh: everything is backed up first, so it can be undone
    if (b.confirm !== 'START AFRESH') return json({ error: 'Type START AFRESH to confirm.' }, 400);
    await backupDb(env, d, 'before start afresh', !!b.clearContacts);
    d.customers = {}; d.trash = {}; await saveDb(env, d);
    if (b.clearContacts) { const ld = await loadLeads(env); ld.leads = {}; await saveLeads(env, ld); }
  } else if (act === 'restoreBackup') {
    const key = String(b.key || ''); const raw = key.startsWith('backup:') ? await env.LICENSES.get(key) : null;
    if (!raw) return json({ error: 'Backup not found.' }, 404);
    if (b.confirm !== 'RESTORE') return json({ error: 'Type RESTORE to confirm.' }, 400);
    await backupDb(env, d, 'before restore', true);
    const bk = JSON.parse(raw); d.customers = bk.db.customers || {}; d.trash = bk.db.trash || {}; await saveDb(env, d);
    if (bk.leads) await saveLeads(env, bk.leads);
  } else if (act === 'transactions') {
    const rows = [];
    const add = (c, deleted) => c.payments.forEach(p => rows.push({ ref: p.ref, email: c.email, name: [(c.profile || {}).firstName, (c.profile || {}).lastName].filter(Boolean).join(' '), plan: p.plan, amount: p.amount,
      currency: p.currency, paidAt: p.paidAt, expires: p.expires, manual: !!p.manual, emailed: !!p.emailed, status: deleted ? 'Deleted customer' : (c.status === 'revoked' ? 'Revoked' : 'Paid') }));
    Object.values(d.customers).forEach(c => add(c, false)); Object.values(d.trash || {}).forEach(c => add(c, true));
    rows.sort((x, y) => String(y.paidAt).localeCompare(String(x.paidAt)));
    const revenue = {}; let paid = 0, gifts = 0;
    for (const r of rows) { if (r.manual) gifts++; else if (r.status !== 'Deleted customer') { revenue[r.currency] = (revenue[r.currency] || 0) + r.amount / 100; paid++; } }
    return json({ transactions: rows, totals: { paid, gifts, revenue } });
  } else if (act === 'trash') {
    return json({ trash: Object.values(d.trash || {}).map(t => ({ ...customerView(t), deletedAt: t.deletedAt, revokedOnDelete: !!t.revokedOnDelete })).sort((x, y) => String(y.deletedAt).localeCompare(String(x.deletedAt))) });
  } else if (act === 'backups') {
    const keys = (await env.LICENSES.list({ prefix: 'backup:' })).keys.map(k => k.name).sort().reverse(), out = [];
    for (const k of keys.slice(0, 10)) { try { const r = JSON.parse(await env.LICENSES.get(k)); out.push({ key: k, at: r.at, note: r.note, customers: Object.keys(r.db.customers).length, payments: Object.values(r.db.customers).reduce((s, c) => s + c.payments.length, 0), contacts: r.leads ? Object.keys(r.leads.leads).length : null }); } catch (e) {} }
    return json({ backups: out });
  } else if (act !== 'list') return json({ error: 'Unknown action.' }, 400);
  const d2 = act === 'list' ? d : await loadDb(env);
  const customers = Object.values(d2.customers).map(customerView).sort((a, c) => String(c.lastPaid).localeCompare(String(a.lastPaid)));
  const revenue = {}; let count = 0;
  for (const c of customers) for (const p of c.payments) if (!p.manual) { revenue[p.currency] = (revenue[p.currency] || 0) + p.amount / 100; count++; }
  const stats = { customers: customers.filter(c => c.status !== 'Pending').length, pending: customers.filter(c => c.status === 'Pending').length, active: customers.filter(c => c.status === 'Active' || c.status === 'Lifetime').length,
                  expired: customers.filter(c => c.status === 'Expired').length, revoked: customers.filter(c => c.status === 'Revoked').length, payments: count, revenue, today: todayStr(), trash: Object.keys(d2.trash || {}).length };
  return json({ customers, stats });
}

// ---------------------------------------------------------------------------
// Invites: people who asked to try CrowdForge (kept apart from paying customers).
// Stored in KV under the key "leads". Nothing here touches licences.
// ---------------------------------------------------------------------------
const siteUrl = env => (env.SITE_URL || 'https://crowdforgepro-app.pages.dev').replace(/\/$/, '');
const esc = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const DEFAULT_TPL = {
  subject: 'Your CrowdForge Pro invite',
  heading: 'Welcome to CrowdForge Pro',
  intro: 'Everything you need is on the website: the demo, the features and the FAQ.',
  note: 'Pro is optional. Try the free version first and explore how it works. If it suits your work, you can upgrade to Pro any time.',
  button: 'Launch CrowdForge Pro',
};
const cap = s => { s = String(s || '').replace(/[<>"]/g, '').trim().slice(0, 40); return s && s === s.toLowerCase() ? s.replace(/(^|[\s-])([a-z])/g, (m, a, b) => a + b.toUpperCase()) : s; };
const fillTpl = (s, lead) => String(s || '').replace(/\{first\}/gi, (lead && lead.firstName) || 'there').replace(/\{last\}/gi, (lead && lead.lastName) || '')
  .replace(/\{name\}/gi, lead ? [lead.firstName, lead.lastName].filter(Boolean).join(' ') || 'there' : 'there').replace(/\s+([,.!?])/g, '$1').replace(/ {2,}/g, ' ').trim();
function parseLeadLines(raw) {   // one person per line: "email", "email, First, Last", "First Last <email>", "First,Last,email"
  const out = [], re = /[^\s,;<>"'()\[\]|]+@[^\s,;<>"'()\[\]|]+\.[^\s,;<>"'()\[\]|]+/g;
  for (const line of String(raw || '').split(/\r?\n/)) {
    const found = line.match(re); if (!found) continue;
    if (found.length > 1) { found.forEach(e => out.push({ email: e, first: '', last: '' })); continue; }
    const rest = line.replace(found[0], ' ').split(/[,;\t|]+/).map(s => s.replace(/[<>"']/g, '').trim()).filter(Boolean);
    let first = '', last = '';
    if (rest.length >= 2) { first = rest[0]; last = rest.slice(1).join(' '); }
    else if (rest.length === 1) { const p = rest[0].split(/\s+/); first = p[0]; last = p.slice(1).join(' '); }
    out.push({ email: found[0], first: cap(first), last: cap(last) });
  }
  return out;
}
async function loadLeads(env) {
  const j = JSON.parse((await env.LICENSES.get('leads')) || 'null') || {};
  return { leads: j.leads || {}, template: { ...DEFAULT_TPL, ...(j.template || {}) } };
}
const saveLeads = (env, d) => env.LICENSES.put('leads', JSON.stringify(d));
async function hmacHex(secret, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
  return [...sig].map(x => x.toString(16).padStart(2, '0')).join('');
}
const unsubToken = async (env, email) => (await hmacHex((env.ADMIN_PASSWORD || '') + '|unsub', email)).slice(0, 32);
function inviteEmail(env, t0, unsubUrl, lead) {
  const t = { subject: fillTpl(t0.subject, lead), heading: fillTpl(t0.heading, lead), intro: fillTpl(t0.intro, lead), note: fillTpl(t0.note, lead), button: fillTpl(t0.button, lead) };
  const greet = lead && lead.firstName ? `Hi ${lead.firstName},` : 'Hi there,';
  const link = siteUrl(env) + '/?utm_source=invite&utm_medium=email&utm_campaign=cohlans';
  const header = siteUrl(env) + '/email-header.png';
  const text = `${greet}\n\n${t.heading}\n\n${t.intro}\n\n${t.note}\n\n${t.button}: ${link}\n\nCohlans Creative Studios${unsubUrl ? '\n\nNo more emails: ' + unsubUrl : ''}`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f1eefb">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1eefb"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Arial,Helvetica,sans-serif">
<tr><td style="padding:0;line-height:0"><img src="${esc(header)}" width="600" alt="CrowdForge Pro" style="display:block;width:100%;height:auto;border:0"></td></tr>
<tr><td style="padding:34px 36px 8px;color:#1b1535">
<p style="margin:0 0 8px;font-size:16px;line-height:1.6;color:#3b3560">${esc(greet)}</p>
<h1 style="margin:0 0 14px;font-size:26px;line-height:1.25;color:#1b1535">${esc(t.heading)}</h1>
<p style="margin:0 0 12px;font-size:16px;line-height:1.6;color:#3b3560">${esc(t.intro)}</p>
<p style="margin:0 0 6px;font-size:16px;line-height:1.6;color:#3b3560">${esc(t.note)}</p></td></tr>
<tr><td align="center" style="padding:22px 36px 34px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td align="center" bgcolor="#7c3aed" style="border-radius:10px"><a href="${esc(link)}" target="_blank" style="display:inline-block;padding:15px 34px;font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:10px;background:#7c3aed">${esc(t.button)}</a></td></tr></table></td></tr>
<tr><td style="padding:18px 36px 26px;border-top:1px solid #eee9fb;font-size:12px;line-height:1.6;color:#8b86a8;text-align:center">Cohlans Creative Studios${unsubUrl ? `<br>You are receiving this because you asked to try CrowdForge. <a href="${esc(unsubUrl)}" style="color:#8b86a8">Unsubscribe</a>` : ''}</td></tr>
</table></td></tr></table></body></html>`;
  return { subject: t.subject, text, html };
}
async function adminGuard(request, env, b) {   // same password and lock-out rules as the main admin
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 10) return json({ error: 'Set ADMIN_PASSWORD (at least 10 characters) in Cloudflare.' }, 503);
  if (!hasDb(env)) return json({ error: 'Bind the KV namespace as LICENSES in Cloudflare (see README).' }, 503);
  const ip = request.headers.get('cf-connecting-ip') || 'x', failKey = `rl:adminfail:${ip}`;
  if ((Number(await env.LICENSES.get(failKey)) || 0) >= 8) return json({ error: 'Too many wrong passwords. Wait 15 minutes.' }, 429);
  if (!(await safeEqual(String(b.password || ''), env.ADMIN_PASSWORD))) {
    await env.LICENSES.put(failKey, String((Number(await env.LICENSES.get(failKey)) || 0) + 1), { expirationTtl: 900 });
    return json({ error: 'Wrong password.' }, 401);
  }
  return null;
}
const profFields = p => ({ phone: p.phone || '', country: p.country || '', state: p.state || '', city: p.city || '', zip: p.zip || '', address: p.address || '', marketing: !!p.marketing });
function leadView(l, subs) {
  return { email: l.email, firstName: l.firstName || '', lastName: l.lastName || '', phone: l.phone || '', country: l.country || '', state: l.state || '', city: l.city || '', zip: l.zip || '',
           address: l.address || '', marketing: !!l.marketing, tag: l.tag || '', status: l.status, subscriber: !!(subs && subs.has(l.email)), addedAt: l.addedAt, sentAt: l.sentAt || '', sends: l.sends || 0, error: l.error || '' };
}
async function paidSet(env) {   // emails of people who have really paid: they are subscribers, not marketing contacts
  const s = new Set();
  try { const db = await loadDb(env); for (const c of Object.values(db.customers)) if (c.payments.length) s.add(c.email); } catch (e) {}
  return s;
}
async function leadsOut(env, d) {
  const subs = await paidSet(env);
  const leads = Object.values(d.leads).map(l => leadView(l, subs)).sort((a, c) => String(c.addedAt).localeCompare(String(a.addedAt)));
  const n = s => leads.filter(l => !l.subscriber && l.status === s).length;
  return json({ leads, template: d.template, stats: { total: leads.length, new: n('new'), sent: n('sent'), failed: n('failed'), unsubscribed: n('unsubscribed'), subscribers: leads.filter(l => l.subscriber).length },
                site: siteUrl(env), header: siteUrl(env) + '/email-header.png' });
}
function applyLead(d, email, p, tag, overwrite) {   // overwrite = true when you edit a contact; checkout only fills blanks and never erases
  let l = d.leads[email];
  if (!l) l = d.leads[email] = { email, tag: tag || '', status: 'new', addedAt: new Date().toISOString(), sends: 0 };
  const set = (k, v) => { if (overwrite || (v && !l[k])) l[k] = v; };
  set('firstName', cap(p.firstName)); set('lastName', cap(p.lastName));
  for (const [k, v] of Object.entries(profFields(p))) { if (k === 'marketing') l.marketing = overwrite ? !!v : (!!v || !!l.marketing); else set(k, v); }
  if (overwrite && tag) l.tag = tag;
  return l;
}
async function syncPendingLeads(env, d) {   // people who filled in checkout but have not paid (and earlier admin contacts) belong in Contacts
  let changed = false;
  try {
    const db = await loadDb(env);
    for (const c of Object.values(db.customers)) {
      const p = c.profile || {};
      if (c.payments.length || !p.firstName || d.leads[c.email]) continue;
      applyLead(d, c.email, p, p.source || 'Checkout', true); d.leads[c.email].addedAt = c.created || d.leads[c.email].addedAt; changed = true;
    }
  } catch (e) {}
  if (changed) await saveLeads(env, d);
}
async function leadsApi({ request, env }) {
  const b = await request.json().catch(() => ({}));
  const bad = await adminGuard(request, env, b); if (bad) return bad;
  const d = await loadLeads(env), act = b.action || 'list', email = norm(b.email);
  if (act === 'list') await syncPendingLeads(env, d);
  if (act === 'contact') {   // add or edit a marketing contact (first name, last name and email required)
    if (!validEmail(email) || email.length > 120) return json({ error: 'Enter a valid email.' }, 400);
    const pc = cleanProfile(b); if (pc.error) return json({ error: pc.error }, 400);
    applyLead(d, email, pc.profile, String(b.tag || 'Added by me').trim().slice(0, 30), true); await saveLeads(env, d);
  } else if (act === 'add') {
    let added = 0, dup = 0; const tag = String(b.tag || '').trim().slice(0, 30);
    for (const p of parseLeadLines(b.emails)) {
      const e = norm(p.email.replace(/[.]+$/, ''));
      if (!validEmail(e) || e.length > 120) continue;
      if (d.leads[e]) { dup++; if (p.first && !d.leads[e].firstName) { d.leads[e].firstName = p.first; d.leads[e].lastName = p.last; } continue; }
      d.leads[e] = { email: e, firstName: p.first, lastName: p.last, tag, status: 'new', addedAt: new Date().toISOString(), sends: 0 }; added++;
    }
    if (!added && !dup) return json({ error: 'No valid email addresses found.' }, 400);
    await saveLeads(env, d);
    const out = await (await leadsOut(env, d)).json(); out.added = added; out.duplicates = dup; return json(out);
  } else if (act === 'remove') {
    delete d.leads[email]; await saveLeads(env, d);
    try { const db = await loadDb(env), c = db.customers[email]; if (c && !c.payments.length) { delete db.customers[email]; await saveDb(env, db); } } catch (e) {}   // so it is not re-added
  } else if (act === 'update') {
    const l = d.leads[email]; if (!l) return json({ error: 'Not found.' }, 404);
    l.firstName = cap(b.firstName); l.lastName = cap(b.lastName); await saveLeads(env, d);
  } else if (act === 'importSubscribers') {   // copy paying subscribers into Contacts so you can pick them for an email
    let n = 0;
    try {
      const db = await loadDb(env);
      for (const c of Object.values(db.customers)) {
        if (!c.payments.length || d.leads[c.email]) continue;
        applyLead(d, c.email, c.profile || {}, 'Subscriber', true); d.leads[c.email].addedAt = c.created || d.leads[c.email].addedAt; n++;
      }
    } catch (e) {}
    await saveLeads(env, d); const out = await (await leadsOut(env, d)).json(); out.imported = n; return json(out);
  } else if (act === 'template') {
    const t = b.template || {}, clean = {};
    for (const k of Object.keys(DEFAULT_TPL)) clean[k] = String(t[k] == null ? DEFAULT_TPL[k] : t[k]).trim().slice(0, k === 'intro' || k === 'note' ? 400 : 120) || DEFAULT_TPL[k];
    d.template = clean; await saveLeads(env, d);
  } else if (act === 'preview') {
    const t = { ...d.template, ...(b.template || {}) }, m = inviteEmail(env, t, siteUrl(env) + '/api/unsubscribe?preview=1', { firstName: cap(b.first) || 'Alex', lastName: 'Taylor' });
    return json({ subject: m.subject, html: m.html });
  } else if (act === 'test') {
    if (!validEmail(norm(b.to))) return json({ error: 'Enter a valid email to send the test to.' }, 400);
    const m = inviteEmail(env, { ...d.template, ...(b.template || {}) }, siteUrl(env) + '/api/unsubscribe?preview=1', { firstName: cap(b.first) || 'Alex', lastName: 'Taylor' });
    const r = await sendEmail(env, norm(b.to), '[Test] ' + m.subject, m.text, m.html);
    if (!r.ok) return json({ error: r.error }, 502);
    return json({ ok: true });
  } else if (act === 'send') {
    const l = d.leads[email]; if (!l) return json({ error: 'Not found.' }, 404);
    if (l.status === 'unsubscribed') return json({ error: 'This person unsubscribed.' }, 409);
    if (l.status === 'sent' && !b.force) return json({ error: 'Already sent. Use Resend to send again.' }, 409);
    const url = siteUrl(env) + '/api/unsubscribe?e=' + encodeURIComponent(l.email) + '&t=' + (await unsubToken(env, l.email));
    const m = inviteEmail(env, d.template, url, l), r = await sendEmail(env, l.email, m.subject, m.text, m.html);
    if (r.ok) { l.status = 'sent'; l.sentAt = new Date().toISOString(); l.sends = (l.sends || 0) + 1; l.error = ''; } else { l.status = 'failed'; l.error = r.error; }
    await saveLeads(env, d);
    if (!r.ok) return json({ error: r.error }, 502);
  } else if (act !== 'list') return json({ error: 'Unknown action.' }, 400);
  return leadsOut(env, d);
}
async function unsubscribe({ request, env }) {
  const u = new URL(request.url), e = norm(u.searchParams.get('e')), t = u.searchParams.get('t') || '';
  const page = (msg) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CrowdForge</title><body style="font-family:Arial,sans-serif;background:#0d0b1a;color:#eeeaff;display:grid;place-items:center;min-height:100vh;margin:0"><div style="max-width:420px;text-align:center;padding:24px"><h2>CrowdForge Pro</h2><p>${esc(msg)}</p><p><a style="color:#38e8ff" href="/">Back to the website</a></p></div>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  if (u.searchParams.get('preview')) return page('This is a preview. Real emails have a working unsubscribe link.');
  if (!hasDb(env) || !validEmail(e) || !t || t !== (await unsubToken(env, e))) return page('This unsubscribe link is not valid.');
  const d = await loadLeads(env);
  if (d.leads[e]) { d.leads[e].status = 'unsubscribed'; await saveLeads(env, d); }
  return page('You are unsubscribed. You will not get more emails from us.');
}

const INVITES_HTML = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\">\n<title>Contacts and invites | CrowdForge admin</title>\n<link rel=\"icon\" type=\"image/png\" href=\"/favicon.png\"><link rel=\"apple-touch-icon\" href=\"/favicon.png\"><link rel=\"stylesheet\" href=\"/styles.css\">\n<style>\n[hidden]{display:none!important}body{padding-bottom:70px}.wrap{max-width:1280px}.top{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:22px 0}.top h1{font-size:1.6rem;margin-right:auto}\n.btn.s{padding:8px 14px;font-size:.88rem}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;margin-bottom:18px}\n.stat{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px}.stat b{display:block;font:800 1.6rem \"Bricolage Grotesque\"}.stat span{color:var(--mute);font-size:.85rem}\n.grid2{display:grid;grid-template-columns:1fr 1.2fr;gap:16px;align-items:start}@media(max-width:920px){.grid2{grid-template-columns:1fr}}\n.pan{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:20px}.pan h2{font-size:1.15rem;margin:0 0 4px}.pan p.sub{margin:0 0 14px}\n.sub{color:var(--mute);font-size:.84rem}label.l{display:block;font-size:.8rem;color:var(--mute);margin:12px 0 5px}\n.in,textarea.in,select.in{width:100%;padding:11px 13px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text);font:inherit;font-size:.95rem}\ntextarea.in{resize:vertical;min-height:120px}.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.row>*{flex:1 1 140px}.row .btn{flex:0 0 auto}\n.msg{font-size:.88rem;margin-top:10px;min-height:1.2em}.ok{color:#6ff0b6}.err{color:#ff7a6b}\n.send{margin:16px 0;padding:18px;border-radius:16px;border:1px solid var(--line);background:linear-gradient(135deg,rgba(139,92,246,.14),rgba(217,70,239,.08))}\n.bar{height:10px;border-radius:99px;background:var(--bg);border:1px solid var(--line);overflow:hidden;margin:12px 0 6px}.bar i{display:block;height:100%;width:0;background:var(--btn);transition:width .3s}\n.tools{display:flex;gap:10px;flex-wrap:wrap;margin:18px 0 10px}.tools .in{flex:1 1 200px;width:auto}.tools select{flex:0 0 auto;width:auto}\n.tw{overflow-x:auto;border:1px solid var(--line);border-radius:14px}table.t{margin:0;border:0;min-width:640px;width:100%;border-collapse:collapse}table.t th,table.t td{padding:11px 13px;font-size:.9rem;text-align:left;vertical-align:middle;border-bottom:1px solid var(--line)}\ntable.t th{color:var(--mute);font-weight:600;font-size:.8rem;text-transform:uppercase;letter-spacing:.04em}table.t tr:last-child td{border-bottom:0}\n.b{display:inline-block;padding:3px 11px;border-radius:99px;font-size:.78rem;font-weight:700}.b.new{background:#1d2a4a;color:#8fb4ff}.b.sent{background:#12372b;color:#6ff0b6}.b.failed{background:#40201f;color:#ff8d8a}.b.unsubscribed{background:#3a3a3a;color:#cfcfcf}\n.acts{display:flex;gap:6px;flex-wrap:wrap}.mono{font-family:monospace;word-break:break-all}\niframe.pv{width:100%;height:560px;border:1px solid var(--line);border-radius:12px;background:#f1eefb;margin-top:12px}\n\n.fg{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-top:10px}.fg .in{margin:0}\n.b.subscriber{background:#2d2552;color:#d6c8ff}.sel{position:sticky;bottom:12px;z-index:5;display:none;gap:12px;align-items:center;flex-wrap:wrap;margin:12px 0;padding:12px 16px;border-radius:14px;border:1px solid var(--wire);background:var(--panel);box-shadow:0 10px 30px rgba(0,0,0,.35)}.sel.on{display:flex}.sel b{margin-right:auto}\ntd.ck,th.ck{width:34px;padding-right:0}input[type=checkbox]{width:18px;height:18px;accent-color:#8b5cf6}details.pm summary{cursor:pointer;color:var(--wire);font-weight:600;margin-top:12px}\n.nav a.btn{margin-left:0}\n</style></head><body><main class=\"wrap\">\n<div id=\"login\" class=\"card\" style=\"max-width:420px;margin:90px auto\"><h2 style=\"font-size:1.5rem\">CrowdForge admin</h2><p class=\"mute\" style=\"margin:8px 0 16px\">Private. Enter your admin password.</p>\n<form id=\"lf\"><input id=\"pw\" class=\"in\" type=\"password\" autocomplete=\"current-password\" placeholder=\"Admin password\"><button class=\"btn\" style=\"width:100%;margin-top:12px\">Sign in</button></form><p class=\"err\" id=\"le\" role=\"alert\"></p></div>\n<div id=\"app\" hidden>\n<div class=\"top\"><h1>Contacts and invites</h1><a class=\"btn ghost s\" href=\"/admin\">\u2190 Customers</a><button class=\"btn ghost s\" id=\"rf\">Refresh</button><button class=\"btn ghost s\" id=\"lo\">Sign out</button></div>\n<div class=\"stats\" id=\"stats\"></div>\n<div class=\"grid2\" id=\"contacts\">\n <section class=\"pan\"><h2 id=\"ctitle\">1. Add a contact</h2><p class=\"sub\">People you want to email: invites and newsletters. People who start checkout are added here automatically, and the <b>Add subscribers to contacts</b> button below brings in your paying subscribers so you can pick them too.</p>\n  <div class=\"fg\"><input id=\"c_fn\" class=\"in\" placeholder=\"First name *\" autocomplete=\"off\"><input id=\"c_ln\" class=\"in\" placeholder=\"Last name *\" autocomplete=\"off\"><input id=\"c_em\" class=\"in\" type=\"email\" placeholder=\"Email *\" autocomplete=\"off\"><input id=\"c_ph\" class=\"in\" placeholder=\"Phone (optional)\"><input id=\"c_co\" class=\"in\" placeholder=\"Country (optional)\"><input id=\"c_st\" class=\"in\" placeholder=\"State / region (optional)\"><input id=\"c_ci\" class=\"in\" placeholder=\"City (optional)\"><input id=\"c_zp\" class=\"in\" placeholder=\"Zip code (optional)\"><input id=\"c_ad\" class=\"in\" placeholder=\"Address (optional)\"><input id=\"c_tag\" class=\"in\" list=\"tags\" placeholder=\"Source: TikTok, LinkedIn...\"></div>\n  <datalist id=\"tags\"><option>TikTok</option><option>LinkedIn</option><option>Instagram</option><option>YouTube</option><option>Referral</option></datalist>\n  <label class=\"l\" style=\"display:flex;gap:8px;align-items:center;margin-top:12px\"><input id=\"c_mk\" type=\"checkbox\"> They agreed to receive updates</label>\n  <div class=\"row\" style=\"margin-top:12px\"><button class=\"btn\" id=\"cb\">Save contact</button><button class=\"btn ghost s\" id=\"cc\" hidden>Cancel edit</button></div><div class=\"msg\" id=\"cm\"></div>\n  <details class=\"pm\"><summary>Add many at once (paste)</summary><p class=\"sub\" style=\"margin-top:8px\">One per line: <b>email, First name, Last name</b> or <b>Jane Doe &lt;jane@mail.com&gt;</b>. Duplicates are skipped.</p>\n   <textarea id=\"em\" class=\"in\" placeholder=\"jane@gmail.com, Jane, Doe&#10;Tunde Bello &lt;tunde@yahoo.com&gt;\"></textarea><div class=\"row\" style=\"margin-top:12px\"><button class=\"btn ghost\" id=\"add\">Add pasted list</button></div><div class=\"msg\" id=\"addm\"></div></details></section>\n <section class=\"pan\" id=\"emailpan\"><h2>2. The email</h2><p class=\"sub\">The header image, a greeting with their first name (Hi Jane,), the button and the unsubscribe link are added for you. You can also type <b>{first}</b> in any field.</p>\n  <label class=\"l\" for=\"t_subject\">Subject</label><input id=\"t_subject\" class=\"in\">\n  <label class=\"l\" for=\"t_heading\">Heading</label><input id=\"t_heading\" class=\"in\">\n  <label class=\"l\" for=\"t_intro\">Line 1</label><textarea id=\"t_intro\" class=\"in\" style=\"min-height:64px\"></textarea>\n  <label class=\"l\" for=\"t_note\">Line 2 (optional)</label><textarea id=\"t_note\" class=\"in\" style=\"min-height:84px\"></textarea>\n  <label class=\"l\" for=\"t_button\">Button text</label><input id=\"t_button\" class=\"in\">\n  <div class=\"row\" style=\"margin-top:14px\"><button class=\"btn s\" id=\"save\">Save</button><button class=\"btn ghost s\" id=\"prev\">Preview</button><input id=\"to\" class=\"in\" type=\"email\" placeholder=\"Send a test to...\" style=\"flex:1 1 180px\"><button class=\"btn ghost s\" id=\"test\">Send test</button></div>\n  <div class=\"msg\" id=\"tm\"></div><iframe class=\"pv\" id=\"pv\" title=\"Email preview\" hidden></iframe></section>\n</div>\n<section class=\"send\" id=\"send\"><h2 style=\"font-size:1.15rem;margin:0 0 4px\">3. Send</h2><p class=\"sub\" style=\"margin:0 0 12px\">Tick the contacts below and press <b>Send to selected</b>. Use the filters to choose who (new contacts, subscribers, or both), tick them, and press <b>Send to selected</b>. <b>Send to all new</b> only covers new contacts: paying subscribers are emailed only when you tick them. Unsubscribed people are never emailed. A free Gmail account can send about 100 emails a day.</p>\n <div class=\"row\"><button class=\"btn\" id=\"ss\" disabled>Send to selected (0)</button><button class=\"btn ghost\" id=\"sn\">Send to all new</button><button class=\"btn ghost\" id=\"sf\">Retry failed</button><button class=\"btn ghost\" id=\"stop\" hidden>Stop</button></div>\n <div class=\"bar\"><i id=\"pb\"></i></div><div class=\"sub\" id=\"pt\"></div></section>\n<div class=\"tools\"><input id=\"q\" class=\"in\" placeholder=\"Search name, email, phone, city\"><select id=\"fs\" class=\"in\"><option value=\"\">All statuses</option><option value=\"new\">New</option><option value=\"sent\">Invited</option><option value=\"failed\">Failed</option><option value=\"unsubscribed\">Unsubscribed</option></select><select id=\"fw\" class=\"in\"><option value=\"\">Everyone</option><option value=\"sub\">Subscribers (paid)</option><option value=\"manual\">Contacts I added</option><option value=\"checkout\">From checkout</option></select><select id=\"ft\" class=\"in\"><option value=\"\">All sources</option></select><select id=\"fm\" class=\"in\"><option value=\"\">Any consent</option><option value=\"1\">Agreed to updates</option></select><button class=\"btn ghost s\" id=\"imp\">Add subscribers to contacts</button><button class=\"btn ghost s\" id=\"sa\">Select all shown</button><button class=\"btn ghost s\" id=\"exp\">Export CSV</button></div>\n<div class=\"tw\"><table class=\"t\"><thead><tr><th class=\"ck\"><input type=\"checkbox\" id=\"ca\" aria-label=\"Select all shown\"></th><th>Person</th><th>Phone and place</th><th>Source</th><th>Status</th><th>Last sent</th><th>Actions</th></tr></thead><tbody id=\"rows\"></tbody></table></div>\n<div class=\"sel\" id=\"selbar\"><b id=\"selt\"></b><button class=\"btn s\" id=\"ss2\">Send to selected</button><button class=\"btn ghost s\" id=\"sc\">Clear</button></div>\n<div class=\"msg\" id=\"im\"></div><p class=\"msg err\" id=\"ae\" role=\"alert\"></p>\n</div></main>\n<script>\nlet PW=sessionStorage.getItem('cfpw')||'',D={leads:[],template:{},stats:{}},STOP=false,BUSY=false,SEL=new Set(),EDIT='';\nconst $=id=>document.getElementById(id),el=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e},sleep=ms=>new Promise(r=>setTimeout(r,ms));\nasync function api(body){const r=await fetch('/api/leads',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:PW,...body})});const j=await r.json().catch(()=>({error:'Bad reply'}));if(!r.ok)throw new Error(j.error||'Error');return j}\nconst TK=['subject','heading','intro','note','button'];\nfunction tpl(){const t={};TK.forEach(k=>t[k]=$('t_'+k).value);return t}\nfunction fillTpl(){TK.forEach(k=>{if(document.activeElement!==$('t_'+k))$('t_'+k).value=D.template[k]||''})}\nconst selectable=l=>l.status!=='unsubscribed';\nconst nameOf=l=>[l.firstName,l.lastName].filter(Boolean).join(' ');\nconst placeOf=l=>[l.city,l.state,l.country].filter(Boolean).join(', ');\nconst statusOf=l=>l.subscriber?'subscriber':l.status;\nfunction render(j,keepTpl){D=j;const s=j.stats,st=$('stats');st.innerHTML='';\n [['Contacts',s.total],['New (not invited)',s.new],['Invited',s.sent],['Failed',s.failed],['Unsubscribed',s.unsubscribed],['Subscribers (paid)',s.subscribers||0]].forEach(([k,v])=>{const d=el('div','stat');d.append(el('b',0,v),el('span',0,k));st.append(d)});\n const tags=[...new Set(j.leads.map(l=>l.tag).filter(Boolean))],ft=$('ft'),cur=ft.value;ft.innerHTML='<option value=\"\">All sources</option>';tags.forEach(t=>{const o=el('option',0,t);o.value=t;ft.append(o)});ft.value=tags.includes(cur)?cur:'';\n SEL=new Set([...SEL].filter(e=>j.leads.some(l=>l.email===e&&selectable(l))));\n $('sn').textContent='Send to all new ('+s.new+')';$('sf').textContent='Retry failed ('+s.failed+')';$('sn').disabled=BUSY||!s.new;$('sf').disabled=BUSY||!s.failed;\n if(!keepTpl)fillTpl();draw()}\nfunction when(t){return t?new Date(t).toLocaleString([], {dateStyle:'medium',timeStyle:'short'}):'-'}\nfunction shown(){const q=$('q').value.trim().toLowerCase(),f=$('fs').value,g=$('ft').value,m=$('fm').value,w=$('fw').value;\n return D.leads.filter(l=>(!f||l.status===f)&&(!w||(w==='sub'?l.subscriber:w==='manual'?(!l.subscriber&&l.tag!=='Checkout'):(!l.subscriber&&l.tag==='Checkout')))&&(!g||l.tag===g)&&(!m||l.marketing)&&(!q||[l.email,nameOf(l),l.phone,placeOf(l)].join(' ').toLowerCase().includes(q)))}\nfunction updSel(){const n=SEL.size;$('ss').textContent='Send to selected ('+n+')';$('ss').disabled=BUSY||!n;$('selt').textContent=n+' selected';$('selbar').classList.toggle('on',n>0);$('ss2').disabled=BUSY||!n;\n const sh=shown().filter(selectable);$('ca').checked=sh.length>0&&sh.every(l=>SEL.has(l.email))}\nfunction draw(){const tb=$('rows');tb.innerHTML='';const list=shown();\n if(!list.length){const tr=el('tr'),td=el('td','sub',D.leads.length?'No one matches.':'No contacts yet. Add one above.');td.colSpan=7;tr.append(td);tb.append(tr);updSel();return}\n list.forEach(l=>{const tr=el('tr'),ck=el('td','ck'),e=el('td');\n  const cb=el('input');cb.type='checkbox';cb.checked=SEL.has(l.email);cb.disabled=!selectable(l);cb.setAttribute('aria-label','Select '+l.email);cb.onchange=()=>{cb.checked?SEL.add(l.email):SEL.delete(l.email);updSel()};ck.append(cb);\n  const nm=nameOf(l);e.append(el('div',0,nm||'(no name)'));e.firstChild.style.fontWeight='700';e.append(el('div','mono',l.email));if(l.marketing)e.append(el('div','sub','Agreed to updates'));if(l.error)e.append(el('div','sub err',l.error));\n  const pl=el('td');pl.append(el('div',0,l.phone||'-'),el('div','sub',placeOf(l)));if(l.address||l.zip){const dt=el('details');dt.append(el('summary','sub','Address'),el('div','sub',[l.address,l.zip].filter(Boolean).join(', ')));pl.append(dt)}\n  const st=el('td'),s=statusOf(l);st.append(el('span','b '+s,s==='subscriber'?'Subscriber':s==='sent'?'Invited':s[0].toUpperCase()+s.slice(1)));\n  const ac=el('td'),box=el('div','acts');\n  if(selectable(l)){const b=el('button','btn ghost s',l.status==='sent'?'Resend':'Send');b.onclick=()=>one(l,l.status==='sent');box.append(b)}\n  const ed=el('button','btn ghost s','Edit');ed.onclick=()=>edit(l);box.append(ed);\n  const rm=el('button','btn ghost s','Remove');rm.onclick=()=>{if(confirm('Remove '+l.email+' from your contacts?'))run({action:'remove',email:l.email})};box.append(rm);ac.append(box);\n  tr.append(ck,e,pl,el('td',0,l.tag||'-'),st,el('td',0,when(l.sentAt)),ac);tb.append(tr)});updSel()}\nfunction edit(l){EDIT=l.email;$('ctitle').textContent='Edit contact';const m={c_fn:'firstName',c_ln:'lastName',c_em:'email',c_ph:'phone',c_co:'country',c_st:'state',c_ci:'city',c_zp:'zip',c_ad:'address',c_tag:'tag'};\n for(const[i,k]of Object.entries(m))$(i).value=l[k]||'';$('c_mk').checked=!!l.marketing;$('c_em').readOnly=true;$('cc').hidden=false;$('contacts').scrollIntoView({behavior:'smooth'});$('c_fn').focus()}\nfunction clearForm(){EDIT='';$('ctitle').textContent='1. Add a contact';['c_fn','c_ln','c_em','c_ph','c_co','c_st','c_ci','c_zp','c_ad','c_tag'].forEach(i=>$(i).value='');$('c_mk').checked=false;$('c_em').readOnly=false;$('cc').hidden=true}\nasync function run(b){$('ae').textContent='';try{render(await api(b),true)}catch(x){$('ae').textContent=x.message}}\nasync function one(l,force){if(force&&!confirm('Send the invite to '+l.email+' again?'))return;await run({action:'send',email:l.email,force:!!force})}\nasync function queue(list,label,again){if(BUSY||!list.length)return;if(!confirm(label+' to '+list.length+' '+(list.length>1?'people':'person')+'?'))return;\n BUSY=true;STOP=false;$('stop').hidden=false;$('sn').disabled=$('sf').disabled=$('ss').disabled=$('ss2').disabled=true;$('ae').textContent='';let done=0,fail=0,why='';\n for(const l of list){if(STOP)break;$('pt').textContent='Sending '+(done+fail+1)+' of '+list.length+': '+l.email;\n  try{D=await api({action:'send',email:l.email,force:l.status==='failed'||(again&&l.status==='sent')});done++;SEL.delete(l.email)}catch(x){fail++;why=x.message;if(/too many|quota|limit/i.test(x.message)){break}}\n  $('pb').style.width=Math.round((done+fail)/list.length*100)+'%';await sleep(1200)}\n BUSY=false;$('stop').hidden=true;$('pt').textContent=(STOP?'Stopped. ':'Finished. ')+done+' sent'+(fail?', '+fail+' failed'+(why?' ('+why+')':''):'')+'.';\n try{render(await api({action:'list'}),true)}catch(x){}}\nconst chosen=()=>D.leads.filter(l=>SEL.has(l.email)&&selectable(l));\nfunction sendSel(){const l=chosen(),again=l.filter(x=>x.status==='sent').length,subs=l.filter(x=>x.subscriber).length;queue(l,'Send the email'+(subs?' ('+subs+' paying subscriber'+(subs>1?'s':'')+' included)':'')+(again?' ('+again+' already got it and will get it again)':''),true)}\n$('imp').onclick=async()=>{$('im').className='msg';$('im').textContent='';try{const j=await api({action:'importSubscribers'});render(j,true);$('im').className='msg ok';$('im').textContent=j.imported?('Added '+j.imported+' subscriber'+(j.imported>1?'s':'')+' to your contacts. Pick them with the \"Subscribers (paid)\" filter.'):'All your subscribers are already in your contacts.'}catch(x){$('im').className='msg err';$('im').textContent=x.message}};\n$('ss').onclick=sendSel;$('ss2').onclick=sendSel;$('sc').onclick=()=>{SEL.clear();draw()};\n$('sn').onclick=()=>queue(D.leads.filter(l=>l.status==='new'&&!l.subscriber&&selectable(l)),'Send the invite');   // subscribers are only emailed when you tick them\n$('sf').onclick=()=>queue(D.leads.filter(l=>l.status==='failed'&&selectable(l)),'Retry the invite');\n$('stop').onclick=()=>{STOP=true};\n$('ca').onchange=e=>{shown().filter(selectable).forEach(l=>e.target.checked?SEL.add(l.email):SEL.delete(l.email));draw()};\n$('sa').onclick=()=>{shown().filter(selectable).forEach(l=>SEL.add(l.email));draw()};\n$('cb').onclick=async()=>{$('cm').className='msg';$('cm').textContent='';try{const j=await api({action:'contact',email:$('c_em').value,firstName:$('c_fn').value,lastName:$('c_ln').value,phone:$('c_ph').value,country:$('c_co').value,state:$('c_st').value,city:$('c_ci').value,zip:$('c_zp').value,address:$('c_ad').value,tag:$('c_tag').value,marketing:$('c_mk').checked});render(j,true);clearForm();$('cm').className='msg ok';$('cm').textContent='Saved.'}catch(x){$('cm').className='msg err';$('cm').textContent=x.message}};\n$('cc').onclick=clearForm;\n$('add').onclick=async()=>{$('addm').className='msg';$('addm').textContent='';try{const j=await api({action:'add',emails:$('em').value,tag:$('c_tag').value});render(j,true);$('em').value='';$('addm').className='msg ok';$('addm').textContent='Added '+j.added+(j.duplicates?', skipped '+j.duplicates+' already on the list':'')+'.'}catch(x){$('addm').className='msg err';$('addm').textContent=x.message}};\n$('save').onclick=async()=>{$('tm').className='msg';try{render(await api({action:'template',template:tpl()}));$('tm').className='msg ok';$('tm').textContent='Saved.'}catch(x){$('tm').className='msg err';$('tm').textContent=x.message}};\n$('prev').onclick=async()=>{try{const j=await api({action:'preview',template:tpl()});$('pv').hidden=false;$('pv').srcdoc=j.html;$('tm').textContent='Subject: '+j.subject;$('tm').className='msg'}catch(x){$('tm').className='msg err';$('tm').textContent=x.message}};\n$('test').onclick=async()=>{$('tm').className='msg';$('tm').textContent='Sending test...';try{await api({action:'test',to:$('to').value,template:tpl()});$('tm').className='msg ok';$('tm').textContent='Test sent to '+$('to').value+'. Check the inbox and spam.'}catch(x){$('tm').className='msg err';$('tm').textContent=x.message}};\n$('exp').onclick=()=>{const rows=[['first_name','last_name','email','phone','country','state','city','zip','address','agreed_to_updates','source','status','added','last_invited']];D.leads.forEach(l=>rows.push([l.firstName,l.lastName,l.email,l.phone,l.country,l.state,l.city,l.zip,l.address,l.marketing?'yes':'no',l.tag,statusOf(l),l.addedAt,l.sentAt]));\n const csv=rows.map(r=>r.map(v=>'\"'+String(v??'').replace(/\"/g,'\"\"')+'\"').join(',')).join('\\n'),a=el('a');a.href=URL.createObjectURL(new Blob(['\\ufeff'+csv],{type:'text/csv'}));a.download='crowdforge-contacts-'+new Date().toISOString().slice(0,10)+'.csv';a.click()};\nasync function load(){try{render(await api({action:'list'}));$('login').hidden=true;$('app').hidden=false}catch(x){sessionStorage.removeItem('cfpw');$('login').hidden=false;$('app').hidden=true;$('le').textContent=PW?x.message:''}}\n$('lf').onsubmit=e=>{e.preventDefault();PW=$('pw').value;sessionStorage.setItem('cfpw',PW);load()};\n$('rf').onclick=load;$('lo').onclick=()=>{sessionStorage.removeItem('cfpw');PW='';location.reload()};$('q').oninput=draw;$('fs').onchange=draw;$('ft').onchange=draw;$('fm').onchange=draw;$('fw').onchange=draw;\nif(PW)load();\n</script></body></html>\n";

export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url), m = request.method;
    const routes = { 'GET /api/ping': async ({ env }) => json({ ok: true, build: '2026-12-08-invites-inline', database: hasDb(env), email: !!(env.GMAIL_SCRIPT_URL || env.RESEND_API_KEY) }), 'POST /api/checkout': checkout, 'GET /api/verify': verify, 'POST /api/webhook': webhook, 'POST /api/activate': activate, 'POST /api/recover': recover, 'POST /api/admin': admin, 'POST /api/leads': leadsApi, 'GET /api/unsubscribe': unsubscribe };
    const h = routes[m + ' ' + u.pathname];
    try { if (h) return await h({ request, env, ctx }); } catch (e) { return json({ error: 'Server error: ' + e.message }, 500); }
    if (u.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
    // Any page without its own icon line still gets the site icon (browsers ask for /favicon.ico by themselves)
    if ((m === 'GET' || m === 'HEAD') && u.pathname === '/favicon.ico') {
      const ic = await env.ASSETS.fetch(new Request(new URL('/favicon.png', request.url)));
      if ((ic.headers.get('content-type') || '').startsWith('image/')) return new Response(m === 'HEAD' ? null : ic.body, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
    }
    // The invite page is built into this worker, so it opens even if the file is missing from the site
    if ((m === 'GET' || m === 'HEAD') && /^\/invites(\.html)?\/?$/.test(u.pathname))
      return new Response(m === 'HEAD' ? null : INVITES_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    // Private pages are served straight from their file, so /invites, /invites.html and /invites/ all open the invite page
    const pg = u.pathname.replace(/\/+$/, '').replace(/\.html$/, '').slice(1);
    if ((m === 'GET' || m === 'HEAD') && ['admin', 'invites', 'checkout', 'success', 'find-key'].includes(pg)) {
      let r = await env.ASSETS.fetch(new Request(new URL('/' + pg + '.html', u), request));
      for (let i = 0; i < 3 && r.status >= 300 && r.status < 400 && r.headers.get('location'); i++) r = await env.ASSETS.fetch(new Request(new URL(r.headers.get('location'), u), request));
      return r;
    }
    return env.ASSETS.fetch(request);
  }
};
