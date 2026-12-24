# Production checklist

## Before going live

- [ ] `secret` is set, the same for all processes, and not in the repository
- [ ] the version tables are part of your migrations
- [ ] all processes use the same database for versions
- [ ] every way in which reference tables are changed is covered by `track()`, `bump()` or a trigger
- [ ] [audits](server.md#finding-changes-nobody-has-reported) are on, to find the ways you have forgotten
- [ ] loaders and the version store read from the same database, not from replicas with different delays
- [ ] the [security checklist](security.md#checklist) is done

## Proxy

WebSockets need `Upgrade` headers, and idle connections must not be closed too early. The server sends something
every 20 seconds, so a timeout of 60 seconds is enough.

**Traefik and Caddy** need no configuration.

**nginx:**

```nginx
location /api/synclith/ {
    proxy_pass http://backend;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 60s;
}
```

`Host` matters for the origin check. Compress JSON at the proxy, reference data shrinks to about a fifth.

## Sizing

- **Connections.** Every tab holds one WebSocket. Check the limits for open files and connections of server
  and proxy. With [signals](server.md#signals-of-postgresql), each process needs one more connection to PostgreSQL.
- **Load after a change.** Every connected client downloads the change. The server loads it once and sends it
  from memory. With thousands of clients, set `notificationJitterMs` to spread the requests.
- **Database.** One small query per second and process while clients are connected. Audits also call the loaders for everything in
  memory, once per interval in each process.
- **Memory.** `payload_cache_size` times the size of a dataset and its scope, at most. With many tenants, the number of versions
  in use grows with them.

Our [measurements](benchmarks.md#server) give an idea of the magnitude. Repeat them on your hardware.

## Operation

- **Deployments.** When a process stops, its clients reconnect to another one and compare versions. This costs one
  message per client if nothing has changed.
- **Changing `schema`.** While old and new processes run side by side, clients may switch between them and download
  the dataset again each time. Keep that phase short.
- **Restoring a backup.** Call `await sync.rotate_epoch()` afterwards.
- **Rotating `secret`.** Context keys and scopes change. Everybody downloads everything once.

## Rollback

Set `channel: false` to turn off notifications, `storage: 'memory'` to turn off caching in the browser. Both can be
controlled by a feature flag at runtime. To force all clients to download everything again, call
`rotate_epoch()`.

## Alerts

| Signal                                           | Likely cause                                                                                                                                                        |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `load_failures` on the server                    | A query fails. Users keep their old data.                                                                                                                           |
| `poll_failures`                                  | The database is not reachable.                                                                                                                                      |
| `listen_failures`                                | [Signals](server.md#signals-of-postgresql) do not arrive, for example because of PgBouncer in transaction mode. Changes are found with the next poll.               |
| `audit_failures`                                 | Audits have stopped, because the database is not reachable or two loaders do not return.                                                                            |
| `rejected_origins`                               | The proxy changes the `Host` header.                                                                                                                                |
| `unreported_changes`                             | Something writes to the tables without `track()`, `bump()` or a trigger. Only [audits](server.md#finding-changes-nobody-has-reported) can tell.                     |
| `missedUpdates` that keeps growing on open pages | Notifications do not arrive, for example because the proxy does not pass WebSockets on. Single ones are normal: changes made while a client was away count as well. |
| `server_behind` errors on clients                | Replica lag, or a restored backup without `rotate_epoch()`.                                                                                                         |
| many `context_mismatches`                        | Sign-out does not call `deactivate()`.                                                                                                                              |
