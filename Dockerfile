# The dev sandbox image: Debian Trixie with Node.js 24 and common build tools. Pinned by digest.
# A snapshot keeps the image it was taken from: sandboxes pick up a new image only after /reset.
FROM docker.io/library/node:24-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         bash ca-certificates coreutils curl git openssh-client procps \
         python3 python3-venv python3-pip build-essential \
    && rm -rf /var/lib/apt/lists/*

# The browser lives here, next to the terminal's files, not in the agent's own container. Playwright for
# Node and for Python at one version, so both use the same Chromium build under /opt/ms-playwright;
# `playwright install --with-deps` adds the libraries and fonts that build links against.
# `chromium` (also chromium-browser, google-chrome) is that build with --no-sandbox: commands run as root,
# and Chromium refuses to start as root without it.
ARG PLAYWRIGHT_VERSION=1.64.0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    NODE_PATH=/usr/local/lib/node_modules
RUN npm install -g "playwright@${PLAYWRIGHT_VERSION}" \
    && pip3 install --no-cache-dir --break-system-packages "playwright==${PLAYWRIGHT_VERSION}" \
    && apt-get update \
    && playwright install --with-deps chromium \
    && apt-get install -y --no-install-recommends fonts-liberation fonts-dejavu-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/* /root/.npm /root/.cache \
    && chrome="$(ls /opt/ms-playwright/chromium-*/chrome-linux*/chrome | head -1)" \
    && test -x "$chrome" \
    && printf '#!/bin/sh\nexec %s --no-sandbox --disable-dev-shm-usage "$@"\n' "$chrome" > /usr/local/bin/chromium \
    && chmod +x /usr/local/bin/chromium \
    && ln -s chromium /usr/local/bin/chromium-browser && ln -s chromium /usr/local/bin/google-chrome \
    && printf 'export PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright\nexport NODE_PATH=/usr/local/lib/node_modules\n' > /etc/profile.d/browser.sh
# The browser has to work in the image as built, the way a command reaches it: a login shell, as root.
RUN bash -lc 'chromium --headless --dump-dom "data:text/html,<h1>browser-ok</h1>" 2>/dev/null | grep -q browser-ok' \
    && bash -lc 'python3 -c "from playwright.sync_api import sync_playwright as p; c=p().start(); b=c.chromium.launch(); g=b.new_page(); g.set_content(\"<h1>py-ok</h1>\"); assert g.pdf(); b.close(); c.stop()"' \
    && bash -lc "node -e \"require('playwright').chromium.launch().then(async b=>{const p=await b.newPage();await p.setContent('ok');await p.screenshot();await b.close()})\""

RUN mkdir -p /workspace /etc/docker /usr/local/share/ca-certificates \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
         docker.io docker-buildx docker-compose containerd iptables fuse-overlayfs \
    && rm -rf /var/lib/apt/lists/* \
    && printf '{\n  "storage-driver": "overlay2",\n  "exec-opt": ["native.cgroupdriver=cgroupfs"],\n  "iptables": false,\n  "ip6tables": false,\n  "ip-forward": false,\n  "log-driver": "json-file",\n  "log-opts": {\n    "max-size": "10m",\n    "max-file": "3"\n  },\n  "builder": {\n    "gc": {\n      "enabled": true,\n      "defaultKeepStorage": "2GB"\n    }\n  }\n}\n' > /etc/docker/daemon.json \
    && printf '#!/bin/sh\nset -e\nif /usr/bin/docker info >/dev/null 2>&1; then\n  exit 0\nfi\nstart_dockerd() {\n  driver_flag="$1"\n  rm -f /var/run/docker.pid /var/run/docker.sock\n  nohup /usr/bin/dockerd $driver_flag >/var/log/dockerd.log 2>&1 &\n  pid=$!\n  i=0\n  while [ "$i" -lt 30 ]; do\n    if [ -S /var/run/docker.sock ] && /usr/bin/docker info >/dev/null 2>&1; then\n      return 0\n    fi\n    if ! kill -0 "$pid" 2>/dev/null; then\n      return 1\n    fi\n    i=$((i + 1))\n    sleep 0.5\n  done\n  return 1\n}\nstart_dockerd "" || start_dockerd "--storage-driver=vfs"\n' > /usr/local/bin/ensure-dockerd \
    && printf '#!/bin/sh\nset -e\n/usr/local/bin/ensure-dockerd\nexec /usr/bin/docker "$@"\n' > /usr/local/bin/docker \
    && printf '#!/bin/sh\nif [ -f /etc/cloudflare/certs/cloudflare-containers-ca.crt ]; then\n  cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/cloudflare-container.crt\n  update-ca-certificates >/dev/null 2>&1 || true\nfi\n' > /usr/local/bin/trust-cf-ca.sh \
    && chmod +x /usr/local/bin/ensure-dockerd /usr/local/bin/docker /usr/local/bin/trust-cf-ca.sh \
    && printf 'export NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt\nexport SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt\n' > /etc/profile.d/cf-ca.sh
# Browser-based VS Code (coder/code-server), lazy-started on port 3000 only when opened via code subdomain.
# Bundles GitHub.copilot-chat (native Chat + Custom Endpoints via chatLanguageModels.json + optional Copilot sign-in).
ARG CODE_SERVER_VERSION=4.151.0
ARG CODE_SERVER_SHA256=91df6a8166151ff511b353a9e6b55eb07ac510c72f22d1ec2b6283e97a3bdd1a
ARG ANTIGRAVITY_EXT_ID=Google.google-antigravity
ENV AF_SANDBOX_RELAY_URL=http://sandbox-ctl.internal \
    AF_CODE_USER_DATA_DIR=/root/.local/share/code-server \
    NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
RUN mkdir -p /opt/code-server /root/.local/share/code-server/User/globalStorage /root/.local/share/code-server/Machine /root/.local/share/code-server/extensions \
    && (trap 'rm -f /tmp/code-server.tar.gz' EXIT; \
        curl -fsSL -o /tmp/code-server.tar.gz "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-amd64.tar.gz" \
        && printf '%s  /tmp/code-server.tar.gz\n' "${CODE_SERVER_SHA256}" | sha256sum -c - \
        && tar -xzf /tmp/code-server.tar.gz -C /opt/code-server --strip-components=1) \
    && test -x /opt/code-server/bin/code-server \
    && test -f /opt/code-server/lib/vscode/extensions/copilot/package.json \
    && printf '%s\n' "${CODE_SERVER_VERSION}" > /opt/code-server/.af-version \
    && printf '{\n  "workbench.colorTheme": "Default Dark Modern",\n  "security.workspace.trust.enabled": false,\n  "chat.editor.preferCopilotHarness": false,\n  "chat.defaultToCopilotHarness": false,\n  "chat.editor.localAgent.enabled": true,\n  "chat.byokUtilityModelDefault": "mainAgent",\n  "search.exclude": {\n    "**/.secrets/**": true,\n    "**/node_modules/**": true\n  },\n  "files.watcherExclude": {\n    "**/.secrets/**": true,\n    "**/node_modules/**": true\n  }\n}\n' > /root/.local/share/code-server/User/settings.json \
    && cp /root/.local/share/code-server/User/settings.json /root/.local/share/code-server/Machine/settings.json \
    && python3 -c 'import sqlite3; con = sqlite3.connect("/root/.local/share/code-server/User/globalStorage/state.vscdb"); con.execute("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)"); con.execute("INSERT INTO ItemTable (key, value) VALUES (?, ?)", ("builtinChatExtensionEnablementMigration", "true")); con.commit(); con.close()' \
    && /opt/code-server/bin/code-server \
         --user-data-dir /root/.local/share/code-server \
         --extensions-dir /root/.local/share/code-server/extensions \
         --install-extension "${ANTIGRAVITY_EXT_ID}" \
    && printf 'export OPENAI_BASE_URL="https://${AI_PROXY_HOSTNAME:-cf-aig-proxy.dev}/v1"\nexport OPENAI_API_KEY=sandbox-proxy\n' > /etc/profile.d/ai-proxy.sh
COPY vscode-ext/af-sandbox-ttl /opt/code-server/lib/vscode/extensions/af-sandbox-ttl

# Pinned Antigravity CLI (shared by `agy --hub` and Google.google-antigravity in code-server).
# Bump AGY_VERSION, AGY_TARBALL_URL, and AGY_TARBALL_SHA512 together when updating.
ARG AGY_VERSION=1.6.4
ARG AGY_TARBALL_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-x64/cli_linux_x64.tar.gz
ARG AGY_TARBALL_SHA512=ec5844c3130cd78b9ccdb10ec9bf6f6ec960933b4cc3efe7c23c6a80b4635591d2a4b3cc9d8e25c5afe0b60adddca3452cbea67112bade42f09240ad5e1d3272
RUN (trap 'rm -rf /tmp/agy.tar.gz /tmp/agy-extract' EXIT; \
     mkdir -p /tmp/agy-extract /usr/local/lib/af-hub /root/.gemini/config/skills/hermes-kanban/references \
     && curl -fsSL -o /tmp/agy.tar.gz "${AGY_TARBALL_URL}" \
     && printf '%s  /tmp/agy.tar.gz\n' "${AGY_TARBALL_SHA512}" | sha512sum -c - \
     && tar -xzf /tmp/agy.tar.gz -C /tmp/agy-extract \
     && install -m 0755 /tmp/agy-extract/antigravity /usr/local/bin/agy \
     && printf '%s\n' "${AGY_VERSION}" > /usr/local/bin/.af-agy-version) \
    && /usr/local/bin/agy --version

COPY --chmod=0755 container/af-agy-hub-relay.mjs /usr/local/lib/af-hub/af-agy-hub-relay.mjs
COPY --chmod=0755 container/af-hermes-kanban-mcp.mjs /usr/local/lib/af-hub/af-hermes-kanban-mcp.mjs
COPY container/skills/hermes-kanban /root/.gemini/config/skills/hermes-kanban
RUN node -e 'const fs=require("fs"),p="/root/.gemini/config/mcp_config.json";let cfg={};try{const raw=fs.readFileSync(p,"utf8").trim();if(raw)cfg=JSON.parse(raw);}catch{}if(!cfg.mcpServers||typeof cfg.mcpServers!=="object")cfg.mcpServers={};cfg.mcpServers["hermes-kanban"]={command:"node",args:["/usr/local/lib/af-hub/af-hermes-kanban-mcp.mjs"]};fs.mkdirSync("/root/.gemini/config",{recursive:true});fs.writeFileSync(p,JSON.stringify(cfg,null,2)+"\n");'

WORKDIR /root
CMD ["sleep", "infinity"]
