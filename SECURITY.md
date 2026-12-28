# Security Policy

## Reporting a vulnerability

Please report security issues **privately** — do not open a public issue.

- Preferred: open a private report via GitHub's
  [Security → Report a vulnerability](https://github.com/xz333221/zen-gitsync/security/advisories/new)
  (private vulnerability reporting is enabled for this repository).
- Or email the maintainer: **569552263@qq.com**

Please include: affected version(s), how to reproduce, and what an attacker could do.
We will confirm receipt, work on a fix, and credit you in the release notes unless you
prefer to stay anonymous.

## Supported versions

Only the latest version published on npm (`zen-gitsync` `latest` tag) receives security
fixes. Upgrade with `npm install -g zen-gitsync`.

## Security model (what is and is not a vulnerability)

`g ui` is a local tool with **no authentication layer**, and `g ai` can run commands on
your computer. Its security boundary is:

- the server binds to `127.0.0.1` (loopback) by default; exposing it with `ZEN_HOST`
  is an explicit opt-in, and there is no access control beyond the network boundary;
- `/api` and Socket.IO requests are Origin-checked (loopback origins pass, `Origin: null`
  and foreign origins are refused) and Host-checked (DNS rebinding).

So: **anything that lets another web page, or another host on the network, reach the
API without authentication is a vulnerability** and we want to hear about it. A local
process running as the same user reading its own files, or someone who already has
access to the machine, is out of scope.

## Acknowledgements

- **F1Security Team HLML (@HLMLSAMDO)** — reported that `Origin: null` was accepted by
  the origin guard, so a sandboxed iframe on any web site could reach `exec_interactive`
  (CWE-346 / CWE-1385 / CWE-78). Fixed in v2.21.14: `null` is refused by default and a
  Host check was added against DNS rebinding.
