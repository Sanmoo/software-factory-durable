# Prova #513: rootfs não-Alpine no gondolin e trecho sem RUN no lambda — resultado

Rubrica [rubric.json](rubric.json), aprovada em [approval.json](approval.json) antes da execução; perfil, preflight e
receita em [plan.md](plan.md). Execução em 2026-12-06: o gondolin neste host (QEMU 11.1.2, KVM), com os Guest assets do
manifesto `7b56e723…`; o lambda na conta de aceite, us-east-1, arm64, numa instalação descartável `p513`. O código que
dirigiu as execuções é descartável e fica na branch local `prova/513-non-alpine-rootfs-code`.

Registros sanitizados do `finalizeProof` em [records/](records): `evidence.json`, `assessment.json`, `cleanup-intent.json`
e `cleanup.json`. Uma primeira chamada recusou a cessação por um falso positivo da própria verificação (o `pgrep` casava
com o shell que o rodava) e não removeu nada: [records/first-attempt-failure.json](records/first-attempt-failure.json).

## Resultado por critério

| Critério | Resultado | Por quê |
| --- | --- | --- |
| `prep-build-export` | `rejected` | Com a rede HTTP(S) que o Gondolin oferece (mediada), Alpine e Fedora não constroem. Só passaram com TCP direto para hosts nomeados. |
| `gondolin-boot` | `rejected` | Debian e Fedora, como registrados, não dão boot: falta `modprobe`. Com `kmod`, acrescentado numa camada derivada só da prova, as três bases dão boot. |
| `gondolin-users-dockerd` | `approved` | Nos três boots que deram certo. |
| `lambda-hooks` | `approved` | As três bases. |
| `initramfs-requirements` | `approved` | Tabela abaixo. |
| `dockerfiles-recorded` | `approved` | Os sha256 não mudaram. |
| `cleanup` | `inconclusive` na avaliação, que vem antes da remoção por construção; `cleanup.json`: `completed` | Ver "Recursos e limpeza". |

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

## Execuções no lambda

Cada base passou pelo Prepare de produção (`prepareLambdaImage`, compilado da referência): o contexto é o Dockerfile da
base seguido do trecho da fábrica, o serviço constrói a imagem e uma MicroVM de verificação roda o doctor
(`run` com `{"doctor":true}`). Depois, uma MicroVM comum recebeu `run` com uma chave de sessão descartável, o host entrou
por SSH sobre WebSocket como `builder` e a MicroVM foi terminada com `terminateAndConfirm`.

O Dockerfile enviado termina, nas três bases, com o trecho abaixo, sem `RUN`:

```dockerfile
COPY --chmod=0755 .factory-agent/factory-agent /opt/factory/factory-agent
USER root
ENTRYPOINT []
CMD ["/opt/factory/factory-agent", "hooks"]
```

| Base | Prepare (build + verificação) | Base resolvida | Doctor na verificação | `RUNNING` após | `/var/log/factory-done` | `id builder` / `id reviewer` | `docker info` | Fim |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Alpine 3.23.8 | 153 s | `sha256:469c9ea410b9…` | `met` | 5,0 s | `boot-done pull=0` | `docker` / sem grupo | 29.5.2, `overlayfs` | `TERMINATED`, `Success.` |
| Debian 13 | 218 s | `sha256:8aa5a7bf5a19…` | `met` | 2,1 s | idem | idem | 26.1.5, `overlay2` | idem |
| Fedora 43 | 192 s | `sha256:f01112b9a1f1…` | `met` | 6,5 s | idem | idem | 29.9.3, `overlayfs` | idem |

Kernel do guest: `6.1.166-24.303.amzn2023.aarch64`. No lambda os Dockerfiles registrados passam sem `kmod`: o kernel é
do serviço, e o `/init` do Gondolin não existe ali.

Sobre os hooks: o log do agente que o serviço guarda no CloudWatch (`/aws/lambda-microvms/<imagem>`) só traz as linhas
`{"hook":"ready"}` das MicroVMs que o serviço sobe ao criar a imagem; das MicroVMs da prova não há log do agente. O `run`
fica provado pelo efeito (o boot que só ele dispara terminou, com usuários, `sshd` e `dockerd`), e o `terminate` pelo
estado final do serviço (`TERMINATED`, `Success.`), não por uma linha do agente.

Consumo: 3 builds de imagem e 6 MicroVMs (3 de verificação e 3 boots), todas `TERMINATED`, cada uma por poucos minutos;
dentro do teto de [plan.md](plan.md).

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

Criados: no lambda, a stack `factory-p513` (bucket de artefatos e as roles `factory-p513-operation` e
`factory-p513-build`), 3 imagens `factory-p513-*`, 6 MicroVMs, 3 grupos de log e credenciais temporárias de 1 h da role
de operação num diretório privado; neste host, discos e saídas em `/var/tmp/p513/run1` e `run2`, e as imagens Docker
`p513-*`. O `~/.aws/config` recebeu um perfil por alguns minutos e voltou byte a byte ao original (o perfil `default` é
de root e não assume roles).

Removidos pelo `remove` do `finalizeProof`, depois de a evidência estar gravada, e conferidos à parte: imagens
(listagem sem `factory-p513-*`), objetos do bucket, grupos de log (0), a stack (`does not exist`), as roles
(`NoSuchEntity`), o bucket (404), as imagens Docker locais (0), as credenciais e os diretórios de execução. Ficam os dois
diretórios de evidência em `/var/tmp/p513/`, cuja cópia está em [records/](records). Nenhum recurso de outra frente na
mesma conta foi tocado.
