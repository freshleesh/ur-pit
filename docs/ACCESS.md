# Who can use the car: password login

[한국어](ACCESS.ko.md)

Each car has one password. Laptops open the car's web page, log in, and get a session for 12 hours.
Without a login a laptop sees the login box and the board's short status (module states), and nothing else: no
telemetry, no commands, no recordings. It also puts no load on the car (measured on unicorn3: board and bridge CPU
11.7 % with no viewer, 11.6 % with two browsers waiting at the login box).

## Set or change the password (on the car)

The same command sets the first password and changes it later. Type it twice; nothing is shown on the screen.

```bash
ur password-reset
```

From a laptop, over SSH (`-t` so the password can be typed):

```bash
ssh -t unicorn3@<car-ip> .local/bin/ur password-reset
```

`ur` is racestack's short command for the car (`bin/ur`; once per car: `bin/ur install`). It also has
`ur up | boot | down | status | logs`. Without racestack: `ur-pit password set` (the ur-pit CLI) does the same.

- Takes effect at once, **no restart**: the next login uses the new password.
- **Everyone logged in is logged out** within about 2 seconds, live viewers included; their browsers ask again.
- Forgot it? Set a new one the same way. Whoever can SSH into the car can reset it.
- At least 8 characters. Three words and a number (`grid-slip-apex42`) is easy to say out loud in the pit and
  hard to guess.

The password lives in `~/.config/ur-pit/password` on the car (readable by the car's user only, 0600). The car has to
keep it in that form to check logins. Never commit it and never put it in a manifest.

## Start the car with it

```bash
ur up        # or: ur boot (start again at every power-on)
ur status    # running?, password set?, the address to open
```

The script refuses to start until a password exists. Other setups: point the board at the file with
`UR_PIT_PASSWORD_FILE=<file>`; the bridge, started by the board, inherits it.

## Log in

- **Browser:** open `http://<car>.local:7600/` (or `http://<car-ip>:7600/`) and type the password. "Remember this
  device" keeps the session for 12 hours across browser restarts; unticked, it ends when the tab closes.
  **LOG OUT** (top right) ends it on the car at once.
- **Scripts and agents:** `ur-pit login --board <car>` prints a session (reads `~/.config/ur-pit/password` on the
  laptop, or `--password-file F`). `ur-pit watch` / `rec` take `--board <car>` and log in by themselves.

## What protects what

- The password never crosses the WiFi: the car sends a one-time challenge and the browser answers with
  HMAC-SHA256(password, challenge). A reused answer is refused.
- 10 wrong passwords in a minute lock every login for the rest of that minute.
- The session does cross the WiFi in clear (without HTTPS). Someone on the same WiFi
  could copy it and use it until it expires or you log out or change the password. On the team's own hotspot this
  is acceptable; on a shared venue WiFi, change the password after the event.
- Details: [`DESIGN_V2.md` §9.11](DESIGN_V2.md).

## HTTPS and the terminal

Open `https://<car>.local/` (the car runs its own certificate authority). Once per laptop, install the car's
certificate from `http://<car>.local:7600/ca.crt`:

- macOS:
  1. Open the file and click **Add** ("login" is enough for your own Mac; "System" for every user of it).

     <img src="img/cert/macos-1-add.png" width="480" alt="macOS: add the certificate to the login keychain">
  2. **Keychain Access** → find `Caddy Local Authority - … Root` → double-click → **Trust** →
     "When using this certificate": **Always Trust** → close (asks for your password). Adding alone is not enough.

     Before that it shows "This root certificate is not trusted":

     <img src="img/cert/macos-2-untrusted.png" width="560" alt="macOS: the Caddy root in the login keychain, not trusted yet">

     Set it to Always Trust, then close the window and enter your password:

     <img src="img/cert/macos-3-always-trust.png" width="480" alt="macOS: Trust, When using this certificate: Always Trust">
  3. Quit the browser (Cmd+Q) and open `https://<car>.local/`: a lock, no warning.
- Windows: open the file → Install Certificate → Local Machine → "Trusted Root Certification Authorities".
- Linux (Chrome): Settings → Privacy and security → Security → Manage certificates → Authorities → Import.

**Terminal** (TERMINAL tab): a shell on the car with ROS set up (`ros2 topic list` works). HTTPS only, after login,
one at a time, closed after 30 min without input; opening and closing are logged on the board.

## When something is off

| You see | Why, what to do |
|---|---|
| `no password yet: run '... password' first` | `ur password-reset`, then `ur up`. |
| `the running ur-pit was started without a password` | The board still runs in the old token mode: `ur up`. |
| `wrong password` | Typo, or the password was changed. Ask whoever changed it. |
| `too many wrong passwords: wait a minute` | Wait a minute; all logins are locked meanwhile. |
| No login box, `KEY` field in the header | The car runs without a password (old shared-token mode). Set one and restart the board. |
| The login box comes back by itself | The session expired (12 h), you logged out elsewhere, or the password was changed. |
