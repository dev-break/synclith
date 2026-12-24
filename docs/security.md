# Security

## The limits of browser storage

IndexedDB is not a security boundary. The data can be read by

- every script on the same origin, which includes any successful cross-site scripting,
- anyone with access to the browser profile or the device,
- browser extensions with permission for the site.

Synclith keeps _the application_ from showing data to the wrong user. It does not protect data from someone
who controls the browser. The server stays responsible for who may see what, and decides it anew for every
request.

Decide per dataset:

| Data                                              | Setting                                            |
| ------------------------------------------------- | -------------------------------------------------- |
| Countries, currencies, statuses                   | default                                            |
| Depends on role or organization, not confidential | default, with `scope` or `partition` on the server |
| Confidential, acceptable in memory                | `persist: false`                                   |
| Must not be on the client                         | do not register it                                 |

Synclith never stores tokens. A WebSocket token is requested from your callback for each connection, sent in
the first message, and kept nowhere. It is not part of the URL, where it would end up in logs.

## Contexts

Everything cached belongs to a context, identified by a key the server derives from the user's identity.

- The key is an HMAC. Set `secret`, or guessable identities could be recovered from it by trying them out.
- The client sends the key with every request. If it does not belong to the user who is signed in, the
  server refuses to answer. This covers the case that a client cannot detect: another tab has signed in
  as somebody else, and the cookies have changed.
- Data of one context is never read while another one is active.

**Changing the user.** `activate()` and `deactivate()` clear all state before they return, before anything
asynchronous happens. Requests under way are aborted. If an answer arrives regardless, it belongs to a
session that no longer exists and is thrown away.

**Signing out.** By default the stored data stays, so that the same user starts fast next time. Use
`deactivate({ purge: true })` on shared computers. Unused contexts are deleted after 30 days
(`retentionMs`).

**The identity must be complete.** `identify` has to distinguish everyone who may see different data. In a
system with several organizations, include the organization.

## Permissions

`access` decides whether a user may see a dataset at all, `scope` which variant. Both are evaluated for every
request and every connection.

When permissions change, call `sync.access_changed(identity, tx=session)` in the transaction that changes
them. Open connections are authenticated again and get a new list of versions. Data that is no longer
available disappears from memory and storage. If you forget the call, the same happens at the next check:
within 60 seconds for open connections (`reauthenticate_interval`), at the next request otherwise.

Until then, the user keeps seeing what they had already received. No system can take back data that was
delivered, so operations have to be authorized on the server in any case.

## Loaders cannot leak between users

Responses are cached on the server by version, and different users may share a version. If a loader returned
data depending on something the version does not cover, one user could receive another one's data. Loaders
therefore do not get the user, only the declared partition and scope.

## What notifications reveal

- Each connection hears only about datasets and partitions its user may see.
- Names and versions are sent, never data.
- Scope and partition appear only as digests.
- Unknown and forbidden datasets are reported the same way, so nobody can find out what exists by trying
  names.

A revision does reveal how often a dataset has changed. If that is confidential, do not offer the
dataset to that user.

## WebSocket

Browsers do not apply CORS to WebSockets. Unless a cookie is marked `SameSite=Lax` or `Strict`, they also send it along,
whichever page opens the connection. Without a check, any page your user visits could then connect in their name. `create_app()` accepts connections only
from the origin that serves the application, or from `allowed_origins`. `attachWebSocket()` and the plugin for Fastify in Node.js do the same, with `allowedOrigins`.

This compares the `Origin` and `Host` headers. A reverse proxy has to pass the original `Host` on, which is
the default in Traefik and Caddy. In nginx it takes `proxy_set_header Host $host;`. Otherwise, set
`allowed_origins`.

Credentials are checked again every 60 seconds. If the session has ended, the connection is closed.

## `POST /sync` and CSRF

The endpoint changes nothing on the server, and other origins cannot read the answer. It needs no CSRF
token.

## Denial of service

Requests are limited to 64 kB and 500 datasets. A connection holds at most one pending version per dataset,
however slowly the client reads. Simultaneous requests for the same version share one loader call. Rate
limits and connection limits are the task of your proxy.

## Checklist

- [ ] `secret` is set and the same on all servers
- [ ] `identify` includes the organization, if there are several
- [ ] everything a dataset depends on is declared as `partition`, `scope` or `access`
- [ ] permission changes call `access_changed()`
- [ ] confidential datasets have `persist: false`
- [ ] sign-out calls `deactivate()`, with `purge: true` where computers are shared
- [ ] critical operations call `require_current()`, and authorize independently of the client
