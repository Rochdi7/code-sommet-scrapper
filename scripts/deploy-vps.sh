#!/usr/bin/env bash
# Deploy the CodeSommet Lead Scraper on an Ubuntu VPS behind Nginx + HTTPS.
# Safe to re-run (updates code and rebuilds). Never touches other Nginx sites.
#
# Usage (as root on the VPS):
#   APP_USER=admin APP_PASS='strong-password' DOMAIN=leads.hssabek.com EMAIL=you@example.com REPO=https://github.com/<you>/<repo>.git \
#   BRANCH=fix/playwright-prod-build bash deploy-vps.sh
set -euo pipefail

DOMAIN="${DOMAIN:-leads.hssabek.com}"
EMAIL="${EMAIL:-}" # optional: LetsEncrypt expiry notices
APP_USER="${APP_USER:?set APP_USER (login for the web UI)}"
APP_PASS="${APP_PASS:?set APP_PASS (password for the web UI)}"
REPO="${REPO:?set REPO (git clone URL)}"
BRANCH="${BRANCH:-main}"
APP_DIR="${APP_DIR:-/var/www/scrape}"
APP_PORT="${APP_PORT:-8090}" # host port (127.0.0.1 only); 8080 is often taken
SITE="/etc/nginx/sites-available/${DOMAIN}"

echo "==> Packages"
apt-get update -y
apt-get install -y git nginx certbot python3-certbot-nginx curl
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh

echo "==> Code in ${APP_DIR} (branch ${BRANCH})"
if [ -d "${APP_DIR}/.git" ]; then
  git -C "${APP_DIR}" fetch origin "${BRANCH}"
  git -C "${APP_DIR}" checkout "${BRANCH}"
  git -C "${APP_DIR}" reset --hard "origin/${BRANCH}"
else
  mkdir -p "${APP_DIR}"
  git clone --branch "${BRANCH}" "${REPO}" "${APP_DIR}"
fi

echo "==> Containers"
cd "${APP_DIR}"
mkdir -p gmapsdata
touch .env
sed -i '/^APP_PORT=/d' .env && echo "APP_PORT=${APP_PORT}" >> .env
[ -n "${ALERT_EMAIL:-}" ] && { sed -i '/^ALERT_EMAIL=/d' .env; echo "ALERT_EMAIL=${ALERT_EMAIL}" >> .env; }
docker compose up -d --build
for i in $(seq 1 60); do curl -fsS -o /dev/null http://127.0.0.1:${APP_PORT} && break; sleep 3; done
curl -fsS -o /dev/null http://127.0.0.1:${APP_PORT} || { echo "app did not start"; docker compose logs --tail 50 scraper; exit 1; }

echo "==> Login (the app itself has no authentication)"
printf '%s:%s
' "${APP_USER}" "$(openssl passwd -apr1 "${APP_PASS}")" > /etc/nginx/.htpasswd-scrape
chmod 640 /etc/nginx/.htpasswd-scrape && chown root:www-data /etc/nginx/.htpasswd-scrape

echo "==> Nginx site ${DOMAIN}"
cat > "${SITE}" <<NGINX
server {
    listen 80;
    server_name ${DOMAIN};

    client_max_body_size 50m;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;

    auth_basic "CodeSommet";
    auth_basic_user_file /etc/nginx/.htpasswd-scrape;

    location / {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
NGINX
ln -sf "${SITE}" "/etc/nginx/sites-enabled/${DOMAIN}"
nginx -t
systemctl reload nginx

echo "==> HTTPS"
if getent ahostsv4 "${DOMAIN}" | grep -q "$(curl -fsS4 https://api.ipify.org)"; then
  if [ -n "${EMAIL}" ]; then CB_MAIL=(-m "${EMAIL}"); else CB_MAIL=(--register-unsafely-without-email); fi
  certbot --nginx -d "${DOMAIN}" --non-interactive --agree-tos "${CB_MAIL[@]}" --redirect
else
  echo "!! ${DOMAIN} does not resolve to this server yet - add the DNS A record, then run:"
  echo "   certbot --nginx -d ${DOMAIN} --agree-tos --register-unsafely-without-email --redirect"
fi

if command -v ufw >/dev/null && ufw status | grep -q active; then
  ufw allow 'Nginx Full'
fi

echo "==> Done: https://${DOMAIN}"
