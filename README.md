# 🎤 Party Karaoke

Guests scan a QR code on your TV or iPad, search for songs on their phones and add them to a shared queue. The big screen plays each song's YouTube video in order and shows who's up next.

## 🚀 Go live in 3 minutes (free, no computer needed at the party)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/garygaryzhang/party-karaoke)

1. Click the button above and sign in to Render (you can use your GitHub account).
2. It asks for `YOUTUBE_API_KEY`. You can leave it blank for now (see *More reliable search* below). Click **Deploy**.
3. When it's finished, your site is at something like `https://party-karaoke-xxxx.onrender.com`.
4. In Render, open the service → **Environment** and copy the value of `ADMIN_TOKEN` (it's your host key).
5. On the **TV / iPad**, open `https://YOUR-SITE.onrender.com/?admin=YOUR_ADMIN_TOKEN` and tap **Tap to start**. The key is remembered on that device.
6. Guests scan the QR code. Open `https://YOUR-SITE.onrender.com/join?admin=YOUR_ADMIN_TOKEN` on your own phone for the host remote.

Notes on the free plan: the site goes to sleep after ~15 minutes with nobody using it, and the first visit after that takes ~1 minute to wake it up. Open it a few minutes before the party. A restart also clears the queue.

---

## Or run it at home on your Wi-Fi

### What you need
- **A computer** (Mac, Windows or Linux) on the same Wi-Fi as the TV/iPad and guests. It runs the small server. An iPad or a TV can't run the server itself, but it can show the main screen.
- **Node.js 18 or newer**: get it from https://nodejs.org (the "LTS" download).

### Start it
```bash
cd karaoke
npm install        # first time only
npm start
```
It prints three links:

| Link | Open it on |
|---|---|
| `http://192.168.x.x:3000/` | **The TV or iPad** (the main screen). Tap **Tap to start** once. |
| `http://192.168.x.x:3000/join` | Guests reach this by scanning the QR code. You don't need to share it. |
| `http://…/join?admin=XXXX` | **Your phone.** It's a remote with pause/skip/remove for any song. Keep it private. |

## How it works
- **Guests** enter their name, search ("karaoke" is added to the search by default so they get lyric videos) and tap **+**. They can see the queue and their place in it. They can remove their own songs, and skip or pause while it's their turn.
- **Main screen** shows the video, a "Now singing" card, the **Up next** list and a small QR code. Between songs it shows a 6-second **"Up next: NAME"** card so the next singer can grab the mic.
- **Fair rotation** (on by default): nobody sings a second song until everyone in line has had a turn. You can turn it off in the host remote.
- If a video's owner doesn't allow it to play outside YouTube, it's **skipped automatically**.
- The queue is saved to `state.json`, so restarting the server doesn't lose it.

**Main screen shortcuts** (keyboard or some TV remotes): Space = pause, N = skip, L = hide/show list, F = fullscreen. On a touch screen, tap the video to show the buttons.

## Tips for TV / iPad
- **iPad:** open the main-screen link in Safari → Share → *Add to Home Screen* for a full-screen app. Turn off Auto-Lock (Settings → Display) or plug it in.
- **TV:** use the TV's web browser, or better, a laptop / Chromecast / Fire TV / Apple TV (AirPlay the iPad) connected to the TV.
- Browsers need **one tap** before they'll play sound. That's what *Tap to start* is for. If a video ever doesn't start by itself, a big ▶ button appears.
- Guests' phones must be on **the same Wi-Fi** as the computer.

## More reliable search (optional, free)
Out of the box, search works without any setup by reading YouTube's normal search page. That can occasionally break if YouTube changes its site. For rock-solid search, get a free YouTube Data API key (Google Cloud Console → enable "YouTube Data API v3" → Credentials → API key), then start with:
```bash
YOUTUBE_API_KEY=your_key npm start          # Mac/Linux
set YOUTUBE_API_KEY=your_key && npm start   # Windows
```
On Render, add it under the service's **Environment** tab. The free allowance covers about 100 searches a day. Search without a key is more likely to get blocked when hosted online, so a key is recommended there. With a key, only videos that are allowed to play outside YouTube are shown.

Guests can also always **paste a YouTube link** into the search box.

## Settings
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | Port to run on |
| `YOUTUBE_API_KEY` | none | Use the official YouTube search |
| `PUBLIC_URL` | auto-detected | Address put in the QR code (set this if you host it online, e.g. `https://my-karaoke.onrender.com`) |
| `ADMIN_TOKEN` | random each start | Host key for your remote link. When set, the main screen also needs it (`/?admin=KEY`) |

## Other hosts
It runs on any Node host (Railway, Fly.io…): start command `npm start`, set `ADMIN_TOKEN` to a secret, and set `PUBLIC_URL` to the site's address.
