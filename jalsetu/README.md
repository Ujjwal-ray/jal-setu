# JalSetu prototype

Flask + SQLite backend (`app.py`) with a Next.js frontend (`frontend/`).
The Next.js app proxies every `/api/*` call to Flask, so the browser only talks to one origin.

## Run it (two terminals)

    # 1 — backend (port 5000)
    pip install -r requirements.txt
    python app.py

    # 2 — frontend (port 3000)
    cd frontend
    npm install
    npm run dev          # open http://localhost:3000

Point the frontend at a backend somewhere else with `JALSETU_API=http://host:port npm run dev`.

**Putting it online** at your own domain with HTTPS: see [deploy/README.md](deploy/README.md). There, the backend runs with `python serve.py` (Waitress, made for real visitors) instead of `python app.py` (Flask's development server).

Demo logins: customer 9000000001 / demo123 | supplier 9000000100 / supplier123. The demo **admin** signs in as `admin` with a random password, printed once in the backend terminal when the database is first created. To choose it yourself, set `JALSETU_ADMIN_PASSWORD` before that first start. Delete `jalsetu.db` to reset seed data.

The old demo admin password `admin123` no longer signs in: it is in this code for anyone to read. If your database still has it, set a new one with `python -m flask --app app reset-password admin`.

**Before going online:** start with a new database and `JALSETU_SEED=0` (no demo shops or accounts, whose passwords are written here), then add your admin with `python -m flask --app app create-admin LOGIN`.

## Email codes: sign-up and forgotten passwords

People sign in with their **phone number** and password. When they sign up they also give an **email address**, and JalSetu emails a 6-digit code there (`backend/mail.py`); no SMS is sent. A code is valid for 15 minutes and allows 5 wrong tries. Each phone number, and each email address, can be sent 3 codes per hour and 6 per day, for each purpose.

The code proves the person can read that inbox. It doesn't prove the phone number is theirs, so someone could sign up with a number that isn't theirs (the supplier will find out when they call it).

For a forgotten password, a code asked for on one of the account's *known devices* (a browser it signed in on before) counts only against that device. A stranger who types someone's number therefore can't use up the owner's codes. Their requests also can't cancel the code the owner was just sent, and that code only works on the owner's device, so nobody else can guess at it. The person only sees the email address half hidden (`ja•••@gmail.com`).

By default (`JALSETU_MAIL=console`) nothing is emailed: codes are printed in the terminal running `python app.py`, which is fine on your own computer.

To email real codes, connect an email account over SMTP. With Gmail (for example `jalsetu075@gmail.com`):

1. Turn on **2-Step Verification** for the account (myaccount.google.com → Security).
2. Create an **App password** there (search for "App passwords") and copy the 16 letters. It isn't the account's normal password.
3. Start the backend with `JALSETU_MAIL=smtp`, `SMTP_USER=jalsetu075@gmail.com` and `SMTP_PASSWORD=<the 16 letters>`. Optionally `MAIL_FROM="JalSetu <jalsetu075@gmail.com>"` for the sender's name. `SMTP_HOST` and `SMTP_PORT` default to Gmail's (`smtp.gmail.com`, `587`); change them for any other email service.

*Admin → Server health* shows whether emails are going out and which setting is missing. If an email can't be sent, the person sees "We couldn't email you a code just now", the reason goes to the server log, and the failed try doesn't count toward their 3 codes an hour. Once real emails go out, codes are no longer written to the log.

- **Sign-up:** *Create an account* emails a code; the account is created only once the code is entered, together with the password chosen at the start. To let people sign up without a code (for example, when the site is online before an email account is connected), set `JALSETU_VERIFY_EMAILS=0`.
- **Forgotten password, self-service:** Sign in → *Forgot password?* → type the phone number → a code goes to the account's email address.
- **Forgotten password, admin help:** someone who can't get the email calls JalSetu. That includes accounts made before codes were emailed, which have no email address. After checking it's them, an admin opens *Password help* on `/admin`, creates a code and reads it out. They enter it under *Forgot password? → I already have a code*.
- **Admins:** `flask --app app reset-password LOGIN` on the server.

Setting a new password signs the account out on every other device. At most `JALSETU_EMAIL_DAILY_LIMIT` code emails (default 200) go out in any 24 hours. Gmail itself stops at about 500 a day, so this keeps someone flooding the forms from using up the account.

## Payments

- **Prices:** every shop sets its own price for a 20 L jar when it signs up, and can change it later in its listing. Each order keeps the price it was placed at.
- **JalSetu's commission:** ₹5 a jar (`JALSETU_FEE_PER_JAR`), added to the customer's bill. For example, 2 jars at ₹40 + ₹10 delivery = ₹90 for the shop + ₹10 commission = ₹100.
- **When:** after the jars arrive, the customer ticks *I've received my jars* on *My requests*, then pays.
- **UPI to the seller:** each seller adds their UPI ID and a picture of their UPI QR code under *Payment details*. A shop can't be verified without them. Customers see the QR code, plus a button that opens their UPI app with the amount filled in, **only while the shop is open**. The money goes straight to the seller, who taps *UPI received*.
- **Cash:** the seller taps *Cash received*.
- **Paying only once:** after paying the shop directly, the customer taps *I paid in cash*, or *I've paid* under the QR code. Until the shop confirms, the customer isn't offered another way to pay that order (no QR, no *Pay online*), so they can't pay twice by mistake; *I haven't paid yet* undoes a wrong tap. The seller sees "customer says they paid" and taps *Cash received* / *UPI received*, or *Not received* if the money didn't arrive. The customer is then told to check and pay again, and an admin gets a payment report on the order. *Pay online* also asks the customer to confirm they haven't already paid the shop.
- **Commission on direct payments:** on cash and UPI-to-seller orders the seller keeps everything, so they owe JalSetu the commission. *Admin → Payments* shows what each seller owes; record it there when they pay.
- **Sellers can't skip the commission by not tapping:** a delivered order that isn't paid online within 2 days counts as paid to the seller directly, so its commission is owed even if they never tap *Cash received*. Online payment for it closes then, so it can't be paid twice. If the customer really didn't pay, the seller reports a problem and an admin lets the commission off with *Record payment* and a note. *Admin → Payments* also flags orders a seller accepted or sent out over 2 days ago and never finished, so the admin can call those customers.
- **Razorpay (optional):** with `JALSETU_PAYMENTS=razorpay` and the `RAZORPAY_*` keys, customers can also *Pay online*. Razorpay splits each payment: the seller's share goes to their Razorpay linked account (set on *Admin → Payments*), the commission stays with JalSetu, and commission a seller owes is kept back from it. Use `JALSETU_PAYMENTS=demo` to try this with a pretend payment; it's off by default.

## Changes after verification

When an admin verifies a shop, JalSetu keeps a copy of what they checked: the shop's name, address, map pin and contact phone, and the seller's UPI ID and QR code (`backend/rechecks.py`). If the seller later changes any of these, the shop is hidden from customers again, with its UPI QR code, until an admin checks it and presses *Verify* again. The seller is asked to confirm before saving such a change, and both the seller's dashboard and *Admin → Verification* list what changed.

- Small corrections don't count: the pin may move up to 200 m from where it was checked, and capitals, spaces and punctuation in the name and address are ignored. Distances are always measured from the checked copy, so many small moves can't add up to a big one.
- A pin moved further means the earlier visit was to another place: the admin must visit the shop again before it can be verified.
- Price, delivery charge, stock and delivery areas can be changed freely. The contact number is checked too, because customers call it, and someone with a stolen password could put their own there.

## Shop visits

After a seller registers, a JalSetu admin visits the shop in person before verifying it. Under *Verification → Record visit* the admin answers three questions: was the shop at its address, did the water pass, and is it a wholesaler. They can also add a TDS meter reading, notes, and up to 3 photos as proof of the visit.

- A shop can be verified only when its owner's Aadhaar is approved **and** its latest visit passed (the shop was found and the water passed).
- Customers see the result on the shop's certificate ("Inspected · 27 Nov 2026 · water OK, TDS 80 ppm") and in the shop's details. Wholesalers get a *Wholesaler* badge. The admin's notes and photos stay with admins.
- If a later visit fails, a verified shop is hidden from customers at once, until a new visit passes.
- Shops verified before visits existed stay visible. Once unverified, they need a passed visit to be verified again.

## Opening and closing the shop

Every day a supplier opens their shop from the dashboard when work starts and closes it when they finish. Both times they type their password again and say whether they have jars in stock. That answer becomes the stock customers see.

- Customers still see a closed shop, marked *Closed now*, but they can't send it a request (the server refuses too). Open shops are listed first.
- **Usual closing time:** a supplier can set one in their listing (optional, for example 9:00 pm; between 6:00 am and 11:59 pm, because every shop closes at midnight anyway). Customers see "closes 9:00 pm" on an open shop, and the shop closes by itself then, if it opened before that time. That holds even when nobody uses the site between 9 pm and midnight: the shop still counts as closed at 9 pm, not as left open.
- A shop that is still open at midnight (India time) closes by itself. The supplier is told the next morning, and the admin's *Suppliers* tab shows how many nights each shop was left open in the last week, next to today's opening and closing times.
- **Requests nobody answered:** whenever a shop closes (by the supplier, at its closing time, or at midnight), requests it hadn't accepted yet are turned down, so those customers can order from another shop instead of waiting all night. The supplier is warned before closing if any are waiting. Accepted and on-the-way orders are left alone.
- A wrong password here counts like one at sign-in. On the supplier's own known device it counts only there, so a stranger guessing their password elsewhere can't stop them opening the shop.
- Only verified shops can open. During the day, a supplier who runs out can still change *Stock* in their listing.
- To try it locally, sign in as a demo supplier (for example `9000000100` / `supplier123`) and press *Open shop*. Until then, every demo shop shows as closed.

## Server health

- **`/api/health`** answers `{"ok": true}` when the backend and its database work, and `503 {"ok": false}` when they don't. Called through the website (`https://your-site/api/health`), it checks the Next.js server, Flask and the database in one go.
- **Admin → Server health** lists the database, disk space, crashed requests (kept 7 days, without request bodies), the email budget, and risky settings such as the demo admin password or debug mode. While the dashboard is open, a red bar appears if the server stops answering, and an orange bar if a check says *Fix now*.
- **Alerts when nobody is watching:** once the site is online, add an HTTP monitor in an uptime service (for example UptimeRobot or Better Stack) for `https://your-site/api/health`. Have it alert you by SMS or e-mail when the address doesn't answer 200. A stopped server can't send its own alert, so this has to come from outside.

## Supplier Aadhaar check

Before an admin can verify a shop, its owner sends a picture of a **masked Aadhaar** (the version from the myAadhaar website that shows only the last 4 digits) from the supplier dashboard. The admin checks it under *Verification → Check Aadhaar*, then approves or rejects it with a reason the supplier sees. The admin can verify the shop only after approving the Aadhaar.

- The full 12-digit Aadhaar number is never asked for or stored. The picture stays in the database only until the admin decides; after that, only the name and last 4 digits are kept.
- The supplier must tick a consent box before sending. The browser shrinks the photo to about 1600 pixels, which also removes hidden details such as where it was taken. The server accepts JPG, PNG or WebP up to 2 MB.
- Shops verified before this check existed stay visible. If an admin unverifies one, it needs an approved Aadhaar to be verified again.
- An admin compares the picture by eye; it isn't checked against UIDAI. Before going live, check the current UIDAI rules and the Digital Personal Data Protection Act for collecting Aadhaar details.

## Limits on repeated tries

These counts are kept in the database, so restarting the server doesn't reset them.

**A stranger can't lock someone out.** Each browser keeps its own random ID, sent with every request. Once someone signs in on a browser (with their password, or an emailed code), JalSetu remembers it as a *known device* for that account for 180 days; only a hash of the ID is stored. Wrong passwords typed on a known device count only against that device. Everyone else's wrong passwords share one count per account. So someone guessing a seller's password, whose number is public on the site, can pause sign-ins from new browsers, but the seller's own phone keeps working, including opening the shop. On a new phone during such a pause, *Forgot password?* still works.

| What | Limit |
|------|-------|
| Wrong passwords for one account, from browsers it never signed in on | 5 in 5 minutes, then signing in from such browsers pauses |
| Wrong passwords for one account, on a browser it signed in on before | 5 in 5 minutes, then only that browser pauses |
| Wrong passwords from one internet address, for any accounts | 20 in 15 minutes |
| Delivery requests from one customer to one shop, still waiting, accepted or on the way | 3 at a time |
| The same, across all shops | 5 at a time |
| Delivery requests from one customer in all (cancelled and rejected ones too) | 20 per 24 hours |
| Sign-ups from one internet address | 10 per hour |
| Forgot-password texts from one internet address | 10 per hour |

For delivery requests, only those from the last 24 hours count, so a request a seller never finished can't block a customer for good. Requests sent at the same moment are counted one after another, so a script can't slip extra ones past the limits.

The limits per internet address need the visitor's real address. Through the Next.js server every request reaches Flask from `127.0.0.1`, so in the local setup those three limits are off (the server logs a warning once). In production, put a proxy that adds an `X-Forwarded-For` header (nginx, Caddy, a load balancer) in front of the site, and set `JALSETU_PROXIES` to the number of such proxies, usually `1`. Don't set it without such a proxy: visitors could then write any address they like into that header.

## Pages

| Route        | Who        | What |
|--------------|------------|------|
| `/`          | everyone   | Hero, quick delivery request (underwater form), nearby-supplier slider + map with filters, how it works, delivery types, verification certificates |
| `/requests`  | signed in  | Your requests with a status tracker; cancel a pending one, rate after delivery |
| `/supplier`  | suppliers  | Edit listing (price, delivery charge, stock, map pin) and move incoming requests through accepted → out for delivery → delivered |
| `/admin`     | admin      | Verify or unverify suppliers (only verified ones are shown to customers), resolve problem reports, create password-reset codes |

## Artwork

Every background and illustration in `frontend/public/img/` is generated by scripts. No third-party images are used.

    python tools/make_art.py    # hero.jpg, snow.jpg, underwater.jpg, wave.png (procedural 3-D terrain, water)
    python tools/make_svg.py    # jar, water cooler, delivery van, six "how it works" scenes

Needs `numpy` and `Pillow` for `make_art.py`.

`static/index.html` is the earlier single-file prototype UI; Flask still serves it at http://localhost:5000.
