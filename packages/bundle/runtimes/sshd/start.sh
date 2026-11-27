#!/bin/sh
set -e
sshd_bin=$(command -v sshd 2>/dev/null || true)
for candidate in /usr/sbin/sshd /usr/bin/sshd; do
  [ -n "$sshd_bin" ] && break
  [ -x "$candidate" ] && sshd_bin=$candidate
done
if [ -z "$sshd_bin" ]; then
  echo "hangar: the sshd runtime needs an OpenSSH server in the image, and sshd was not found" >&2
  exit 127
fi
mkdir -p /run/sshd
chmod 0755 /run/sshd
if command -v ssh-keygen >/dev/null 2>&1; then ssh-keygen -A >/dev/null; fi
exec "$sshd_bin" -D -e -p "${PORT:-2222}"
