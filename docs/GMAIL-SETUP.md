# Connect Gmail (one time, about 5 minutes)

The easy way: open **http://127.0.0.1:8787/settings#gmail**. It has these same steps with direct links. It takes the client file for you and shows a check mark for each step. This page is the same guide in long form.

Job Agent sends recruiter emails **as your job-search Gmail** (`candidate.email` in
`config/targeting.json`) through the
Gmail API and watches that inbox for replies and bounces. Google needs an
OAuth "client" for that, created in your own Google Cloud project. You create
it, and it never leaves this Mac.

Permissions requested:
- `gmail.send`: send email.
- `gmail.readonly`: see replies and bounces. It only reads headers of new mail.

## 1. Create the project and turn on Gmail
1. Open https://console.cloud.google.com/ signed in as that Gmail address.
2. Project picker (top left) → **New project** → name it `Job Agent` → Create. Make sure it's selected.
3. **APIs & Services → Library** → search **Gmail API** → **Enable**.

## 2. The consent screen
4. **APIs & Services → OAuth consent screen** (also called **Google Auth Platform**) → **Get started**.
   - App name: `Job Agent`. User support email: your address.
   - Audience: **External**. Contact email: your address. Agree → Create.
5. **Audience** → *Test users* → **Add users** → your address → Save.
6. Still on **Audience**: press **Publish app** → Confirm (status becomes *In production*).
   - Why: while an app is in *Testing*, Google signs it out every **7 days**.
   - Publishing doesn't make anything public and needs no review for your own use. Google will just show an "unverified app" warning when you connect (step 9).
   - If you'd rather stay in Testing, it works too; reconnect once a week.

## 3. The client file
7. **Clients** (or *Credentials → Create credentials → OAuth client ID*) → **Create client**.
   - Application type: **Desktop app**. Name: `Job Agent on my Mac`. Create.
8. Click **Download JSON**, then upload that file on the **Settings page** (Gmail → step 1).
   - It checks that the file is a Desktop-app client and saves it as `data/gmail-oauth-client.json` (chmod 600).
   - Or do it by hand: save the file as `job-agent/data/gmail-oauth-client.json`, then run `chmod 600 data/gmail-oauth-client.json`.

## 4. Connect
9. With the server running (`npm start` in `job-agent`), click **Connect Gmail ↗** on the Settings page or in the side panel, or open http://127.0.0.1:8787/oauth/google/start
   - Pick the address in `candidate.email`. Any other account is refused.
   - "Google hasn't verified this app": **Advanced → Go to Job Agent (unsafe)**. It's your own app.
   - Tick **both** permissions → Continue. You'll see "✅ Gmail connected".
10. The panel shows `✓ <your address>`. Sending starts in **Review**: nothing goes out until you approve it.

## First send, recommended
- Draft one email, press **Send test to me**, and read it in your own inbox, including the attached résumé.
- Then approve a few real ones. Approved emails go out on weekdays 8am–5pm PT, 3–8 minutes apart, at most 20 a day.

## Where things live
| File | What |
|---|---|
| `data/gmail-oauth-client.json` | the client you downloaded (yours to keep private) |
| `data/gmail-token.json` | the sign-in token, written by Job Agent, `chmod 600` |
| `config/targeting.json` → `mail` | cap, hours, spacing, cooldown, Auto rules, signature, pitch, exclude list. Edit them on the Settings page. |

**To disconnect:** press **Disconnect Gmail** on the Settings page, which deletes `data/gmail-token.json`. To revoke the access on Google's side too, remove *Job Agent* at https://myaccount.google.com/permissions.

## Troubleshooting
- **"No refresh token"**: remove Job Agent at myaccount.google.com/permissions, then connect again.
- **"access_denied" / "app is blocked"**: your address isn't a test user (step 5), or the app is still in Testing and the 7 days ran out. Re-publish (step 6) and reconnect.
- **The panel says "Gmail sign-in expired or was revoked"**: sending paused itself. Connect again, then press **Resume sending**.
