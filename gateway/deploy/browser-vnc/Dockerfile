FROM debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    # Isolated X11 virtual display + minimal WM + RFB/VNC server + graceful Ctrl+Q helper
    xvfb \
    x11vnc \
    openbox \
    xclip \
    xdotool \
    # Firefox/Camoucat & Chromium GUI runtime libraries
    libgtk-3-0 \
    libdbus-glib-1-2 \
    libxt6 \
    libasound2t64 \
    libx11-xcb1 \
    libxcomposite1 \
    libxcursor1 \
    libxdamage1 \
    libxfixes3 \
    libxi6 \
    libxrandr2 \
    libxrender1 \
    libxss1 \
    libxtst6 \
    libpci3 \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    # Mesa OpenGL/EGL for genuine WebGL contexts inside virtual displays
    libegl1 \
    libgl1-mesa-dri \
    libgbm1 \
    # Latin, CJK, and Emoji fonts
    fonts-liberation \
    fonts-noto-color-emoji \
    fonts-wqy-zenhei \
    fontconfig \
    # Standard TLS + runtime helpers
    ca-certificates \
    dbus-x11 \
    procps \
    && rm -rf /var/lib/apt/lists/* \
    && fc-cache -f

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

EXPOSE 5900
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
