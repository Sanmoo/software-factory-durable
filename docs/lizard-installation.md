# Instalação Lizard (adapter `lizard`)

O adapter `lizard` roda cada boot num Sandbox da Lizard, na conta e no projeto do Operador, com a API key dele. Ele entra como mais
uma entrada de `sandboxes`, com o seu `concurrency`, ao lado do `lambda` e do `daytona` ou sozinho: a capacidade da instalação é a
soma dos Slots, e a escolha do adapter de cada Trabalho e a Migração seguem a
[ADR 0011](adr/0011-installation-combines-sandbox-adapters.md). A decisão do adapter está na
[ADR 0025](adr/0025-lizard-adapter-rootfs-in-snapshot-and-boot-in-chroot.md): o ambiente do repositório vira um snapshot do projeto, e
o boot restaura o snapshot e roda o agente num `chroot`.

Para o Developer nada muda: a mesma Declaração de ambiente (`.factory/Dockerfile`), o mesmo
[Contrato de ambiente](environment-contract.md), as mesmas ferramentas, os mesmos usuários `builder` e `reviewer` e o mesmo canal.

Os mesmos requisitos de repositório da [instalação Lambda](lambda-installation.md) valem aqui, a começar pela branch base protegida: o
Builder tem o token de escrita durante a Execução, e quem impede escrita fora da branch do Trabalho é a proteção do repositório.

## 1. A conta e o projeto

1. Crie a conta na Lizard e, nela, **um projeto dedicado a esta instalação** (recomendado). O projeto não é só organização: a
   Factory só cria Sandboxes e snapshots no projeto que `projectId` nomeia, e um snapshot só restaura no projeto e na região em que
   foi tirado. Um projeto por instalação deixa a conta de Slots, os snapshots e os Sandboxes de cada fábrica separados; um projeto
   compartilhado funciona, mas cada Factory passa a enxergar a lista do outro (as labels da Installation dizem o que é de quem, e
   nada de outra instalação é apagado).
2. Anote o **id do projeto** (a API também aceita o slug e o nome): é o valor de `projectId`.
3. Escolha a **região** dos Sandboxes, no catálogo da Lizard; `us-east-1` é o padrão do perfil.

## 2. Arquivo da API key

A key fica num arquivo sob `credentials/` da instalação, e a configuração nomeia o arquivo, nunca a key. O arquivo precisa ser um
arquivo regular do usuário da Factory, com modo `600`, dentro de `credentials/` (criado pelo `setup` com modo `700`), com a key
sozinha numa linha:

```sh
(umask 077 && printf '%s\n' "$LIZARD_API_KEY" > /caminho/privado/factory/credentials/lizard-api-key)
```

Um perfil com a key escrita num campo é recusado, e a recusa nunca repete o valor.

## 3. `config.yaml`

```yaml
sandboxes:
  - adapter: lambda
    concurrency: 1
    schemaVersion: 1
    awsProfile: factory
    installation: acme
  - adapter: lizard
    concurrency: 2                      # Slots do lizard, obrigatório
    schemaVersion: 1
    installation: acme                  # rotula os Sandboxes e prefixa os snapshots, obrigatório
    apiKeyFile: credentials/lizard-api-key # obrigatório
    projectId: proj_acme                # obrigatório: o projeto da instalação
```

| Campo | Default | Observação |
| --- | --- | --- |
| `region` | `us-east-1` | Uma região do catálogo da Lizard; um snapshot só restaura na região em que foi tirado. |
| `size` | `small` | `nano`, `mini`, `small`, `medium`, `large` ou `big`. O `small` é 2 vCPU, 4 GB e 20 GB. O snapshot restaura em qualquer tamanho, então mudar o `size` não constrói nada de novo. |
| `maxBootSeconds` | 28200 (7 h 50 min) | 1 a 28800. Acima de 3600 é aceito e marcado como **não provado**. |
| `rotationMarginSeconds` | 1800 (30 min) | Menor que a duração; a rotação é a do Lambda. |
| `observationIntervalSeconds` | 30 | |

A API key nunca entra num Sandbox nem num campo do perfil. A lista `sandboxes` é ordenada: um Trabalho novo começa no primeiro
adapter com Slot livre, e a próxima Execução de um Trabalho volta ao adapter da anterior quando há Slot lá, ou migra para outro que
tenha, partindo da branch do Trabalho. Um `lizard` indisponível fecha só os Slots dele: os outros adapters seguem despachando, e um
Trabalho que só o lizard pode rodar espera.

## 4. `factory doctor`

Não cria nada na Lizard. Read-only: confere a key, chama a API com ela e lê o projeto e as regiões.

| Check | Bloqueia quando |
| --- | --- |
| `host-ssh` | `ssh` (cliente OpenSSH) não pode ser executado a partir do `PATH` do processo. |
| `host-websocat` | `websocat` não pode ser executado a partir do `PATH` do processo. |
| `lizard-api-key-file` | O arquivo da key não existe, não é legível, está vazio ou não é privado. |
| `lizard-api` | A API não responde com a key (key recusada ou API inalcançável). |
| `lizard-project` | O `projectId` não está entre os projetos que a key alcança. |
| `lizard-region` | A região do perfil não está entre as que a API oferece, ou existe sem aceitar novos workloads. |

`lizard-boot-duration` sai `unverified` acima de 3600 s, como nos outros adapters, e não bloqueia a partida. O `doctor` não detecta o
plano da conta: a recusa por limite de plano aparece como Bloqueio no primeiro Trabalho que a encontrar. O `doctor` também não confere
a saída de rede da conta, e é ela que decide se um `docker build` da Declaração de ambiente passa.

## 5. Plano e conta de Slots

**O uso normal exige o plano Pro.** O trial da Lizard limita a vida de um Sandbox a 1 h e deixa rodar um `small` por vez. Duas
recusas vêm daí: o perfil padrão pede `maxBootSeconds` de 7 h 50 min, e o trial recusa a criação do Sandbox de boot com
`TRIAL_SANDBOX_LIFETIME`; e a preparação do ambiente precisa de um build Sandbox e de um Sandbox de verificação além do boot, o que
não cabe com um `small` por vez. Um perfil com `maxBootSeconds` de 55 min ou menos (o prazo do Sandbox é `maxBootSeconds` mais 300 s)
cabe na vida de 1 h do trial, com um Trabalho por vez.

A conta do Pro dá **40 vCPU simultâneos**, no máximo **20 `small`** ao mesmo tempo. O orçamento é dividido entre três usos:

- os **Slots** de cada adapter `lizard`, ou seja, um Sandbox vivo por Execução (`concurrency` × o tamanho do perfil);
- o **build Sandbox** do Preparar, de tamanho fixo, que constrói o snapshot de uma chave de ambiente enquanto os outros Trabalhos
  rodam;
- o **Sandbox de verificação**, descartável, que roda o `doctor` do agente contra o Contrato de ambiente assim que o snapshot fica
  pronto.

Com o `size` padrão `small`, cada Slot ocupa 2 dos 40 vCPU: uma instalação com 4 Slots usa 8, deixa 32 para os builds e a verificação
e cabe nas 20 máquinas simultâneas. Subir `concurrency` até 16 `small` ainda cabe; acima disso a Lizard recusa a criação com
`SANDBOX_LIMIT_REACHED`, que vira Bloqueio do Operador. Tamanhos maiores gastam a conta mais rápido: `medium` vale 4 vCPU, `large` 8
e `big` 16.

## 6. Imagens (Preparar) e boots

O ambiente de um repositório não é uma imagem nomeada: é um **snapshot** do projeto, com o nome `factory-<instalação>-<chave do
ambiente>`, e uma chave de ambiente é uma imagem. O Preparar cria um build Sandbox do template `base`, manda o contexto renderizado da
Declaração de ambiente e roda `docker build` dentro dele; o rootfs exportado fica em `/img/rootfs` do snapshot, e o Sandbox de
verificação roda o `doctor` do agente contra o Contrato antes de o snapshot servir. Build que falha vira `ENVIRONMENT_BUILD_FAILED`
com a causa do log; contrato não atendido vira `ENVIRONMENT_CONTRACT_UNMET` com todos os itens, e o snapshot recusado é apagado; o
retry do Operador (`factory resume <trabalho> --retry-blocked-start <código>`) constrói de novo.

Iniciar cria sempre um Sandbox novo, restaurado do snapshot, com as labels `software-factory-installation`,
`software-factory-work` e `software-factory-boot`, e um prazo um pouco acima de `maxBootSeconds` que a Lizard apaga sozinho. O boot
prepara o rootfs pelos comandos curtos do exec nativo (bind do rootfs, `/proc`, `/sys`, `/dev`, cgroup2, `resolv.conf`, parada do
`dockerd` e do `sshd` da VM) e entra no `chroot` desacoplado; o canal é o mesmo dos outros adapters, sobre a porta 8022 publicada,
com o token de acesso lido da Lizard a cada conexão e nunca gravado. Parar coleta as evidências e apaga o Sandbox, e só confirma o fim
quando a Lizard relata que ele não existe mais. Não há marcador de perda: uma morte inesperada é uma Perda, coberta pelo Gate de
preservação e pelo Checkpoint, e a Execução seguinte parte da branch do Trabalho.

## 7. Reconciliação na partida do controller

Na partida, depois do lock exclusivo e antes de abrir o storage, o controller lista os Sandboxes do projeto e lê cada um direto, porque
a lista não traz metadata. Cada Sandbox achado com a label da instalação é então:

- detido por um registro de boot não encerrado: listado para o Control, que para o boot de toda Execução que não está viva;
- sem dono (um host que morreu antes de gravar o id, o Sandbox de verificação de um Preparar interrompido): apagado, com o fim
  confirmado por uma leitura direta;
- não verificável (a leitura direta falhou): deixado em paz e relatado, e o inventário daquele Sandbox fica desconhecido.

Um Sandbox de outra instalação nunca é apagado. Uma lista que falha (key ilegível, API fora) deixa o inventário do lizard
**desconhecido** (`SANDBOX_INVENTORY_UNAVAILABLE`), nunca vazio: os Slots dele ficam fechados e os dos outros adapters seguem. Cada
rodada que achou algo grava um registro em `<raiz>/lizard/reconciliations/`.

## 8. Consumo

A Factory mede **Sandbox-segundos** por boot, do `startedAt` que a Lizard dá ao Sandbox até o instante em que ela confirmou que ele não
existe mais (a Lizard não guarda instante de um Sandbox apagado), e não usa a API de gastos: não há preço nem valor em dinheiro. O número
é um teto, que passa do real no máximo uma leitura do fim. Um boot sem um dos dois instantes é **desconhecido**, nunca 0, e um boot que a
Lizard recusou criar é `not-run`. Os builds de imagem são contados por chave de ambiente. O `factory usage` mostra os dois, como no
Lambda e no Daytona.

## 9. Cleanup explícito de snapshots

O `factory cleanup-images` cobre também os snapshots da instalação (com os outros adapters configurados, o relatório junta as respostas e
cada item diz o seu adapter):

```sh
factory cleanup-images                  # plano: lista os snapshots da instalação e o que os detém
factory cleanup-images --yes            # apaga todo snapshot removível
factory cleanup-images <nome> --yes     # apaga um snapshot; recusa se estiver em uso
```

Um snapshot não tem metadata, então só um com o nome `factory-<instalação>-<32 hex>` é considerado. Um snapshot está **em uso**, e nunca
é apagado, enquanto o ambiente de algum Trabalho o registra, algum boot não encerrado restaura dele ou ele ainda está `building` (um
Preparar o está tirando). Pedir pelo nome um snapshot em uso é recusado com `IMAGE_IN_USE` (saída 1); sem `--yes` nada muda. O comando
roda ao lado do controlador, sem lock: use-o para snapshots de Trabalhos encerrados.

## 10. Limites desta release

- A API, os limites de plano e o comportamento do template `base` mudam sem aviso de compatibilidade, e cada mudança dessas chega como
  Bloqueio do Operador.
- O tempo de um snapshot não tem limite próprio, e a preparação de um ambiente grande pode levar minutos.
- A verificação de um snapshot roda num Sandbox descartável e apaga o snapshot recusado; o Trabalho daquela chave de ambiente espera o
  Operador e o retry (`factory resume <trabalho> --retry-blocked-start <código>`).
