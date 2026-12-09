# Kvitlech Online

An online multiplayer Kvitlech card game. Everyone plays on their own phone or computer and joins with a link or a 5-letter table code. Nobody needs an account. It uses play chips only.

## Put it online for free (about 10 minutes)

You need two free accounts: **GitHub** (stores the files) and **Render** (runs the game). Neither one asks for a credit card.

1. **Unzip** `kvitlech-online.zip` on your computer. You get a folder with `server.js`, `package.json`, `README.md` and a `public` folder.
2. **Make a GitHub account** at https://github.com/signup.
3. **Make a new repository:** click **+** at the top right, then **New repository**. Name it `kvitlech`, leave it **Public**, and click **Create repository**.
4. **Upload the files:** on the new page, click the link **uploading an existing file**. Drag in *everything inside* the unzipped folder (`server.js`, `package.json`, `README.md` and the whole `public` folder). Click **Commit changes**.
   - Check that you can see `public/index.html` in the list afterwards. If the `public` folder is missing, drag it in again.
5. **Make a Render account** at https://render.com and choose **Sign in with GitHub**.
6. **Create the game server:** in Render, click **New +** → **Web Service**. Choose your `kvitlech` repository (allow Render to see it if it asks).
7. **Fill in the settings:**
   - Language / Runtime: **Node**
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: **Free**

   Then click **Create Web Service** (or **Deploy**).
8. **Wait 2–3 minutes** until it says **Live**. Your game's address is shown at the top, for example `https://kvitlech-abcd.onrender.com`.
9. **Play:** open the address, type your name and tap **Create a new table**. Tap **Invite friends** to send the link, or tell friends the address and the table code.

### Good to know about the free plan
- When nobody has used the game for 15 minutes, Render puts it to sleep. The next visit wakes it up, and that **first load can take about a minute**. After that it's fast.
- While anyone has the game open, it stays awake.
- Tables live in the server's memory. If the server sleeps or restarts, open tables are gone and you just create a new one.
- If you want it always awake, Render's paid plan removes the sleep.

### Changing the game later
Edit or re-upload a file on GitHub (open the file and click the pencil, or **Add file → Upload files**). Render picks up the change and redeploys by itself in a couple of minutes.

## Try it on your own computer first (optional)
1. Install Node.js (version 18 or newer) from https://nodejs.org.
2. Open a terminal in the unzipped folder and run `npm start`.
3. Open http://localhost:3000. Open it in a second browser (or a private window) to play against yourself.

## How the rules are set up
- 24 cards: two each of 1–12. The 2s and 11s are framed.
- The host picks the first banker (or leaves it random) and can make anyone the banker between rounds. The banker chooses how many chips go into the bank.
- Everyone is dealt one secret card. Every card stays secret. Players see others' cards only when a hand ends early (over 21, exactly 21, natural) and when the round is over.
- Players take turns starting at the banker's right. You bet, then before each new card you keep or change the bet within the table rules. You can stop at any time, or sit out the round before betting.
- **Table rules (host only, tap ⚙ Rules between rounds):** starting chips, max bet per player, raising before a new card (any amount / up to N chips / not allowed), lowering before a new card (not allowed / up to N chips / any amount), and taking more chips (any amount any time / only when out / not allowed).
- All open bets together can never exceed the bank. The game shows the most you can bet.
- Over 21 loses at once. Exactly 21 is paid at once. A 12 counts as 12, 10 or 9, and the game always uses the best value.
- Two framed cards (2s/11s) or two 12s as your first two cards win at once.
- Elvaroon: if you're at 11 and draw an 11, the game asks whether to keep it or reject it and take the next card.
- The banker plays last and stops whenever they like. Ties go to the banker. If the banker goes over 21, every open bet wins.
- Wins are paid even money (your bet back plus the same again).
- When the bank is empty, the next player to the right becomes banker. The banker may also pass the bank on between rounds.
- Extra chips each player has taken are shown next to their name.

Choices I made where the rules didn't say: even-money payouts, the banker also wins with a natural (and then beats every open bet), and up to 8 players per table. If someone disconnects on their turn, the others can skip them after 20 seconds. The host can always skip.

## Hebrew or English

Every player picks their own language with the עברית / English button (on the home page and at the top of the table).
Players at the same table can use different languages. Hebrew text for server messages is in `messages-he.js`.

## Extras

- **Evening summary (📊):** everyone's win or loss since they sat down, hands played and best round. The host can show it to everyone.
- **Turn timer:** the host can give each turn 30–120 seconds. When time runs out the game stands for the player (or sits them out if they haven't bet), and a banker who doesn't open the bank passes it on.
- **Chat:** messages and quick emoji for the table; the latest message also shows on the player's seat.
- **Friends:** each phone keeps a hidden ID with your name. Everyone you play with is remembered on your phone; from "Invite friends" you can send an invite that pops up on their screen if they have the game open, or a WhatsApp link if not.
- **Saved rules:** the host can save rule sets by name on their own device and load them at any table.
- **Style (🎨):** each player picks a table color and card style on their own device.

## Install it like an app (free)

The game can be added to a phone or computer home screen and opens full screen like a normal app.
On the home page, tap **Add to home screen** (or **Install the app**) and follow the steps.

- `public/manifest.webmanifest` tells phones the game's name, colors and icon.
- `public/sw.js` keeps a copy of the game page on the device, so the app opens instantly.
  If the free server is asleep, a "Waking up the game server…" bar shows until it answers.
- `public/icon-*.png`, `apple-touch-icon.png` and `favicon-32.png` are the gold-chip icons.

To keep the free server from sleeping at all, set up a free pinger (for example cron-job.org)
that opens `https://YOUR-APP.onrender.com/ping` every 10 minutes.
