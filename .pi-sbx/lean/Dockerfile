# Ambiente enxuto do pi-sbx (perfil lean, adapter docker): Node e npm fixados como em package.json,
# as ferramentas do Contract do pi-sbx, gitleaks (Entry Points) e rtk (pi-rtk-optimizer reescreve comandos para `rtk ...`).
# python3, strace, openssh-client e patch: testes do tier ci os chamam no host.
FROM node:24.21.0-bookworm-slim
ARG GITLEAKS_VERSION=8.30.1
ARG RTK_VERSION=0.51.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git gh ripgrep fd-find bubblewrap python3 strace openssh-client patch \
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
