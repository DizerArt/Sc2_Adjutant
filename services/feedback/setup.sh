#!/usr/bin/env bash
# Run only on the Linux VM, from a private installation directory.
set -euo pipefail
set +x
cd -- "$(dirname -- "$0")"
umask 077
usage() { echo 'Usage: bash setup.sh [--prepare|--proxy|--shared-caddy]' >&2; exit 2; }
(( $# <= 1 )) || usage
case "${1:-}" in
  "") mode=https ;;
  --proxy) mode=proxy ;;
  --shared-caddy) mode=shared-caddy ;;
  --prepare) mode=prepare ;;
  *) usage ;;
esac
engine=(docker)
if [[ ${DOCKER_VIA_SUDO:-0} == 1 ]]; then
  engine=(sudo -n docker)
fi
"${engine[@]}" compose version >/dev/null
"${engine[@]}" info >/dev/null
if [[ $mode == prepare ]]; then
  # Never read production secrets, start Compose services or publish a port here.
  "${engine[@]}" compose --env-file /dev/null -f compose.yaml config --quiet
  "${engine[@]}" compose --env-file /dev/null -f compose.yaml -f compose.shared-caddy.yaml config --quiet
  "${engine[@]}" build --tag adjutant-feedback:prepared .
  # Exercise the final non-root image. The test suite uses a local HTTP client,
  # throwaway databases and a simulated delivery function.
  "${engine[@]}" run --rm --init --interactive --pull=never --network=none --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=96m,mode=1777 \
    --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=96 --memory=256m \
    adjutant-feedback:prepared node --input-type=module < feedback.test.mjs
  echo 'Проверка пройдена. Приём отзывов выключен. Для запуска с доменом и вебхуком открой README.md.'
  exit 0
fi
if [[ -e .env || -e private/discord_webhook ]]; then
  echo 'Настройки уже существуют. Для обновления или смены вебхука открой README.md.' >&2
  exit 1
fi
read -r -p 'Домен для отзывов без https:// и пути, например feedback.example.org > ' domain
domain=${domain,,}
if [[ ${#domain} -gt 253 || ! $domain =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; then
  echo 'Некорректный домен.' >&2
  exit 1
fi
if [[ $mode == https ]]; then
  echo 'Caddy займёт порты 80 и 443. Если на них уже есть сайт, остановись и выбери --proxy.'
fi
read -r -s -p 'Вебхук закрытого канала Discord (ввод скрыт) > ' hook
printf '\n'
if [[ ! $hook =~ ^https://discord\.com/api/webhooks/[0-9]{10,22}/[a-zA-Z0-9._-]{20,}$ ]]; then
  echo 'Ожидается HTTPS-вебхук Discord без параметров.' >&2
  exit 1
fi
mkdir -p private
chmod 700 private
printf '%s\n' "$hook" > private/discord_webhook
unset hook
# The directory is private on the host. Compose mounts only this file for the non-root container.
chmod 444 private/discord_webhook
printf 'FEEDBACK_DOMAIN=%s\nCOMPOSE_FILE=compose.yaml:compose.%s.yaml\n' "$domain" "$mode" > .env
"${engine[@]}" compose config --quiet
"${engine[@]}" compose up -d --build --wait --wait-timeout 120
if [[ $mode == proxy ]]; then
  echo 'Добавь маршрут из nginx.conf.example в HTTPS-конфигурацию существующего сайта.'
elif [[ $mode == shared-caddy ]]; then
  echo 'Подключи действующий Caddy к сети adjutant-feedback-proxy. См. README.md и Caddyfile.shared.example.'
fi
printf 'Проверка без отправки отзыва: https://%s/healthz\n' "$domain"
printf 'Адрес для сборки клиента: https://%s/v1/feedback\n' "$domain"
