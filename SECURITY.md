# Security

## Threat model
Lectern is meant for **one person on a private network (Tailscale)**. It is not a multi-user service and must not be
exposed to the public internet.

- **Authentication:** the server only answers requests that carry the owner's Tailscale identity header
  (`Tailscale-User-Login`, added by `tailscale serve`). The owner is set in a `.lectern-owner` file next to the module.
  With no owner configured, every request is refused.
- **Trust boundary:** the header is only trustworthy if the app listens on loopback and is reachable *only* through
  `tailscale serve`. Any local process on the server can reach the loopback port and forge the header, so do not run
  Lectern on a shared machine with untrusted users.
- **CSRF / cross-site calls:** every API call needs the custom header `X-Lectern: 1` (a browser cannot send it
  cross-site without a CORS preflight, which the server never answers) and a same-origin `Origin` check.
- **Content:** strict Content-Security-Policy (no inline scripts, no third-party requests), `nosniff`, no referrer.
- **Input handling:** job IDs are 32 hex characters, file extensions come from an allow-list, static files are served
  from an allow-list of names, uploads are size-limited, and the Mac worker validates everything it receives from the server.
- **Data:** audio lives on the server only until the transcript is back, then it is deleted. Transcripts and notes stay
  until you delete the lecture.
- **Loopback only:** requests are only accepted from `127.0.0.1` / `::1`, so the host server **must listen on loopback**
  and be reached through `tailscale serve`. Requests from non-loopback clients are refused, but the host server itself should still bind to loopback only.
- **`LECTERN_NOAUTH=1`** disables authentication for local development. It is only honoured for loopback clients whose
  `Host` is `localhost`/`127.0.0.1`/`::1` and that carry no proxy headers. Never set it on a server.
- **Worker:** the Mac worker refuses non-HTTPS servers (except localhost), never follows redirects, caps response and
  download sizes, validates job IDs and file extensions, and runs ffmpeg with `-nostdin`, a protocol allow-list
  (`file` only), output size and duration caps and a timeout.

## Reporting a vulnerability
Please open a private security advisory on GitHub (Security tab, "Report a vulnerability") instead of a public issue.
