# CrowdForge App (Cloudflare Pages)

Everything is at the top level: index.html, checkout.html, success.html, find-key.html, admin.html, invites.html, app.js, styles.css, email-header.png, _worker.js (licensing backend), downloads/ (the add-on zip), assets/.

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


## Invites (people who asked to try CrowdForge)

Open `/invites.html` (or click **Invites** at the top of the admin page). It uses the same admin password.

1. **Add people**: one per line, ideally `email, First name, Last name` (or `Jane Doe <jane@mail.com>`). Emails alone also work. Optionally say where they came from. Use **Edit name** on any row later.
2. **The email**: edit the subject and the two short lines, press **Preview**, and **Send test** to your own address first.
3. **Send**: **Send to all new** emails everyone who has not had it. Each person gets it once. You can add more people later and send only to the new ones.

Each email opens with "Hi <first name>," ("Hi there," if you have no name) and you can type `{first}` in the subject or lines. It has your header image, a **Launch CrowdForge Pro** button (the link is hidden behind the button) and an unsubscribe link. People who unsubscribe are never emailed again. Invites are kept separate from paying customers.

- **Header image**: replace `email-header.png` in the top folder with your own (600 to 1200 px wide).
- **Limit**: a free Gmail account sends about 100 emails a day. If you hit it, the page stops and tells you. Press **Retry failed** the next day.
- **Optional setting**: `SITE_URL` in Cloudflare (default `https://crowdforgepro-app.pages.dev`) sets the link inside the email.


## Checkout and customer details

1. On the home page the customer picks a plan and enters their email.
2. They continue to `/checkout.html`, where they enter first name, last name and email (required), and phone, country, state, city, zip code and address (all optional), plus an optional tick for product updates.
3. They press **Checkout** and go to Paystack. Their details are saved to the admin database before they pay, so unpaid people show as **Pending**.
4. After payment the same person becomes Active, with their licence key. The licence email starts with "Dear <first name>,".

In `/admin.html` every customer shows name, email, phone, place (city, state, country), address and zip, plan, status, end date, key and payment. Use **Add or edit a contact** to add people yourself with the same details (first name, last name and email required). **Export CSV** and **Copy emails** include/use these details. **Delete** removes people who never paid.

## Email header
`email-header.png` (1200 x 400) is used in the licence email and the invite email. Replace the file to change it; keep the same name and shape.

