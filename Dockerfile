# Build stage for Playwright dependencies (driver + chromium baked into the image)
#
# Microsoft no longer hosts the playwright-go driver zips (playwright.azureedge.net
# and cdn.playwright.dev both 404). A driver is only `node` + the playwright-core
# npm package, so we assemble it from npm instead. The version MUST match go.mod:
# playwright-go v0.5700.1 => driver 1.57.0 (it checks `cli.js --version`).
FROM ubuntu:22.04 AS playwright-deps
ARG PLAYWRIGHT_VERSION=1.57.0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && DRIVER=/root/.cache/ms-playwright-go/${PLAYWRIGHT_VERSION} \
    && mkdir -p "$DRIVER" /opt/browsers \
    && cd "$DRIVER" \
    && curl -fsSL "https://registry.npmjs.org/playwright-core/-/playwright-core-${PLAYWRIGHT_VERSION}.tgz" | tar -xz \
    && cp "$(command -v node)" "$DRIVER/node" \
    && "$DRIVER/node" "$DRIVER/package/cli.js" --version | grep -q "${PLAYWRIGHT_VERSION}" \
    && "$DRIVER/node" "$DRIVER/package/cli.js" install chromium \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Build stage
FROM golang:1.26.2-trixie AS builder
WORKDIR /app
COPY go.mod go.sum ./
COPY scrapemate-local/ ./scrapemate-local/
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -ldflags="-w -s" -o /usr/bin/google-maps-scraper

# Final stage
FROM debian:trixie-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
# Must point at the folder that directly contains `node` + `package/cli.js`.
# The pinned CLI (v0.5700.1 => 1.57.0) writes the driver to
# ~/.cache/ms-playwright-go/1.57.0, which is copied to /opt/ms-playwright-go/1.57.0 below.
ENV PLAYWRIGHT_DRIVER_PATH=/opt/ms-playwright-go/1.57.0

# Install runtime dependencies for Chromium
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libstdc++6 \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libdbus-1-3 \
    libxkbcommon0 \
    libatspi2.0-0 \
    libx11-6 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libpango-1.0-0 \
    libcairo2 \
    libasound2 \
    libx11-xcb1 \
    libxcb1 \
    libxcursor1 \
    libgtk-3-0 \
    libgdk-pixbuf-2.0-0 \
    libegl1 \
    libvulkan1 \
    fonts-liberation \
    xdg-utils \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

COPY --from=playwright-deps /opt/browsers /opt/browsers
COPY --from=playwright-deps /root/.cache/ms-playwright-go /opt/ms-playwright-go

RUN chmod -R 755 /opt/browsers \
    && chmod -R 755 /opt/ms-playwright-go

COPY --from=builder /usr/bin/google-maps-scraper /usr/bin/

ENTRYPOINT ["google-maps-scraper"]
