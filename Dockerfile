# Ambiente da Remote Workstation (Sanmoo/remote-workstation): a ferramenta acrescenta a própria camada
# (herdr, Claude Code, tailscale, sshd, Docker) sobre esta imagem. Só o Dockerfile vai para o build:
# nada do repositório é copiado; a Estação clona o repositório no boot.
# Base Debian (apt, glibc), exigida pela camada da ferramenta. Node e npm fixados como em package.json.
FROM node:24.21.0-bookworm
USER root
ARG GITLEAKS_VERSION=8.30.1
RUN apt-get update && apt-get install -y --no-install-recommends ripgrep bubblewrap \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g npm@11.19.0
# gitleaks fixado como em mise.toml; o test-runner o acha por FACTORY_GITLEAKS (sem mise na Estação).
RUN arch=$(dpkg --print-architecture | sed 's/amd64/x64/') \
    && curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${arch}.tar.gz" \
       | tar -xz -C /usr/local/bin gitleaks \
    && gitleaks version
ENV FACTORY_GITLEAKS=/usr/local/bin/gitleaks
