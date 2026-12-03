# Who can use the car: password login

[한국어](ACCESS.ko.md)

Each car has one password. Laptops open the car's web page, log in, and get a session for 12 hours.
Without a login a laptop sees the login box and the board's short status (module states), and nothing else: no
telemetry, no commands, no recordings. It also puts no load on the car (measured on unicorn3: board and bridge CPU
11.7 % with no viewer, 11.6 % with two browsers waiting at the login box).

## Set or change the password (on the car)

The same command sets the first password and changes it later. Type it twice; nothing is shown on the screen.

```bash
# racestack, unicorn3:
cars/unicorn3/ur_pit.sh password
# any car with the ur-pit CLI:
ur-pit password set
```

From a laptop, over SSH (`-t` so the password can be typed):

```bash
ssh -t unicorn3@<car-ip> 'cd ~/ur-board-test/unicorn-rs && cars/unicorn3/ur_pit.sh password'
```

- Takes effect at once, **no restart**: the next login uses the new password.
- **Everyone logged in is logged out** within about 2 seconds, live viewers included; their browsers ask again.
- Forgot it? Set a new one the same way. Whoever can SSH into the car can reset it.
- At least 8 characters. Three words and a number (`grid-slip-apex42`) is easy to say out loud in the pit and
  hard to guess.

The password lives in `~/.config/ur-pit/password` on the car (readable by the car's user only, 0600). The car has to
keep it in that form to check logins. Never commit it and never put it in a manifest.

## Start the car with it

```bash
cars/unicorn3/ur_pit.sh up       # or boot: start again at every power-on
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
- The session does cross the WiFi in clear (there is no HTTPS on the car's network). Someone on the same WiFi
  could copy it and use it until it expires or you log out or change the password. On the team's own hotspot this
  is acceptable; on a shared venue WiFi, change the password after the event.
- Details: [`DESIGN_V2.md` §9.11](DESIGN_V2.md).

## When something is off

| You see | Why, what to do |
|---|---|
| `no password yet: run '... password' first` | Set a password on the car, then `up` again. |
| `wrong password` | Typo, or the password was changed. Ask whoever changed it. |
| `too many wrong passwords: wait a minute` | Wait a minute; all logins are locked meanwhile. |
| No login box, `KEY` field in the header | The car runs without a password (old shared-token mode). Set one and restart the board. |
| The login box comes back by itself | The session expired (12 h), you logged out elsewhere, or the password was changed. |
