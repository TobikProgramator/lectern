# Lectern

Record a lecture on your phone, get a transcript back minutes later, and turn it into notes.
Transcription runs **locally on your Mac** (Whisper on Apple Silicon via MLX), so audio never goes to a transcription API.

```
iPhone (PWA) ──HTTPS over Tailscale──▶ small always-on server (queue) ◀── your Mac (worker, Whisper)
```

The phone can't talk to a sleeping Mac, so a tiny always-on server holds the queue. The Mac keeps one long-lived
connection open and starts a job the moment a recording arrives (measured: ~0.1 s after the upload finishes).
When the Mac is asleep, jobs wait and start when it wakes. The audio is deleted from the server once the transcript is back.

## Features
- Installable PWA: record in the app (saved to the phone every 5 s, pause/continue) or add a file; chunked, resumable upload.
- Live status per lecture, transcript with timestamps, one-tap copy with a ready-made prompt for your notes assistant.
- Notes tab: paste the generated notes back and keep them next to the transcript.
- Per-subject glossaries (built from slide PDFs) passed to Whisper as a prompt for better terminology.
- `lectern compare`: measures word error rate of model and audio-filter settings on *your* recordings, so you tune with data.
- Touch-reactive particle background that stays out of the way of text and controls.

## Security model
- No passwords or tokens: the server only answers requests carrying your Tailscale identity header (added by `tailscale serve`).
- Every API call needs a custom header plus a same-origin check, so other web pages open on your phone can't call it.
- Strict Content-Security-Policy, no inline scripts, no third-party requests.

## Setup
Requirements: a Mac with Apple Silicon, `uv`, Tailscale on the Mac, phone and a small Linux box (any always-on machine).

1. **Server** (Python 3 standard library only): `server/lectern_app.py` is a module with a single `handle(request, method)` entry
   point. Mount it in any `http.server`-based app **listening on loopback only** under `/lectern`, put `web/` next to it (as `web/` or `lectern/`), write your
   Tailscale login into `.lectern-owner` next to the module, and expose the app with `tailscale serve`.
   `python3 server/dev.py` runs it standalone for local testing (`LECTERN_NOAUTH=1`, local use only).
2. **Mac worker**:
   ```bash
   uv sync
   mkdir -p ~/.prednaska && echo '{"server": "https://<your-host>.ts.net/lectern/api"}' > ~/.prednaska/config.json
   uv run lectern worker          # long-polls the server and transcribes; use launchd KeepAlive to run it permanently
   ```
3. **Phone**: open `https://<your-host>.ts.net/lectern/` in Safari, Share, Add to Home Screen.

Models download on first use (`turbo` about 1.6 GB, `large-v3` about 3 GB). On an M4, `turbo` transcribes about 10x faster than real time.

## Command line
```bash
uv run lectern prepis lecture.mp4 --predmet STAT101 --slovnik STAT101   # transcribe a file to Markdown
uv run lectern slovnik STAT101 slides.pdf                               # build a glossary from slides
uv run lectern porovnej lecture.mp4 corrected.txt --od 600 --delka 240  # compare settings (WER) against a corrected excerpt
uv run lectern info
```
(Command and option names are Czech for now; the app UI is Czech.)

## Phone check
Open the app and tap "Kontrola telefonu" to test the server, the Mac, home-screen install, microphone, screen wake lock,
persistent storage and local saving in one go.

## Security
See [SECURITY.md](SECURITY.md) for the threat model. In short: private network only (Tailscale), owner-only access,
CSRF-protected API, strict CSP, validated inputs.

## License
MIT, see [LICENSE](LICENSE).

## Known limits
- iOS may stop the microphone when the screen locks. The app keeps the screen on and saves what was recorded, but for a
  whole lecture the Voice Memos app plus "add file" is the safer path.
- Whisper makes mistakes in technical terms and numbers; the output says so and the notes prompt asks to mark unclear passages.
