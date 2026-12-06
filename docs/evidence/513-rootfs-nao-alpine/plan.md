# Prova #513: rootfs não-Alpine no gondolin e trecho sem RUN no lambda — plano

Ensaio da spec #452, seguindo os [guardrails de provas e ensaios](../../agents/experiment-proofs.md). Rubrica:
[rubric.json](rubric.json). Este arquivo cobre os passos de antes do consumo: perfil, preflight, retenção e
integração.

**Estado:** rubrica aprovada em [approval.json](approval.json) e consumo autorizado pelo Operador em 2026-12-06. Resultado em
[evidence.md](evidence.md).

## Dockerfiles

São os três de [dockerfiles/](dockerfiles), base dos exemplos da documentação. Nenhum fixa o `FROM` por digest; o
ensaio registra o digest resolvido de cada base.

| Base | Arquivo | sha256 |
| --- | --- | --- |
| Debian | [debian/Dockerfile](dockerfiles/debian/Dockerfile) | `d458d9d49a2ca60bb21005fc2cd9a95edc127524314df0c5c22d76d0149b7eba` |
| Alpine | [alpine/Dockerfile](dockerfiles/alpine/Dockerfile) | `87ba1b07ae4faa92dde8da6cbb3c1dd0435b786ad50c124a8bed2e82d77c4843` |
| Fedora | [fedora/Dockerfile](dockerfiles/fedora/Dockerfile) | `613ffc8cabb35dafcb9c2f890268c9f54e764eb28845cb9d6bc072264379959c` |

## Perfil

| Item | Valor |
| --- | --- |
| Referência | `origin/main` em 2026-12-06 (commit registrado na evidência da execução) |
| Go | 1.27.4 (`mise.toml`), `CGO_ENABLED=0 -trimpath` |
| `factory-agent` linux-amd64 | compilado da referência; sha256 registrado na execução |
| `factory-agent` linux-arm64 | idem, para o lambda |
| SDK do Gondolin | `@earendil-works/gondolin` 0.14.0 |
| Guest assets | buildId `f59d9a69-1f62-57e0-a392-6800d3dd021d`, manifesto sha256 `7b56e7234722541172922626b0d136b5924ae847ce39dcbd09cbe3079e091340`; Alpine 3.23.7, kernel `6.18.58-0-virt`, x86_64 |
| VMM | QEMU 11.1.2, KVM, `cpu: host`, neste host |
| Node | 24.21.0 (`.node-version`) |
| Lambda | perfil de aceite: us-east-1, arm64, 1 GB de baseline, na conta de aceite; o perfil nomeado e a identidade (`sts get-caller-identity`, sem extrair credenciais) são registrados no início da execução |

Autorização de recursos, consumo e cleanup: dada pelo Operador em 2026-12-06, com o teto de "Consumo proposto".

## Preflight local (feito, sem consumo)

Com o Docker do laptop, como no uso local do doctor em [environment-contract.md](../../environment-contract.md): `docker build` de
cada contexto e `factory-agent doctor` dentro da imagem, com `--privileged`. É preparação validada, não aceite: o kernel
foi o do host, não o dos Guest assets, e a arquitetura foi só amd64.

| Base | Contrato | git | gh | docker/dockerd | sshd | python3 | bash |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Debian (trixie) | `met` | 2.47.3 | 2.46.0 | 26.1.5 | 10.0 | 3.13.5 | 5.2.37 |
| Alpine 3.23 | `met` | 2.52.1 | 2.83.0 | 29.5.2 | 10.2 | 3.12.16 | 5.3.3 |
| Fedora 43 | `met` | 2.56.1 | 2.87.3 | 29.9.3 | 10.0 | 3.14.10 | 5.3.0 |

O preflight achou dois defeitos dos primeiros rascunhos, corrigidos antes da rubrica:

- Debian trixie separou a CLI do daemon: `docker.io` não traz mais `/usr/bin/docker`, e é preciso o pacote `docker-cli`.
  O doctor acusou `docker missing`.
- Fedora sem dependências fracas instala só o `iptables-legacy`, e o `dockerd` falhou ao criar a chain `nat`
  ("Table does not exist (do you need to insmod?)"). Com `iptables-nft`, ele sobe. O mesmo tipo de falha é esperado no
  gondolin se o kernel dos Guest assets não tiver os módulos de netfilter carregáveis no rootfs (ver hipóteses abaixo).

Leitura dos Guest assets, também sem boot:

- O initramfs monta `/dev/vda` (ext4, por padrão) em `/newroot` e faz `exec switch_root /newroot /init`. Logo, o rootfs
  precisa de `/init` executável e de um `/bin/sh` para rodá-lo.
- O `/init` do rootfs dos assets (9919 bytes, `#!/bin/sh`) é o `ROOTFS_INIT_SCRIPT` embutido no SDK 0.14.0. A prova
  copia o dos assets.
- `sandboxd`, `sandboxfs`, `sandboxssh` e `sandboxingress` em `/usr/bin` do rootfs dos assets são ELF x86-64 estáticos:
  podem ser copiados para outra base sem depender da libc dela.
- Os módulos do kernel estão em `/lib/modules/6.18.58-0-virt` do rootfs dos assets e, em parte, no initramfs. Um rootfs
  Debian ou Fedora não os traz.

## Hipóteses a observar (critério `initramfs-requirements`)

Cada uma vira observada ou refutada na execução; nenhuma entra no Contrato de ambiente sem observação.

1. O rootfs precisa de `/init` dos assets, de `/bin/sh` e das ferramentas que esse `/init` chama sob `set -eu` sem
   `|| true` (por exemplo `mount`, `mkdir`, `cat`, `tr`, `seq`, `grep`, `sleep`).
2. O rootfs precisa dos quatro binários `sandbox*` em `/usr/bin` (a fábrica os copia; o Dockerfile não).
3. Sem `/lib/modules/6.18.58-0-virt`, o que o kernel não tem embutido não carrega: provável falha do `dockerd` (bridge,
   `nf_tables`/`iptables`, `veth`, `overlay`). Variantes a testar, nesta ordem: copiar os módulos dos assets para o
   rootfs; e, se não bastar, `dockerd` com o driver `vfs`.
4. O `/init` chama `update-ca-certificates` quando existe; no Fedora ele não existe (é `update-ca-trust`), e o bundle
   da MITM do Gondolin pode não ser instalado. Isso só importa para a rede do guest e é registrado, não corrigido.

## Execução proposta (fase 2, depende de aprovação e autorização)

O código é descartável, fica na branch local `prova/513-non-alpine-rootfs-code` e não entra em `main`. Ele compõe o SDK
do Gondolin e as funções de produção do lambda, sem alterá-las.

**gondolin**, para cada base, numa VM de preparo sobre os Guest assets sem alteração, com disco raiz qcow2 descartável
e saída HTTP(S) aberta:

1. Instalar `docker` com `apk` no guest e subir o `dockerd` (driver `vfs`).
2. Receber o contexto `.factory/` (só o Dockerfile) e rodar `docker build`.
3. `docker create` + `docker export` para um diretório; acrescentar o que a hipótese em teste exige (lista exata
   registrada); `mkfs.ext4 -d` num arquivo; `e2fsck -fn`; entregar o disco ao host por um diretório do host montado no guest.
4. No host, `qemu-img convert` para qcow2 e boot com o mesmo kernel e initramfs (`imagePath` dos assets,
   `rootDiskPath` = o disco novo).
5. `vm.exec`: `/etc/os-release`, `uname -r`; subir `factory-agent hooks` só em loopback e mandar `run` com uma chave de
   sessão descartável; depois `id builder`, `id reviewer`, `docker info` e `factory-agent doctor`.
6. Parar o guest e fechar a VM.

**lambda**, para cada base: montar o contexto com `renderFactoryDirectoryImage` (o Dockerfile da base mais o trecho sem
`RUN`), criar a imagem pelo serviço, dar um boot, chamar `ready`, `run` e `terminate` como o adapter faz, e ler o log de
hooks e `/var/log/factory-done`. A verificação de contrato (run com `{"doctor":true}`) entra se couber no mesmo boot.

### Consumo proposto

Teto para autorizar, ajustável pelo Operador:

- lambda: no máximo 6 builds de imagem (3 bases, 1 nova tentativa cada) e 6 MicroVMs, somando no máximo 1 MicroVM-hora;
  todos os recursos com a tag da prova.
- gondolin: VMs locais neste host, no máximo 4 GiB de RAM e 2 vCPUs por vez, uma de cada vez; discos em `/var/tmp/p513/`
  (cerca de 3 GiB por base no pico).
- Rede: downloads públicos de imagens base e pacotes (Docker Hub, `deb.debian.org`, mirrors do Fedora e do Alpine).

Esgotado o teto, a execução para e registra o que falta; o teto não é reaberto editando este arquivo.

## Retenção

- **Fontes:** logs dos builds, saída dos `vm.exec`, log de hooks e `/var/log/factory-*.log` dos guests, respostas do
  serviço do lambda, discos e imagens.
- **Diretório de evidência:** novo, privado, fora da worktree e da área do guest: `/var/tmp/p513/evidence-<carimbo>/`,
  escrito por `finalizeProof` (`stop`, `collect`, `sanitize`, `assess`, `remove`).
- **Sanitização:** sem chaves (a chave de sessão e a chave de host são descartáveis e não saem do guest), sem
  credenciais da AWS, ID de conta mascarado nos ARNs e saídas de build cortadas à cauda limitada.
- **Remoção:** depois de `evidence.json` verificado: VMs fechadas, discos e imagens Docker locais apagados, imagens e
  MicroVMs da tag da prova terminadas e removidas no lambda. `remove` não toca recursos sem a tag nem o diretório de
  evidência. Uma falha de avaliação não impede a remoção; uma cessação não confirmada impede.

## Integração

- Vão para `main`, por PR: esta pasta (`rubric.json`, `approval.json`, este plano, `evidence.md` com o resultado por
  critério e a tabela de requisitos do initramfs) e os três Dockerfiles.
- O código descartável fica na branch local `prova/513-non-alpine-rootfs-code` e não é publicado sem autorização.
- O resultado é comentado em #513 e em #452.
