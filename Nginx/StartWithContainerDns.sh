#!/bin/sh
set -eu

resolver=$(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ { print $2; exit }' /etc/resolv.conf)
if [ -z "$resolver" ]; then
  echo 'Nginx requires an IPv4 container DNS resolver.' >&2
  exit 1
fi

sed "s/resolver 127\.0\.0\.11 /resolver $resolver /" \
  /etc/nginx/CassySource.conf > /etc/nginx/nginx.conf
exec /docker-entrypoint.sh nginx -g 'daemon off;'
