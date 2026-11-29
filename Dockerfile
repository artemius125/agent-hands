# Agent Hands — Brave в контейнере.
FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl locales tzdata dumb-init socat xvfb \
      libpulse0 libasound2t64 \
      libx11-6 libx11-xcb1 libxcb1 libxcomposite1 libxdamage1 libxext6 \
      libxfixes3 libxrandr2 libxkbcommon0 libxss1 libxtst6 libcups2 libdrm2 \
      libgbm1 libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 \
      libpango-1.0-0 libcairo2 libcairo-gobject2 libgtk-3-0t64 \
      libglvnd0 libgl1 libglx0 libegl1 libgles2 libgl1-mesa-dri libglx-mesa0 \
      fonts-liberation fonts-dejavu-core fonts-noto-color-emoji fonts-noto-core \
      fonts-ubuntu fonts-symbola \
      x11-utils pulseaudio pulseaudio-utils gosu openbox tint2 xdg-utils \
    && rm -rf /var/lib/apt/lists/*

# Русская локаль и часовой пояс по умолчанию.
RUN sed -i 's/^# *\(ru_RU.UTF-8\)/\1/' /etc/locale.gen && locale-gen
ENV LANG=ru_RU.UTF-8 LANGUAGE=ru_RU:ru LC_ALL=ru_RU.UTF-8 TZ=Etc/UTC

# Brave ставим из официального .deb, закреплённого по версии.
# brave-keyring нужен только apt-репозиторию, для запуска не требуется;
# xdg-utils нужен postinst-скрипту (xdg-icon-resource).
ARG BRAVE_VERSION=1.100.59
RUN curl -fsSL -o /tmp/brave.deb \
      "https://github.com/brave/brave-browser/releases/download/v${BRAVE_VERSION}/brave-browser_${BRAVE_VERSION}_amd64.deb" \
    && dpkg -i --force-depends /tmp/brave.deb >/tmp/brave-install.log 2>&1 || true; \
    rm -f /tmp/brave.deb; \
    test -x /opt/brave.com/brave/brave; \
    /opt/brave.com/brave/brave --version

# Частота PulseAudio по умолчанию 48 кГц — иначе AudioContext уходит в 44100
# и это выдаёт контейнер без звуковой карты.
RUN sed -i -E 's/^;?[[:space:]]*default-sample-rate[[:space:]]*=.*/default-sample-rate = 48000/' /etc/pulse/daemon.conf \
    && grep -E '^default-sample-rate' /etc/pulse/daemon.conf

COPY entrypoint.sh /entrypoint.sh
RUN chmod 0755 /entrypoint.sh

WORKDIR /home/ubuntu
ENV HOME=/home/ubuntu DISPLAY=:99

# Никаких --headless и --enable-automation: браузер должен выглядеть обычным.
# llvmpipe в блоклисте, поэтому WebGL включаем явно (--ignore-gpu-blocklist).
CMD ["--no-sandbox", \
     "--remote-debugging-port=9222", \
     "--remote-debugging-address=127.0.0.1", \
     "--user-data-dir=/profile", \
     "--password-store=basic", \
     "--no-first-run", \
     "--no-default-browser-check", \
     "--window-size=1600,900", \
     "--window-position=40,40", \
     "--ozone-platform=x11", \
     "--use-gl=angle", \
     "--use-angle=gl", \
     "--ignore-gpu-blocklist", \
     "--disable-dev-shm-usage", \
     "--disable-features=TranslateUI,MediaRouter", \
     "about:blank"]

ENTRYPOINT ["/usr/bin/dumb-init", "--", "/entrypoint.sh"]

# liveness: CDP отвечает на loopback. Порты наружу не публикуются.
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD curl -fsS http://127.0.0.1:9222/json/version >/dev/null || exit 1
