#!/usr/bin/env bash
# Agent Hands: поднимает виртуальный дисплей, оконный менеджер, звук и CDP-релей,
set -euo pipefail

PROFILE_DIR="${PROFILE_DIR:-/profile}"
RUN_UID="${RUN_UID:-1000}"
RUN_GID="${RUN_GID:-1000}"

# Первый запуск от root: чиним владельца профиля и снимаем stale-локи,
# дальше работаем от ubuntu (uid 1000).
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$PROFILE_DIR"
  # chown -R на 300 МБ при каждом старте не нужен: проверяем, есть ли чужие файлы.
  if find "$PROFILE_DIR" ! -user "$RUN_UID" -print -quit 2>/dev/null | grep -q .; then
    echo "[entrypoint] профиль: выставляю владельца ${RUN_UID}:${RUN_GID}"
    chown -R "${RUN_UID}:${RUN_GID}" "$PROFILE_DIR" 2>/dev/null || true
  fi
  rm -f "$PROFILE_DIR"/SingletonLock "$PROFILE_DIR"/SingletonCookie "$PROFILE_DIR"/SingletonSocket 2>/dev/null || true
  exec gosu ubuntu /entrypoint.sh "$@"
fi

export HOME=/home/ubuntu
export XDG_RUNTIME_DIR=/tmp/runtime-ubuntu
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"

# ---------- дисплей ----------
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 2>/dev/null || true
SCREEN="${XVFB_SCREEN:-1680x1050x24}"
echo "[entrypoint] Xvfb :99 ${SCREEN}"
Xvfb :99 -screen 0 "$SCREEN" -nolisten tcp -nolisten unix >/tmp/xvfb.log 2>&1 &
for _ in $(seq 1 50); do
  xdpyinfo -display :99 >/dev/null 2>&1 && break
  sleep 0.1
done
if ! xdpyinfo -display :99 >/dev/null 2>&1; then
  echo "[entrypoint] Xvfb не поднялся:"; cat /tmp/xvfb.log; exit 1
fi
export DISPLAY=:99

# Без WM/панели availHeight == screen.height и окно занимает экран пиксель-в-пиксель —
# это отдельный признак виртуального дисплея. Поэтому не «если есть», а обязательно.
command -v openbox >/dev/null || { echo "[entrypoint] нет openbox"; exit 1; }
openbox >/tmp/openbox.log 2>&1 &
sleep 0.6
command -v tint2 >/dev/null || { echo "[entrypoint] нет tint2"; exit 1; }
tint2 >/tmp/tint2.log 2>&1 &
sleep 0.6

# ---------- звук ----------
# Свой PulseAudio с null-sink/source: иначе enumerateDevices() пуст,
# а AudioContext падает на 44100 Гц.
pulseaudio -n --exit-idle-time=-1 \
  --load="module-native-protocol-unix socket=/tmp/pulse-socket auth-anonymous=1" \
  --load="module-null-sink sink_name=speakers rate=48000 channels=2 sink_properties=device.description=Speakers" \
  --load="module-null-source source_name=microphone rate=48000 channels=1" \
  --load="module-always-sink" >/tmp/pulse.log 2>&1 &
export PULSE_SERVER=unix:/tmp/pulse-socket
for _ in $(seq 1 40); do
  pactl info >/dev/null 2>&1 && break
  sleep 0.1
done
if ! pactl info >/dev/null 2>&1; then
  echo "[entrypoint] PulseAudio не поднялся:"; cat /tmp/pulse.log; exit 1
fi

# ---------- CDP ----------
# Brave слушает CDP только на 127.0.0.1. Для агента и просмотрщика — релей
# внутри docker-сети. В LAN порт не публикуется (см. compose).
if [ -n "${CDP_RELAY_PORT:-}" ]; then
  echo "[entrypoint] CDP relay container:${CDP_RELAY_PORT} -> 127.0.0.1:9222"
  socat TCP-LISTEN:"${CDP_RELAY_PORT}",fork,reuseaddr TCP:127.0.0.1:9222 >/tmp/socat.log 2>&1 &
fi

echo "[entrypoint] браузер: Brave"
exec /opt/brave.com/brave/brave "$@"
