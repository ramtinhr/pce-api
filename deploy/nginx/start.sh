#!/bin/sh
# Entrypoint for the nginx service in docker-compose.prod.yml.
#
# Renders the site config for API_DOMAIN — the HTTPS proxy if a certificate
# exists, otherwise a port-80-only bootstrap that serves the ACME challenge —
# and the same for WEB_DOMAIN (marketbot-web) and MINIAPP_DOMAIN
# (marketbot-miniapp) when they are set, then hands off to the stock nginx entrypoint. A background loop re-renders
# every few minutes and reloads nginx when the config or certificate changed,
# which is how the first issued certificate and every renewal get picked up
# without restarting the container.
#
# Run with sh rather than as an executable so it doesn't depend on the file
# mode surviving the copy to the server.
set -eu

validate_domain() {
    case "$2" in
        ''|*[!A-Za-z0-9.-]*)
            echo "start.sh: $1 must be a hostname only, without a scheme, path or port" >&2
            exit 1 ;;
    esac
    if ! printf '%s\n' "$2" | awk -F. 'length($0)>253 {exit 1} {for(i=1;i<=NF;i++) if(length($i)>63 || $i !~ /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/) exit 1}'; then
        echo "start.sh: $1 is not a valid hostname" >&2
        exit 1
    fi
}

if [ -z "${API_DOMAIN:-}" ]; then
    echo "start.sh: API_DOMAIN is not set in .env; refusing to start" >&2
    exit 1
fi
validate_domain API_DOMAIN "$API_DOMAIN"
if [ -n "${WEB_DOMAIN:-}" ]; then validate_domain WEB_DOMAIN "$WEB_DOMAIN"; fi
if [ -n "${MINIAPP_DOMAIN:-}" ]; then validate_domain MINIAPP_DOMAIN "$MINIAPP_DOMAIN"; fi

templates=/etc/marketbot-nginx/templates
cert=/etc/letsencrypt/live/$API_DOMAIN/fullchain.pem
site=/etc/nginx/conf.d/marketbot.conf

# Optional second site: the marketbot-web dashboard on WEB_DOMAIN, served from
# its container on 127.0.0.1:WEB_PORT, with its own certificate.
web_cert=
if [ -n "${WEB_DOMAIN:-}" ]; then
    web_cert=/etc/letsencrypt/live/$WEB_DOMAIN/fullchain.pem
fi

# Optional third site: the Telegram Mini App (marketbot-miniapp) on
# MINIAPP_DOMAIN, served from its web container on 127.0.0.1:MINIAPP_PORT.
miniapp_cert=
if [ -n "${MINIAPP_DOMAIN:-}" ]; then
    miniapp_cert=/etc/letsencrypt/live/$MINIAPP_DOMAIN/fullchain.pem
fi

# The customer portal shares this ingress; defaults match its deployment.
PORTAL_DOMAIN=${PORTAL_DOMAIN:-portal.parscryptoexchange.com}
PORTAL_PORT=${PORTAL_PORT:-3002}
export PORTAL_DOMAIN
portal_cert=/etc/letsencrypt/live/$PORTAL_DOMAIN/fullchain.pem

# Public landing page, served by the same frontend as the customer portal.
LANDING_DOMAIN=${LANDING_DOMAIN:-parscryptoexchange.com}
LANDING_PORT=${LANDING_PORT:-3002}
export LANDING_DOMAIN
landing_cert=/etc/letsencrypt/live/$LANDING_DOMAIN/fullchain.pem

# Legacy hostname redirects to the unified web dashboard.
BACKOFFICE_DOMAIN=${BACKOFFICE_DOMAIN:-backoffice.parscryptoexchange.com}
export BACKOFFICE_DOMAIN
validate_domain PORTAL_DOMAIN "$PORTAL_DOMAIN"
validate_domain LANDING_DOMAIN "$LANDING_DOMAIN"
validate_domain BACKOFFICE_DOMAIN "$BACKOFFICE_DOMAIN"
backoffice_cert=
if [ -n "$web_cert" ] && [ "$(printf '%s' "$BACKOFFICE_DOMAIN" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$WEB_DOMAIN" | tr '[:upper:]' '[:lower:]')" ]; then
    backoffice_cert=/etc/letsencrypt/live/$BACKOFFICE_DOMAIN/fullchain.pem
fi

render() {
    if [ -f "$cert" ]; then template=https; else template=bootstrap; fi
    {
        printf 'upstream marketbot {\n    server 127.0.0.1:%s;\n    keepalive 16;\n}\n\n' "${APP_PORT:-8080}"
        envsubst '${API_DOMAIN}' < "$templates/$template.conf.template"
        if [ -n "$web_cert" ]; then
            if [ -f "$web_cert" ]; then template=web-https; else template=web-bootstrap; fi
            printf '\nupstream marketbot_web {\n    server 127.0.0.1:%s;\n    keepalive 16;\n}\n\n' "${WEB_PORT:-8081}"
            envsubst '${WEB_DOMAIN}' < "$templates/$template.conf.template"
        fi
        if [ -n "$miniapp_cert" ]; then
            if [ -f "$miniapp_cert" ]; then template=miniapp-https; else template=miniapp-bootstrap; fi
            printf '\nupstream marketbot_miniapp {\n    server 127.0.0.1:%s;\n    keepalive 16;\n}\n\n' "${MINIAPP_PORT:-8082}"
            envsubst '${MINIAPP_DOMAIN}' < "$templates/$template.conf.template"
        fi
        if [ -f "$portal_cert" ]; then template=portal-https; else template=portal-bootstrap; fi
        printf '\nupstream marketbot_portal {\n    server 127.0.0.1:%s;\n    keepalive 16;\n}\n\n' "$PORTAL_PORT"
        envsubst '${PORTAL_DOMAIN}' < "$templates/$template.conf.template"
        if [ -n "$backoffice_cert" ]; then
            if [ -f "$backoffice_cert" ]; then template=backoffice-https; else template=backoffice-bootstrap; fi
            envsubst '${BACKOFFICE_DOMAIN} ${WEB_DOMAIN}' < "$templates/$template.conf.template"
        fi
        if [ -f "$landing_cert" ]; then template=landing-https; else template=landing-bootstrap; fi
        printf '\nupstream marketbot_landing {\n    server 127.0.0.1:%s;\n    keepalive 16;\n}\n\n' "$LANDING_PORT"
        envsubst '${LANDING_DOMAIN}' < "$templates/$template.conf.template"
        # Keep the deployment registry's HTTP certificate challenge reachable.
        if [ -f "$templates/registry-acme.conf" ]; then
            cat "$templates/registry-acme.conf"
        fi
    } > "$site.tmp"
    mv "$site.tmp" "$site"
}

# Changes whenever the rendered config or a certificate behind it does.
fingerprint() {
    cat "$site" "$cert" $web_cert $miniapp_cert "$portal_cert" "$backoffice_cert" "$landing_cert" 2>/dev/null | md5sum
}

rm -f /etc/nginx/conf.d/default.conf
render
if [ -f "$cert" ]; then
    echo "start.sh: serving https for $API_DOMAIN"
else
    echo "start.sh: no certificate at $cert yet; serving ACME challenge only" >&2
fi
if [ -n "$web_cert" ]; then
    if [ -f "$web_cert" ]; then
        echo "start.sh: serving https for $WEB_DOMAIN"
    else
        echo "start.sh: no certificate at $web_cert yet; serving ACME challenge only for $WEB_DOMAIN" >&2
    fi
fi
if [ -n "$miniapp_cert" ]; then
    if [ -f "$miniapp_cert" ]; then
        echo "start.sh: serving https for $MINIAPP_DOMAIN"
    else
        echo "start.sh: no certificate at $miniapp_cert yet; serving ACME challenge only for $MINIAPP_DOMAIN" >&2
    fi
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
