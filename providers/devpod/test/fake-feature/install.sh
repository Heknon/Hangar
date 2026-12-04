#!/bin/sh
# Installs a stand-in bundle: an entrypoint that starts hangar environment boot as root, and an init that
# honors the inputs/bootstrap contract. The real Feature ships packages/bundle instead.
set -e
mkdir -p /opt/islet/bin
cat > /opt/islet/bin/islet-entrypoint <<'X'
#!/bin/sh
mkdir -p /run/islet
/opt/islet/bin/hangar environment boot > /run/islet/init.log 2>&1 &
exec "$@"
X
cat > /opt/islet/bin/hangar <<'X'
#!/bin/sh
INPUTS="${ISLET_INPUTS:-/run/islet/inputs.json}"
while [ ! -s "$INPUTS" ]; do sleep 1; done
printf '{"state":"ready","log":[],"runtimes":[{"name":"t3-server","version":"0.0.0","kind":"ws","port":8080,"healthy":true}],"updatedAt":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /run/islet/bootstrap.json
exec sleep 2147483647
X
chmod 0755 /opt/islet/bin/*
