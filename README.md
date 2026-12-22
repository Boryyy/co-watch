# co-watch

A tiny self-hosted watch party. One person shares a Chrome tab (or their whole screen), everyone else in the room watches along and talks in the chat next to it. It doesn't care which site the video is on, because you're just sharing the tab.

![co-watch room with a shared tab and chat](docs/screenshot.png)

I built it for watching stuff with a friend in another country. It runs on my own PC, sits behind a password, and gets to the internet through Tailscale. No accounts, no database, one npm dependency.

## How it works

When you share, the video tries to go straight from your browser to your friend's browser over WebRTC. That's the best case: low delay, full quality, and your server barely does anything.

Plenty of home and mobile networks block that direct connection, though. When that happens the app notices after a few seconds and quietly switches to sending the video through your own server instead. It's about a second behind and a bit softer, but it works anywhere the page itself loads. A line in the chat tells you when that happens. If the direct connection turns out to work after all, it switches back.

If the connection drops, or you restart the server, everyone reconnects on their own and your share keeps going.

## Running it

It runs on Windows, macOS and Linux. You need Node 18 or newer.

```bash
npm install
node setpassword.js "pick-something-long"
npm start
```

Open http://localhost:3000, type any name plus the password, and you'll land in a fresh room. "Copy invite link" at the top gives you the link for that room.

The password is stored as a salted scrypt hash in `auth.json`. To change it, run `setpassword.js` again and restart. Everyone has to sign in again after that.

## Getting it online

Browsers only allow screen sharing over HTTPS, so you need some kind of HTTPS tunnel. Tailscale makes this easy:

```bash
tailscale serve --bg 3000     # only people on your tailnet
tailscale funnel --bg 3000    # anyone with the link (still needs the password)
```

The server only listens on `127.0.0.1`, so the tunnel is the only way in. A Cloudflare Tunnel or anything similar works just as well.

There's a script that does all of this in one go: it starts the server, turns on a public Tailscale link, and shows you the link for a new room to send around. Use `go-online.cmd` on Windows, or `./go-online.sh` on macOS and Linux. Open that same link yourself to be in the room with your friends.

`go-offline.cmd` or `./go-offline.sh` turns the link off and stops the server. The link from the script also goes away by itself when the server stops or the computer shuts down, so it can't end up pointing at some other program later. The `--bg` commands above don't do that: they stay on until you turn them off.

On Linux, Tailscale may ask for root. Run `sudo tailscale set --operator=$USER` once and it won't.

## Profiles

Click your own row in the people list to change your name, colour and avatar. There are thirty avatars to pick from, or you can stay on plain initials. It's saved in your browser and shared with everyone in the room straight away. Two people can't have the same name in one room, so if you join with a name that's taken you'll get a number added to the end until you change it.

## GIF search (optional)

Get a free key from [developers.giphy.com](https://developers.giphy.com), put it in a file called `giphy.key` next to `server.js`, and restart. The server makes the Giphy requests itself, so the key never reaches anyone's browser. Without a key, pasting a Giphy link into the chat, or the address of a Tenor image, still works. Other image links show up as normal links, so nobody's browser loads a picture from a site you don't know.

## Remote control (optional, Windows only)

You can let one person in the room use your mouse and keyboard while you share your entire screen. It's off by default. To turn it on, start the server with `COWATCH_CONTROL` set to `1`:

```powershell
$env:COWATCH_CONTROL = "1"; npm start          # or .\go-online.cmd
```

Then open the app through `http://localhost:3000` on the PC running the server, share your entire screen, and click "Give control" next to someone's name. Only a browser on that PC can hand out control. If you have more than one screen, it asks which one you're sharing. It ends when you click Stop, press `Ctrl+Alt+Shift+X`, stop sharing, or after 15 minutes.

Whoever has control can do nearly anything you could do at the keyboard, so only give it to someone you trust. While a program that runs as administrator is in front, Windows doesn't pass key presses on to co-watch, so the shortcut may not work there. The Stop button does.

The server spots remote visitors by the forwarding headers that Tailscale and Cloudflare add. Don't turn this on behind a plain TCP or SSH tunnel, because guests would look like they're on your PC.

## Settings

All of these are optional environment variables.

| Variable | What it does |
| --- | --- |
| `PORT` | Port to listen on (default `3000`) |
| `PUBLIC_URL` | Address to use in invite links when you open the app on `localhost`, for example `https://movies.example.com`. The go-online script fills this in for you |
| `GIPHY_KEY` | Giphy key, instead of the `giphy.key` file |
| `TURN_URL`, `TURN_USER`, `TURN_CRED` | Your own TURN server; separate several URLs with commas |
| `COWATCH_CONTROL` | Set to `1` to allow remote control |

## Tips

Pick "Chrome tab" in the share picker rather than a window or the whole screen. You get just the video page with no black borders, and the tab's sound comes along with it.

Viewers might need to click once on the page before they hear anything. Chrome blocks sound until you interact with a page, and the app shows a "Click for sound" button when that happens.

The fullscreen button hides everything except the video and the chat. Press `F` to toggle it, `C` to hide the chat and `M` to mute.

Sharing needs a computer. Phones can watch and chat.

## Things to know

Everyone shares one password, so anyone who has it can get in and call themselves whatever they like. Rooms use random IDs that aren't guessable, but anyone with the password and a room link can join that room. After 8 wrong guesses from one address that address is locked out for 15 minutes, and after 60 wrong guesses in total the sign-in locks for everyone for 15 minutes. That keeps brute-forcing out, but it also means someone hammering the page can lock you out for a bit.

It's built for small groups. Every viewer gets their own copy of the video, so past four or five people your upload speed starts to matter.

Your password hash, Giphy key and signed-in sessions all live in local files that are in `.gitignore`, so they won't end up in the repo.

## Files

`server.js` handles the password, the WebSocket for chat and signaling, and the video relay. `public/index.html` is the whole front end in one file, and `public/avatars.js` holds the avatar drawings. `setpassword.js` sets the password. `online.js` is what the go-online and go-offline scripts run. `control.js` and `input-helper.ps1` are the remote control feature.

`npm test` checks the server and the online scripts, with a stand-in for Tailscale. `test/browser.js` checks the video in real Chrome windows; it needs Chrome and `npm install --no-save puppeteer-core`.

## License

MIT, see [LICENSE](LICENSE). The avatar artwork, icons and fonts have their own credits in [NOTICE.md](NOTICE.md).
