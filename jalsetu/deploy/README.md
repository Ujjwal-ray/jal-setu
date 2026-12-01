# Putting JalSetu online

How to run JalSetu on the internet at your own address, for example **https://getjalsetu.com**, with the padlock (HTTPS). It all runs on one small rented server (a *VPS*):

```
visitor ──HTTPS──► Caddy ──/api/*──► backend  (serve.py: Flask + Waitress, port 5000) ──► database file
                         └─ the rest ► website (Next.js, port 3000)
```

Everything except steps 1, 2, 3 and 7 is done by one script, `setup.sh`.

## 1. Buy the domain name

Buy it at any registrar (GoDaddy, Hostinger, Namecheap, Cloudflare and others). When this was written, `getjalsetu.com`, `jalsetuapp.com`, `myjalsetu.com` and `jalsetu.in` were free. `jalsetu.com` belongs to someone else.

## 2. Rent a server

Any VPS company works (Hostinger, DigitalOcean, AWS Lightsail, Linode and others). Choose:

- **Ubuntu 24.04**
- **2 GB memory or more.** 1 GB also works because the script adds swap space, but building the website is slow then.
- **A data centre in India** (Mumbai, Bangalore or Delhi), so the site is fast for your customers.

Note the server's **IP address** (like `203.0.113.10`) and its **root password**, or add your SSH key.

## 3. Point the domain at the server

In your registrar's **DNS** settings, add two records:

| Type | Name | Value |
|------|------|-------|
| A | `@` | your server's IP address |
| A | `www` | your server's IP address |

Delete any other `A` record for `@` or `www`, such as a "parked" page. It can take from a few minutes up to an hour to take effect. To check, run `ping getjalsetu.com` on your computer: it should show your server's IP address.

## 4. Put the latest code on GitHub

The server downloads JalSetu from GitHub (`Ujjwal-ray/jal-setu`), so everything must be committed and pushed first.

## 5. Run the setup script on the server

Connect to the server. On Windows, PowerShell has `ssh` built in:

```
ssh root@YOUR-SERVER-IP
```

Then, on the server, download the script and run it with your domain:

```
curl -fsSL https://raw.githubusercontent.com/Ujjwal-ray/jal-setu/main/jalsetu/deploy/setup.sh -o setup.sh
sudo bash setup.sh getjalsetu.com
```

It takes about 5–10 minutes. It installs everything, builds the website, and starts three services: `jalsetu-backend`, `jalsetu-frontend` and `caddy`. It also turns on a firewall and a daily database backup. Running it again is safe.

## 6. Create your admin account

```
sudo jalsetu-flask create-admin jalsetu075@gmail.com
```

It asks for the password twice. The live database starts empty: no demo shops, no demo accounts, and no `admin` / `admin123`.

## 7. Turn on email codes

JalSetu emails a 6-digit code when someone signs up or forgets their password. Until you do this, codes only go to the server's log, so **nobody can sign up by themselves**.

First, get an **App password** for the Gmail account that will send the codes (for example `jalsetu075@gmail.com`):

1. Sign in to that Gmail account and open **myaccount.google.com → Security**.
2. Turn on **2-Step Verification** if it isn't on yet. Google requires it for App passwords.
3. Search for **App passwords** in the settings, create one named `JalSetu`, and copy the 16 letters Google shows. You see them only once. This is not the account's normal password.

Then, on the server:

```
sudo nano /etc/jalsetu/jalsetu.env
```

Change these lines (no spaces in the App password):

```
JALSETU_MAIL=smtp
SMTP_USER=jalsetu075@gmail.com
SMTP_PASSWORD=abcdefghijklmnop
MAIL_FROM=JalSetu <jalsetu075@gmail.com>
```

Save with Ctrl+O, Enter, then Ctrl+X. Then:

```
sudo systemctl restart jalsetu-backend
```

Good to know:

- **Gmail sends about 500 emails a day.** JalSetu stops at 200 code emails a day (`JALSETU_EMAIL_DAILY_LIMIT`). That's plenty to start; if you outgrow it, any email service with SMTP works by changing `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` and `SMTP_PASSWORD`.
- **Some VPS companies block sending email from new servers** (DigitalOcean does, for example). Before renting, check that the company allows outgoing connections on port 587, or ask their support to open it.
- If someone says no code arrived, ask them to look in their **Spam** folder first.

## 8. Check it

Open **https://getjalsetu.com**. The first time, the HTTPS certificate can take a minute or two. Then:

- Sign in with your admin email.
- Open **Server health**. *Email codes* should say *Sent from …*. *Limits per internet address* shouldn't be listed as off.
- Sign up as a customer with your own phone number and email address. The code should arrive by email.

## Updating the live site later

After new work is pushed to GitHub:

```
sudo bash /opt/jalsetu/app/jalsetu/deploy/update.sh
```

It backs up the database, gets the new code, rebuilds, and restarts.

## Backups

Every day the server saves a copy of the database in `/var/backups/jalsetu/` and keeps 14 days of copies. A copy on the server is lost if the server is lost, so now and then download one to your own computer:

```
scp root@YOUR-SERVER-IP:/var/backups/jalsetu/jalsetu-2026-12-01.db .
```

Many VPS companies also offer automatic snapshots of the whole server for a small fee. Worth turning on.

## When something's wrong

| See | Command |
|-----|---------|
| Are the services running? | `sudo systemctl status jalsetu-backend jalsetu-frontend caddy` |
| The backend's latest messages (errors; the codes while email is `console`) | `sudo journalctl -u jalsetu-backend -n 50` |
| The website's latest messages | `sudo journalctl -u jalsetu-frontend -n 50` |
| HTTPS / certificate problems | `sudo journalctl -u caddy -n 50` |
| Restart everything | `sudo systemctl restart jalsetu-backend jalsetu-frontend caddy` |

## Where things are on the server

| What | Where |
|------|-------|
| Code (from GitHub) | `/opt/jalsetu/app` |
| Settings and secrets (never in git) | `/etc/jalsetu/jalsetu.env` |
| Database | `/var/lib/jalsetu/jalsetu.db` |
| Daily backups | `/var/backups/jalsetu/` |
| Caddy settings (made from `deploy/Caddyfile`) | `/etc/caddy/Caddyfile` |
