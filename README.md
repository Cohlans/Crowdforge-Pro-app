# CrowdForge App (Cloudflare Pages)

Everything is at the top level: index.html, success.html, app.js, styles.css, _worker.js (payment code), downloads/ (the add-on zip), assets/ (put demo.mp4 and poster.jpg here).

## Cloudflare Pages
Create a Pages project named crowdforgeapp from the new GitHub repo. Build command: none. Build output directory: /

## Variables (Settings > Variables and Secrets)
PAYSTACK_SECRET_KEY (secret) | CURRENCY=NGN | LICENSE_SECRET_HEX (secret, your saved seed)
PLAN_MONTHLY, PLAN_QUARTERLY, PLAN_ANNUAL (Paystack plan codes, test or live)
AMOUNT_MONTHLY=844990 | AMOUNT_QUARTERLY=2113600 | AMOUNT_ANNUAL=7048590 | AMOUNT_LIFETIME=18328600
RESEND_API_KEY (secret) | EMAIL_FROM | SUPPORT_EMAIL=theacohlans@gmail.com

## Paystack
Webhook URL: https://YOUR-SITE.pages.dev/api/webhook (set for Test and for Live)

## Updating the add-on
Replace public/downloads/CrowdForge_V1.0_by_Cohlans_Studios.zip in the repo. Keep the same file name so the download link keeps working.
