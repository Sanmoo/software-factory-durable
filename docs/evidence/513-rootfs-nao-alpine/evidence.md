# Prova #513: rootfs não-Alpine no gondolin e trecho sem RUN no lambda — resultado

Rubrica [rubric.json](rubric.json), aprovada em [approval.json](approval.json) antes da execução; perfil, preflight e
receita em [plan.md](plan.md). Execução do gondolin em 2026-12-06, neste host (QEMU 11.1.2, KVM), com os Guest assets
do manifesto `7b56e723…`. O código que dirigiu as VMs é descartável e fica na branch local
`prova/513-non-alpine-rootfs-code`.

**Estado:** parte gondolin executada; parte lambda pendente.

## Resultado por critério

| Critério | Resultado |
| --- | --- |
| `prep-build-export` | aprovado com ressalva: o build só passou com TCP direto para os hosts HTTPS do build (ver abaixo) |
| `gondolin-boot` | aprovado nas três bases, com os acréscimos listados; rejeitado para Debian e Fedora com os Dockerfiles como registrados |
| `gondolin-users-dockerd` | aprovado nas três bases (mesma condição do critério anterior) |
| `lambda-hooks` | pendente |
| `initramfs-requirements` | aprovado (tabela abaixo) |
| `dockerfiles-recorded` | os Dockerfiles não mudaram; Debian e Fedora precisaram de `kmod`, acrescentado por uma camada derivada só da prova |
| `cleanup` | pendente (fontes retidas até o fim da parte lambda) |

## Execuções no gondolin

Cada linha é uma VM de preparo (Alpine dos assets, `apk add docker-engine docker-cli docker-cli-buildx`, `dockerd`
`vfs`, `docker build`, `docker export`, `mkfs.ext4 -d`, `e2fsck -fn`), seguida de um boot do disco resultante.

| Base | Variante | Build | Base resolvida | `e2fsck -fn` | Boot |
| --- | --- | --- | --- | --- | --- |
| Alpine | rede só mediada | falhou: `TLS: server certificate not trusted` no `apk` | `alpine:3.23@sha256:469c9ea410b9…` | — | — |
| Alpine | TCP direto para `dl-cdn.alpinelinux.org:443`, sem módulos | ok | idem | ok | falhou: `sandboxfs mount not ready` |
| Alpine | idem, com `/lib/modules` | ok | idem | ok | ok, 3,0 s até o primeiro exec |
| Debian | rede só mediada (apt em HTTP), com `/lib/modules` | ok | `debian:trixie-slim@sha256:8aa5a7bf5a19…` | ok | falhou: `sandboxfs mount not ready` (sem `modprobe`) |
| Debian | + `kmod`, módulos `.ko.gz` | ok | idem | ok | falhou: `fuse`, `virtio_net`, `virtio_rng` não carregam |
| Debian | + `kmod`, módulos descomprimidos e `depmod` | ok | idem | ok | ok, 3,3 s |
| Fedora | rede só mediada | falhou: `Curl error (60)` no metalink | — | — | — |
| Fedora | TCP direto para `mirrors.fedoraproject.org:443`, + `kmod`, módulos descomprimidos | ok (3 falhas TLS em espelhos; o dnf terminou por outro espelho, não registrado qual) | `fedora:43@sha256:f01112b9a1f1…` | ok | ok, 2,8 s |

Nos três boots que deram certo, depois de `factory-agent hooks` receber `ready` e `run` com uma chave de sessão
descartável:

| Base | `id builder` | `id reviewer` | `sshd` | `docker info` | doctor no guest |
| --- | --- | --- | --- | --- | --- |
| Alpine 3.23.8 | `builder`, `docker` | só `reviewer` | `sshd -f /etc/ssh/factory_sshd_config` | 29.5.2, `overlayfs` | `met` |
| Debian 13 | `builder`, `docker` | só `reviewer` | idem | 26.1.5, `overlay2` | `met` |
| Fedora 43 | `builder`, `docker` | só `reviewer` | idem | 29.9.3, `overlayfs` | `met` |

O `terminate` respondeu `{}` nos três, com `marker: unarmed` (nenhum marcador armado pelo host, fora do escopo).
Kernel em todos: `6.18.58-0-virt`, o dos assets. Antes do agente, a prova montou `cgroup2` em `/sys/fs/cgroup`,
como o hook de guest do gondolin faz hoje.

## Requisitos que o initramfs e o `/init` impõem ao rootfs

| Requisito | Origem | Base | Quem provê |
| --- | --- | --- | --- |
| `/init` executável (o `ROOTFS_INIT_SCRIPT` do Gondolin) | initramfs: `exec switch_root /newroot /init` | inferido do script; todos os boots o usaram | a fábrica copia |
| `/bin/sh` POSIX | `#!/bin/sh` do `/init` | inferido; já está no Contrato | a imagem |
| `/usr/bin/sandboxd`, `sandboxfs`, `sandboxssh`, `sandboxingress` (ELF estáticos) | `/init` | inferido; todos os boots os usaram | a fábrica copia |
| `/lib/modules/6.18.58-0-virt` do kernel dos assets | `/init` carrega `virtio_rng`, `virtio_net` e `fuse` com `modprobe`; o initramfs só traz `ext4` e `virtio_blk` | observado: Alpine sem os módulos não sobe o `sandboxfs` | a fábrica copia |
| módulos descomprimidos, com `depmod` refeito | o `kmod` do Debian é `-ZLIB` e não lê `.ko.gz`; o do Fedora e o `busybox` do Alpine leem | observado: Debian com `kmod` e `.ko.gz` falha; descomprimidos, sobe | a fábrica, no preparo |
| `modprobe` no `PATH` do `/init` (`/usr/sbin:/usr/bin:/sbin:/bin`) | `/init` | observado: Debian sem `kmod` falha | **a imagem**: entra no Contrato (`kmod` no Debian e no Fedora; `busybox` no Alpine) |
| `mount`, `mkdir`, `ln`, `cat`, `tr`, `basename`, `mknod`, `chmod`, `seq`, `grep`, `sleep`, `cp`, `ls` | `/init` | inferido do script; as três bases os têm | a imagem; os que não estão no Contrato (`tr`, `basename`, `mknod`, `chmod`, `cp`, `ls`) entram nele |
| `ip`/`ifconfig`, `udhcpc`, `rngd`, `update-ca-certificates` | `/init`, opcionais | observado: Debian e Fedora não têm `ip` nem `udhcpc`, e a rede do guest funcionou (o initramfs já configura a interface) | ninguém |

## O que isso muda na spec #452

1. **Rede do build no gondolin.** O Gondolin intercepta HTTPS com a sua CA de MITM. O `dockerd` da VM de preparo confia
   nela, mas os `RUN` do Dockerfile usam o bundle de CAs da base e recusam o certificado: `apk` (HTTPS por padrão) e
   `dnf` (metalink HTTPS) falham; `apt` passa porque o Debian usa HTTP. "Rede HTTP(S) aberta" só vale com TCP direto,
   e o Gondolin 0.14.0 só aceita TCP direto por host explícito (`tcp.hosts`, sem curinga, com DNS sintético
   `per-host`). Sem uma saída TCP genérica na VM de preparo, um Dockerfile livre com downloads HTTPS não constrói no
   gondolin.
2. **A fábrica acrescenta ao rootfs exportado**: `/init`, os quatro `sandbox*` e os módulos do kernel descomprimidos
   com `depmod`. Nenhum vem do Dockerfile.
3. **O Contrato de ambiente ganha `modprobe`** e os utilitários do `/init` que ainda não estão nele.
4. A montagem de `cgroup2` antes do `dockerd` é um passo de boot da fábrica, não da imagem.

## Recursos e limpeza

Pendente: VMs fechadas ao fim de cada execução; discos e diretórios em `/var/tmp/p513/run1/` e as imagens
`p513-*` do Docker local continuam até o fim da parte lambda.
