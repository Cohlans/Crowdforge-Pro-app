# CrowdForge App (Cloudflare Pages)

Everything is at the top level: index.html, success.html, find-key.html, admin.html, app.js, styles.css, _worker.js (licensing backend), downloads/ (the add-on zip), assets/.

## One-time setup in Cloudflare
1. **Storage (needed for the admin dashboard and key recovery):** Cloudflare > Storage & Databases > KV > Create a namespace named `crowdforge-licences`. Then open your Pages project > Settings > Bindings (or Functions) > Add > KV namespace. Variable name: `LICENSES` (exactly, capitals). Choose the namespace.
2. **Variables and secrets** (Settings > Variables and Secrets):
   - PAYSTACK_SECRET_KEY (secret), LICENSE_SECRET_HEX (secret), ADMIN_PASSWORD (secret, at least 10 characters, long and unique)
   - CURRENCY=NGN, PLAN_MONTHLY, PLAN_QUARTERLY, PLAN_ANNUAL (Paystack plan codes)
   - AMOUNT_MONTHLY, AMOUNT_QUARTERLY, AMOUNT_ANNUAL, AMOUNT_LIFETIME (kobo, must match your plans)
   - RESEND_API_KEY (secret), EMAIL_FROM (example: `Cohlans Creative Studios <licences@yourdomain.com>`), SUPPORT_EMAIL
3. **Email:** Resend only delivers to customers if EMAIL_FROM uses a domain you verified in Resend (Domains > Add domain > add the DNS records it shows). Without a verified domain, customer emails fail and the dashboard shows "not sent".
4. **Paystack webhook:** https://YOUR-SITE/api/webhook (set it in Live and in Test).
5. Redeploy after changing variables or bindings.

## Email without a domain (use your Gmail)
1. Go to script.google.com > New project. Delete the sample code and paste `gmail-sender.gs`. Replace PUT-A-LONG-SECRET-HERE with a long secret phrase.
2. Deploy > New deployment > type: Web app. Execute as: Me. Who has access: Anyone. Deploy. Allow the permission (Google may say "unverified": Advanced > Go to project > Allow). Copy the Web app URL.
3. In Cloudflare add GMAIL_SCRIPT_URL (the URL) and GMAIL_SCRIPT_TOKEN (the same secret phrase, as a Secret). Redeploy.
4. Gmail free accounts can send about 100 of these emails per day. If you later verify a domain in Resend, remove these two variables to switch back.

## Pages
- `/admin.html`: private dashboard (password). Every customer email, plan, status, end date, licence key, last payment, Paystack reference and email status. Resend email, revoke or restore, add a note, issue a free licence, export CSV.
- `/find-key.html`: customers can get their key emailed, or shown using email plus the Paystack reference.

## Updating the add-on
Replace `downloads/CrowdForge_V1.0_by_Cohlans_Studios.zip` in the repo. Keep the same file name.

## Demo video and gallery
Edit app.js (top): YOUTUBE_URL and the GALLERY list.
