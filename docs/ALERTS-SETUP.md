# Email alerts: setup

The code is built and tested locally. These are the steps that need your accounts.
Until they're done, the Artists tab shows "Coming soon" and nothing is sent.

How it fits together:

- **Worker** (`worker/`): stores people who signed up, after they click a confirm link.
- **Daily job** (`scripts/send-alerts.mjs`, run by the GitHub Action): matches new releases
  to each person's artists and sends the emails through Resend.
- **Page**: the signup box on the Artists tab.

## 1. Get a domain (about $12 a year)

Cloudflare Registrar is the easiest, since your DNS then lives in the same account as the Worker.
Pick something short, like `kazpicks.com`.

## 2. Resend (the email service)

1. Make a free account at resend.com.
2. Add your domain. If it's on Cloudflare, Resend can add the DNS records for you. Otherwise
   copy the records it shows into your DNS provider. Wait until it says **Verified**.
3. Create an API key with "Sending access". Keep it somewhere private. Don't paste it in chat or commit it.

Free tier: 100 emails a day, 3,000 a month. The send script stops at 90 a day (`MAX_EMAILS`).

## 3. Deploy the Worker

In a terminal:

```bash
cd worker && npm install
```

```bash
npx wrangler login
```

```bash
npx wrangler kv namespace create ALERTS
```

Paste the `id` it prints into `worker/wrangler.toml` (replacing `REPLACE_WITH_KV_NAMESPACE_ID`).
In the same file, change `FROM_ADDRESS` to `KazPicks <alerts@yourdomain.com>`.

Make a long random admin token and save it to use twice (here and in step 4):

```bash
openssl rand -hex 32
```

```bash
npx wrangler secret put ADMIN_TOKEN
```

```bash
npx wrangler secret put RESEND_API_KEY
```

```bash
npx wrangler deploy
```

It prints the Worker's address (`https://kazpicks-alerts.<you>.workers.dev`). That's your `ALERTS_URL`.

## 4. GitHub secrets (repo Settings > Secrets and variables > Actions)

Or from a terminal, one at a time (each asks you to paste the value):

```bash
gh secret set ALERTS_URL
gh secret set ALERTS_ADMIN_TOKEN
gh secret set RESEND_API_KEY
gh secret set ALERTS_FROM_ADDRESS
gh secret set ALERTS_FOOTER_ADDRESS
```

- `ALERTS_ADMIN_TOKEN`: the same value you gave the Worker as `ADMIN_TOKEN`.
- `ALERTS_FROM_ADDRESS`: e.g. `KazPicks <alerts@yourdomain.com>`.
- `ALERTS_FOOTER_ADDRESS`: a postal address or P.O. box. US commercial email law (CAN-SPAM)
  requires one in the footer. Use a P.O. box if you don't want your home address in every email.
  If unsure about the rules for your case, check with someone qualified.

## 5. Turn on the signup box

In `index.html`, set `ALERTS_URL` in the `CONFIG` block near the top to your Worker address, then commit and push.

## 6. Test it yourself

1. Follow an artist on the site, open Artists, enter your own email, and submit.
2. Click the link in the confirmation email.
3. Run the **Update releases** workflow by hand (Actions tab > Run workflow).
   The log shows counts only, for example `1 subscribers, 1 due today, 0 with new releases`.
   You only get an email when a followed artist has a release dated after you signed up.
4. Click Unsubscribe in an email to check that works too.

## Things to know

- **Spam folders.** A brand-new domain has no sending reputation. Early emails may land in spam.
  Ask your first few subscribers to mark it "not spam".
- **Free-tier limits.** Cloudflare KV allows 1,000 writes a day, and each daily send writes once
  per person emailed. That is fine for a few hundred subscribers; past that, upgrade or batch writes.
- **If the site moves** to your own domain, add it to `ALLOWED_ORIGINS` in `wrangler.toml` and redeploy,
  or sign-ups from the new address will be refused.
- **Privacy.** The page tells people what's stored (email and followed artists). Anyone can
  unsubscribe in one click, and that deletes their record.
- **What's logged.** The send script prints counts only. The repo is public, so its logs are too;
  keep it that way if you edit the script.
