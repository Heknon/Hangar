# Backups

A Hangar broker keeps its state in three places. Back up all three, and keep the encryption key apart from the database dump.

| What | Where | Why it matters |
| --- | --- | --- |
| The database | Postgres, at `database.url` | Every environment, user, token, template, share, zone, webhook and cost ledger row. |
| The encryption key | `HANGAR_ENCRYPTION_KEY`, or `<dataDir>/credentials.key` when you set none | Decrypts the secrets in the database. Without it, stored credentials, cluster logins and the gateway's signing key are unreadable. |
| The data directory | `dataDir` | Snapshots, when the store is the broker's disk, and the audit trail file. |

Environments themselves live on their providers. A broker restored from backup finds them there again; it does not hold their disks.

## Back up the database

Use your usual Postgres backups: `pg_dump`, a managed service's snapshots, or continuous archiving. A dump with `pg_dump`:

```sh
pg_dump --format=custom --file=hangar-$(date +%F).dump "$HANGAR_DATABASE_URL"
```

Secrets in the dump are encrypted, so the dump alone does not expose them. That is also why the key must be stored somewhere else: a stolen backup with its key next to it gives everything away.

## Back up the key

Store the encryption key in your secrets manager, with access limited to whoever runs the broker. If you let the broker generate one, copy `<dataDir>/credentials.key` there now, and set it as `HANGAR_ENCRYPTION_KEY` from then on.

## Snapshots

With an S3 snapshot store, the bucket is the backup: turn on versioning or replication there if you want copies. With the default store on the broker's disk, back up `<dataDir>/snapshots` with the data directory.

## The local quickstart

`hangar server start --local` keeps everything, the embedded database included, in `~/.local/share/hangar/local`. Stop it and copy that directory.

## Restore

1. Restore the database into an empty Postgres:

   ```sh
   pg_restore --dbname="$HANGAR_DATABASE_URL" --no-owner hangar-2026-11-28.dump
   ```

2. Set the same `HANGAR_ENCRYPTION_KEY` the database was written with. A broker with another key refuses to start, rather than failing later at the first secret it reads.
3. Restore `dataDir` if snapshots or the audit trail lived there.
4. Start the broker and check `GET /readyz`.
