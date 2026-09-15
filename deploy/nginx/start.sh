#!/bin/sh
# Entrypoint for the nginx service in docker-compose.prod.yml.
#
# Renders the site config for BOT_DOMAIN — the HTTPS proxy if a certificate
# exists, otherwise a port-80-only bootstrap that serves the ACME challenge —
# then hands off to the stock nginx entrypoint. A background loop re-renders
# every few minutes and reloads nginx when the config or certificate changed,
# which is how the first issued certificate and every renewal get picked up
# without restarting the container.
#
# Run with sh rather than as an executable so it doesn't depend on the file
# mode surviving the copy to the server.
set -eu

if [ -z "${BOT_DOMAIN:-}" ]; then
    echo "start.sh: BOT_DOMAIN is not set in .env; refusing to start" >&2
    exit 1
fi
# Fail closed: without a login the dashboard and API would be public.
if [ -z "${BASIC_AUTH_USER:-}" ] || [ -z "${BASIC_AUTH_PASSWORD:-}" ]; then
    echo "start.sh: BASIC_AUTH_USER and BASIC_AUTH_PASSWORD must be set in .env; refusing to start" >&2
    exit 1
fi

templates=/etc/marketbot-nginx/templates
cert=/etc/letsencrypt/live/$BOT_DOMAIN/fullchain.pem
site=/etc/nginx/conf.d/marketbot.conf

# nginx reads {PLAIN} passwords natively; this image has no openssl to hash
# with, and the plaintext already lives in the server's chmod-600 .env.
printf '%s:{PLAIN}%s\n' "$BASIC_AUTH_USER" "$BASIC_AUTH_PASSWORD" > /etc/nginx/marketbot.htpasswd
chown root:nginx /etc/nginx/marketbot.htpasswd
chmod 640 /etc/nginx/marketbot.htpasswd

render() {
    if [ -f "$cert" ]; then template=https; else template=bootstrap; fi
    {
        printf 'upstream marketbot {\n    server 127.0.0.1:%s;\n    keepalive 16;\n}\n\n' "${APP_PORT:-8080}"
        envsubst '${BOT_DOMAIN}' < "$templates/$template.conf.template"
    } > "$site.tmp"
    mv "$site.tmp" "$site"
}

# Changes whenever the rendered config or the certificate behind it does.
fingerprint() {
    cat "$site" "$cert" 2>/dev/null | md5sum
}

rm -f /etc/nginx/conf.d/default.conf
render
if [ -f "$cert" ]; then
    echo "start.sh: serving https for $BOT_DOMAIN"
else
    echo "start.sh: no certificate at $cert yet; serving ACME challenge only" >&2
fi

(
    last=$(fingerprint)
    while :; do
        sleep 300
        render
        now=$(fingerprint)
        if [ "$now" != "$last" ] && nginx -t -q; then
            echo "start.sh: config or certificate changed; reloading nginx"
            nginx -s reload
            last=$now
        fi
    done
) &

exec /docker-entrypoint.sh nginx -g 'daemon off;'
