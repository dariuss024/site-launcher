# Launch

Type a web address, press **Launch** or **Embed**, and the site opens in a clean window inside the page.
This folder is the finished, deploy-ready build (the browser scripts are obfuscated). Nothing to install or build.

## Put it online on Vercel (about 5 minutes)

You need a free GitHub account and a free Vercel account.

1. **Upload to GitHub.** Create a new **private** repository. Click **uploading an existing file**, open this
   folder (`launch-site`) on your computer, select everything *inside* it and drag it in. Do not drag the
   folder itself. You should then see `server.js`, `api`, `ui`, `lib` and `vercel.json` at the top level.
   Click **Commit changes**.
2. **Connect to Vercel.** In Vercel choose **Add New, Project**, pick the repo and leave the build settings alone.
3. **Set your password before deploying.** Open **Environment Variables**, add `PASSWORD` with the password
   you want, and click **Add**.
4. **Deploy.** Wait about a minute, open the link, and enter the password.

To update later, upload the new files to the same repo (**Add file, Upload files**). Vercel redeploys itself.
To change the password, edit `PASSWORD` in **Settings, Environment Variables** and redeploy. Everyone using the old one is signed out.

### Giving each person their own password

Put several passwords in `PASSWORD`, separated by commas:

    PASSWORD=your-own-password,anna-pass,ben-pass

Each one works on its own. To remove someone, delete their password from the list and redeploy: they are signed out and everyone else stays signed in. Passwords cannot contain a comma. (Vercel cannot store new passwords by itself, so the list lives in this setting.)

## Settings (environment variables)

| Name | What it does | Needed? |
|---|---|---|
| `PASSWORD` | The entry password, or several separated by commas (`one,two,three`). Without it the site answers "Not configured". | Yes (Vercel) |
| `CROSS_SITE_COOKIES` | Set to `1` if you open the site inside another page (OneCompiler, the standalone file). | Only for that |
| `MAX_RESPONSE_MB` | Usage safeguard: the biggest file the server will carry (video, downloads, uploads). Default 75. `0` turns it off. | No |
| `ROUTE_SECRET` | A long random phrase used to encrypt site addresses. Defaults to the first password in `PASSWORD`. | No |
| `ALLOW_AUTOMATION` | Set to `1` to let headless or automated browsers in (testing only). | No |

There are no usernames: the sign-in screen is one box labeled **Entry password**. A sign-in lasts only until the browser is closed, so opening the site again asks for the password again. **Log out** (bottom-left of the URL page) ends it and also clears the cookies of the sites you opened.

## Using it

- **Launch** loads the site through your server. It works for most ordinary sites. **Embed** loads the site
  straight from your browser, no server, which helps with sites that check for bots.
- **Back** returns to the address box. The button next to it switches to fullscreen.
- **Fullscreen** fills the browser tab and shows one small white button at the top left to leave it (move the
  mouse to the top-left corner if it has faded). If the site is running inside another page, such as an online
  compiler, fullscreen uses your whole screen instead. Esc leaves it. If that page does not allow fullscreen,
  it just fills the frame.
- **Skip** on the sign-in screen opens a page with only Embed, which needs no password and sends nothing through your server. A site opened with Launch closes after 10 minutes without any mouse, key, touch or scroll (a playing video counts as activity). Embed never closes by itself. On the Embed-only page, a small **Sign in** link at the bottom left takes you to the password screen. At the top of the Sites page, **Export** copies your saved sites as plain text (one per line, in order) and **Import** reads that text back, so you can move your cards to another browser or device. A small round **i** button at the bottom right of the URL page explains the site in a few sentences.
- The address you type is never saved, and the window's top bar never shows it. The **Sites** page keeps your saved websites and recently visited sites in this browser only (never on the server); remove any card with its x. The bookmark in the window's top bar (next to fullscreen) saves the site you opened. Press **Edit** (top right of that page) to rename or change a card with the pencil and drag cards into a new order with the handle.

## Using it inside OneCompiler (or the standalone file)

1. Set `CROSS_SITE_COOKIES` to `1` in Vercel and redeploy.
2. Paste `extras/onecompiler-snippet.html` into the HTML editor, set the `SITE` line to your address, and run it.
3. Type the password in the box. Use Chrome or Edge in a normal window: Safari, private windows and
   "block third-party cookies" stop the sign-in cookie from being saved, and you will see the sign-in screen again.

With `CROSS_SITE_COOKIES` on, other websites can also send your signed-in browser's cookie to your site.
That is a small risk for a private site shared with a few friends. It is off by default and only applies over https.

## What it hides, and what it does not

- **Addresses are encrypted.** The site you open appears only as an encrypted token in the frame address, the
  Network tab, history, Referer headers, the "which site" cookie and your logs. The key comes from your password.
  Not hidden: the path and query after the token, the address you type and send on Launch, the site's own page
  content, and Embed mode (which loads the real address directly). Changing the password changes every token.
- **AI agents and crawlers are turned away, best effort.** `robots.txt` and `noai` headers, a 403 for visitors whose
  User-Agent says they are an AI crawler or browser automation (OpenClaw, GPTBot, ClaudeBot, HeadlessChrome and
  others), and a blank page when the browser reports it is automated. An agent that drives your own normal browser,
  or a program that reads your screen, looks like you and cannot be blocked by any web page. If one runs on your
  computer, do not stay signed in and do not let the browser save the password.
- This is obfuscation and best effort, not security or privacy. Your host, your network and the sites you open still see
  what they normally do. The browser scripts are scrambled to make casual reading harder, not impossible.

## Limits

Heavy single-page apps, Google, YouTube and many social or login pages often break. Sites that check for bots
usually cannot pass through Launch (try Embed). Free Vercel plans have request and time limits.

## If something looks wrong

- **"Not configured":** `PASSWORD` is missing. Add it and redeploy.
- **Blank page or 404 after deploying:** the files went into an extra folder. Re-upload what is *inside* `launch-site`.
- **Sign-in screen keeps coming back (in OneCompiler or the standalone file):** see the cookie notes above.
- **"Wrong password":** check for spaces or a different value in `PASSWORD`, then redeploy.

## Run it on your own computer

With Node 18 or newer installed: open a terminal in this folder and run `node server.js`, then open
http://localhost:3000. Set `PASSWORD` first if you want one. There is nothing to install.

## Usage safeguard

Free hosting plans have a monthly limit on data and server time. To keep one big file from using it up, Launch refuses anything larger than 75 MB (change it with `MAX_RESPONSE_MB`): a video, a big download or a big upload. A video is stopped even when the site sends it in small pieces, because the full size is checked. When it happens you see "Too large for the server" with a **Try Embed instead** button, and Embed loads the site straight from your browser without using the server at all.

## Why some sites will not load through Launch

Launch works by fetching the site from your server and rewriting it. It does better with each version, but some things cannot work this way:

- **Bot protection (Cloudflare, Akamai and similar).** These check who is connecting, and a hosting provider's server looks like a bot. Nothing in this app can get past that. The notice "This site doesn't seem to launch" appears when a page looks blocked or stays empty. Use **Embed** instead.
- **Live connections (WebSockets).** Chat, live games and some dashboards need them, and Vercel does not support them.
- **Copy-protected video (Netflix and the like), and "Sign in with Google/Apple/Microsoft".** These need the real address of the site.
- **Pages that refuse to run inside another page** (they check whether they are in a frame).
- **Very slow sites.** A request is allowed up to 25 seconds to start answering, and the whole thing up to 60 seconds on Vercel.

What Launch already handles: links, forms, scripts, styles, fonts, cookies and logins, redirects, scripts that load other scripts, web workers, live updates (server-sent events), pages inside pages, and addresses built by the site's own code. A dropped connection on a page load is tried once more. Each site gets its own storage, so two sites cannot read each other's saved data or this app's saved sites. A site's service worker is refused, because it would take over the whole app.

## Reliability notes

- Plain page, image, script and API loads (GET) are retried up to twice if the connection drops or the site answers 502/503/504. Uploads and form posts are never repeated.
- The server waits up to 40 seconds for a site to start answering, and reuses connections to sites.
- WebSockets (live chat, real-time widgets) are carried through the server when it runs as a normal Node server. On Vercel they cannot be, so the page's own connection is left as it was.
