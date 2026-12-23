# Security policy

## Reporting a vulnerability

Please use [GitHub's private reporting](https://github.com/dev-break/synclith/security/advisories/new)
and do not open a public issue. Describe what an attacker could do and how to reproduce it. You
will get an answer within seven days. Once a fix is available we publish an advisory and credit
you, unless you prefer to stay anonymous.

## Supported versions

Until 1.0, only the latest minor version receives security fixes.

## What counts

Synclith decides which user sees which cached data, so these are always security issues:

- Data of one context becoming visible in another one, in memory, in storage or in responses.
- A dataset or its existence being revealed to somebody without access.
- A WebSocket accepting connections it should have refused.
- `require_current()` letting an operation pass with outdated data.

Browser storage is not a security boundary, and Synclith does not claim to make it one. Anyone
who controls the device or runs scripts on your origin can read the cache. See
[docs/security.md](docs/security.md) for the full model.
