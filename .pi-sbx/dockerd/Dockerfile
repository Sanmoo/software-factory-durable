# Ambiente lean mais dockerd, exigido pelo adapter daytona (que o constrói em linux/amd64).
# No daytona, / é overlayfs, e o Sandbox.remove recusa árvores nele (st_dev de diretório e arquivo diferem): rodar os
# Entry Points com TMPDIR curto num ext4, por exemplo `mount --bind /var/lib/docker/t /t` e TMPDIR=/t.
FROM node:24.21.0-bookworm-slim
ARG GITLEAKS_VERSION=8.30.1
ARG RTK_VERSION=0.51.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git gh ripgrep fd-find bubblewrap python3 strace openssh-client patch docker.io \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && npm install -g npm@11.19.0
# gitleaks fixado como em mise.toml; o test-runner o acha por FACTORY_GITLEAKS.
RUN arch=$(dpkg --print-architecture | sed 's/amd64/x64/') \
 && curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${arch}.tar.gz" \
    | tar -xz -C /usr/local/bin gitleaks \
 && gitleaks version
ENV FACTORY_GITLEAKS=/usr/local/bin/gitleaks
RUN case "$(uname -m)" in \
      x86_64) t=x86_64-unknown-linux-musl ;; \
      aarch64) t=aarch64-unknown-linux-gnu ;; \
      *) echo "rtk: unsupported arch $(uname -m)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/rtk-ai/rtk/releases/download/v${RTK_VERSION}/rtk-$t.tar.gz" | tar -xz -C /usr/local/bin rtk
