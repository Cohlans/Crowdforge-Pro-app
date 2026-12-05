// Shared helpers for CrowdForge Pro licensing (Cloudflare Pages Functions)
const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const PLANS = {
  monthly:   { code: 'PLAN_MONTHLY',   days: 33 },   // 30 days + 3 grace
  quarterly: { code: 'PLAN_QUARTERLY', days: 93 },   // 90 days + 3 grace
  annual:    { code: 'PLAN_ANNUAL',    days: 368 },  // 365 days + 3 grace
  lifetime:  { code: null,             days: null }, // one-time payment, key never expires
};

async function paystack(env, path, opts = {}) {
  const r = await fetch('https://api.paystack.co' + path, { ...opts, headers: {
    authorization: 'Bearer ' + env.PAYSTACK_SECRET_KEY, 'content-type': 'application/json' } });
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

// Same format as the add-on's licensing.py make_key(): COH-<base32(payload + Ed25519 signature)>
const EPOCH = Date.UTC(2024, 0, 1);
async function makeKey(env, email, expiresMs) {
  const name = new TextEncoder().encode(email.trim().toLowerCase());
  const days = expiresMs == null ? 0 : Math.floor((expiresMs - EPOCH) / 864e5); // 0 = lifetime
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

// Verified Paystack transaction -> licence. Stateless: no database needed.
async function licenceFromTx(env, tx) {
  const plan = planFromTx(env, tx);
  if (!plan) throw new Error('Unknown plan');
  if (tx.currency !== (env.CURRENCY || 'NGN') || tx.amount < Number(env['AMOUNT_' + plan.toUpperCase()])) throw new Error('Amount mismatch');
  const paid = Date.parse(tx.paid_at || tx.paidAt || tx.created_at || new Date().toISOString());
  const d = PLANS[plan].days, expires = d == null ? null : paid + d * 864e5;
  const email = tx.customer.email.toLowerCase();
  return { email, plan, expires: expires == null ? null : new Date(expires).toISOString().slice(0, 10), key: await makeKey(env, email, expires) };
}

async function sendLicenceEmail(env, lic) {
  if (!env.RESEND_API_KEY) return false;
  const r = await fetch('https://api.resend.com/emails', { method: 'POST',
    headers: { authorization: 'Bearer ' + env.RESEND_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: lic.email, subject: 'Your CrowdForge Pro licence key',
      text: `Thanks for subscribing to CrowdForge Pro by Cohlans.\n\nLicence email: ${lic.email}\nLicence key: ${lic.key}\n${lic.expires ? 'Valid until: ' + lic.expires + ' (each renewal sends a fresh key automatically)' : 'Lifetime licence: this key never expires.'}\n\nIn Blender: open the CrowdForge panel in the sidebar (N), enter your email and key, then activate.\n\nSupport: ${env.SUPPORT_EMAIL || ''}` }) });
  return r.ok;
}

async function checkoutH({ request, env }) {
  const { email, plan } = await request.json().catch(() => ({}));
  if (!PLANS[plan] || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email || '')) return json({ error: 'Enter a valid email and choose a plan.' }, 400);
  const p = PLANS[plan];
  const res = await paystack(env, '/transaction/initialize', { method: 'POST', body: JSON.stringify({
    email: email.trim().toLowerCase(), amount: Number(env['AMOUNT_' + plan.toUpperCase()]), currency: env.CURRENCY || 'NGN', // kobo; must match your Paystack plan
    ...(p.code ? { plan: env[p.code] } : {}), // subscriptions: Paystack bills the plan and renews it; lifetime is one-time
    callback_url: new URL('/success.html', request.url).href, metadata: { plan } }) });
  if (!res.status) return json({ error: res.message || 'Paystack could not start the payment.' }, 502);
  return json({ url: res.data.authorization_url });
}

async function verifyH({ request, env }) {
  const ref = new URL(request.url).searchParams.get('reference');
  if (!ref) return json({ error: 'Missing payment reference.' }, 400);
  const res = await paystack(env, '/transaction/verify/' + encodeURIComponent(ref));
  if (!res.status || res.data.status !== 'success') return json({ error: 'Payment not confirmed yet.' }, 402);
  try { return json(await licenceFromTx(env, res.data)); }
  catch (e) { return json({ error: 'Could not issue licence: ' + e.message }, 500); }
}

// Paystack dashboard > Settings > API Keys & Webhooks > Webhook URL: https://YOUR-SITE/api/webhook
async function webhookH({ request, env }) {
  const body = await request.text();
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.PAYSTACK_SECRET_KEY), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const mac = [...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(body)))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (mac !== request.headers.get('x-paystack-signature')) return json({ error: 'bad signature' }, 401);
  const ev = JSON.parse(body);
  if (ev.event === 'charge.success') {
    const v = await paystack(env, '/transaction/verify/' + encodeURIComponent(ev.data.reference)); // re-verify, never trust payload alone
    if (v.status && v.data.status === 'success') {
      try { await sendLicenceEmail(env, await licenceFromTx(env, v.data)); } catch (e) { return json({ error: e.message }, 500); }
    }
  }
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url), m = request.method;
    try {
      if (u.pathname === '/api/checkout' && m === 'POST') return await checkoutH({ request, env });
      if (u.pathname === '/api/verify' && m === 'GET') return await verifyH({ request, env });
      if (u.pathname === '/api/webhook' && m === 'POST') return await webhookH({ request, env });
    } catch (e) { return json({ error: 'Server error: ' + e.message }, 500); }
    if (u.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
    return env.ASSETS.fetch(request);
  }
};
