# Arquitetura da Software Factory

Visão de alto nível para quem chega ao projeto: o que a fábrica faz, com quem conversa, quais processos roda, como o
código se divide e o que garante que um Trabalho sobreviva a quedas. Para as regras de fronteira que o código precisa
seguir, ver o Guide [docs/guides/architecture.md](guides/architecture.md); para o vocabulário, [GLOSSARY.md](../GLOSSARY.md).
Este documento descreve o código; onde ele e o código divergirem, o código vence e o documento é corrigido.

## 1. O problema

A fábrica cuida do intervalo entre duas decisões humanas: **"este Ticket pode ser implementado"** (a label de admissão,
`ready-for-agent` por padrão) e **"esta mudança pode entrar na base"** (o merge de um PR por uma pessoa). Nesse intervalo, ela
coordena um agente que escreve o código (o **Builder**), dois que o revisam (os **Revisores** de Spec e de Standards) e as
esperas por respostas humanas e pelo CI. O resultado esperado é um PR revisável. Quando isso não é possível, o resultado útil
é um **Bloqueio** que diga quem resolve e qual é o ato.

PR aberto não é entrega: um Trabalho só é **Entregue** quando o merge feito por uma pessoa é confirmado no GitHub. Nenhum
agente faz merge, aprova ou faz deploy.

## 2. Contexto: atores e sistemas externos

```mermaid
flowchart LR
  dev([Developer]) -- "label, respostas, review, merge" --> tracker
  op([Operator]) -- "CLI factory / Painel" --> factory
  tracker["Issue tracker<br/>GitHub Issues ou Jira"] <-- "Tickets, dependências,<br/>Perguntas, Avisos" --> factory
  factory["Software Factory<br/>(uma Installation num host)"]
  factory <-- "branches, PRs, checks,<br/>GitHub App" --> gh[GitHub]
  factory -- "inferência (Pi ou Claude Code)" --> models[Provedores de modelo]
  factory -- "ciclo de vida dos Sandboxes" --> sbx["Provedor de Sandbox<br/>AWS Lambda MicroVMs / Daytona"]
  sbx -- "Builder publica branch e PR draft" --> gh
```

- **Developer** trabalha só pelo issue tracker e pelo GitHub: autoriza Tickets, responde Perguntas, pede Reparos, revisa e
  faz merge ([ADR 0007](adr/0007-developer-unblocks-works-through-the-tracker.md)).
- **Operator** instala, configura e resolve bloqueios de infraestrutura pela CLI `factory` e pelo Painel.
- **Issue tracker**: a Ticket source de um repositório é o GitHub ou um projeto do Jira. O código e os PRs estão sempre no
  GitHub.
- **GitHub App**: identidade técnica da fábrica. A chave emissora fica no processo do Controlador; o Builder recebe só um token
  de curta duração, escopado ao repositório.
- **Provedor de Sandbox**: onde as ferramentas dos agentes rodam. Uma Installation combina adapters, cada um com os seus Slots
  ([ADR 0011](adr/0011-installation-combines-sandbox-adapters.md)): `lambda` ([guia](lambda-installation.md)) e `daytona`
  ([ADR 0019](adr/0019-daytona-adapter-ssh-over-preview-url.md), [guia](daytona-installation.md)) e `lizard`
  ([ADR 0025](adr/0025-lizard-adapter-rootfs-in-snapshot-and-boot-in-chroot.md), [guia](lizard-installation.md)), que declara o seu
  perfil em `sandboxes`, roda os Trabalhos como os outros adapters e é diagnosticado pelo `doctor`.

É uma instalação de um operador, na própria conta e no próprio host. Não é um SaaS nem uma promessa de conter código
deliberadamente hostil.

## 3. Processos em execução

```mermaid
flowchart TB
  subgraph host[Host do operador]
    cli["factory CLI<br/>(status, answer, pause, cancel…)"]
    web["factory web<br/>Painel, só leitura"]
    subgraph ctl["factory run: processo dono do Controlador (sob flock)"]
      control["Control<br/>Pi Durable + SQLite"]
    end
    wb["worker Builder<br/>loop do agente"]
    wr["workers Revisores<br/>Spec e Standards"]
    wt["Triager"]
  end
  subgraph guest[Sandbox: MicroVM Lambda ou Sandbox Daytona]
    agent["factory-agent<br/>checkout, ferramentas, Docker"]
  end
  cli -- "socket privado (Protocol)" --> control
  web -- "socket privado, só consultas" --> control
  control -- "lança e supervisiona" --> wb & wr & wt
  wb & wr -- "ferramentas por SSH sobre WebSocket" --> agent
  control -- "start / stop / reconcile" --> guest
```

- **Controlador** (`factory run`): o único dono das decisões operacionais. Admite Tickets, mantém filas e Slots, despacha
  Executions, aplica Orçamentos e tempo limite, publica Perguntas e Avisos, sinaliza prontidão, reconcilia o estado depois de
  uma queda e faz o Cleanup. Roda como um processo dono sob `flock`: só um por Installation. A cadeia lançador → dono está
  descrita no [Guide de arquitetura](guides/architecture.md#lançador-e-processo-dono).
- **Workers**: um processo Node por ativação de agente, no host. O loop do agente roda ali, no **Harness** do papel: o Pi, como
  é publicado ([ADR 0017](adr/0017-pi-runs-as-published-without-sdk-patches.md)), ou o Claude Code pelo Agent SDK, com as
  ferramentas da fábrica servidas por MCP ([ADR 0008](adr/0008-claude-code-harness-loop-on-host-tools-by-mcp.md)). As
  credenciais de modelo ficam no host; nada de segredo entra no Sandbox.
- **Sandbox**: onde as ferramentas leem arquivos, executam comandos e testam. É montado a partir da Declaração de ambiente do
  repositório (`.factory/`, um Dockerfile livre verificado pelo [Contrato de ambiente](environment-contract.md),
  [ADR 0015](adr/0015-repository-environment-is-a-free-dockerfile-verified-by-contract.md)). O Builder tem escrita; os
  Revisores, só leitura. Um **boot** é a vida de uma máquina, não a vida do Trabalho: boots são descartáveis.
- **Triager**: agente que avalia um Ticket pedido para triagem e registra um Parecer. Lê o código num Ambiente de
  Investigação descartável, que não é um Sandbox nem pertence a um Trabalho. Tem capacidade própria, fora dos Slots.
- **CLI**: fala com o processo dono por um socket privado. Não abre o banco nem reconstrói o estado a partir de logs.
- **Painel** (`factory web`): processo próprio que consulta o Controlador pelo mesmo socket e serve HTML renderizado no
  servidor, sem JavaScript, só leitura
  ([ADR 0004](adr/0004-dashboard-server-rendered-without-javascript.md)).
- **Release**: artefato verificável que empacota o JavaScript, as dependências, os skill packs e os assets fixados. Roda sobre
  o Node do host ([ADR 0015](adr/0015-release-runs-on-the-host-node.md)); instalação em
  [local-installation.md](local-installation.md).

## 4. Módulos do código

É um monólito modular em TypeScript estrito sobre Node, sem framework de DI nem serviços extras. As fronteiras são verificadas
pelo dependency-cruiser ([.dependency-cruiser.cjs](../.dependency-cruiser.cjs)): um import fora do mapa abaixo falha no gate.

```mermaid
flowchart TB
  entry["entrypoints<br/>(raízes de composição)"]
  dashboard[dashboard]
  control[control]
  workers[workers]
  sandbox[sandbox]
  tracker[issue-tracker]
  repo[code-repository]
  protocol[protocol]
  records[records]
  pgh[platform/github]
  phost[platform/host]
  dashboard -- tipos --> control
  dashboard --> protocol
  control -- tipos --> tracker & repo & sandbox & workers & records
  workers -- "tipos de sandbox" --> sandbox
  workers --> protocol & phost
  sandbox --> protocol & phost
  tracker & repo --> pgh
  pgh & phost --> records
  entry -.-> control & dashboard & workers & sandbox
```

Todo módulo pode importar `contracts`, e quase todos `records`; essas setas foram omitidas. "tipos" marca arestas só por
`import type`: a implementação chega pela composição em `entrypoints`.

| Módulo                             | Responsabilidade                                                                                                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control`                          | Ciclo de vida do Trabalho. `rules/` são regras puras, sem I/O nem relógio; `durable/` guarda o estado em SQLite via Pi Durable. Fala com os colaboradores só por tipos: as implementações chegam pela composição. |
| `workers`                          | Sessões de agente (Builder, Revisores, Triager) no Pi ou no Claude Code; ferramentas, handoff, filtro de segredos e política de push.                                                                             |
| `sandbox`                          | Adapters `lambda`, `daytona` e `lizard`, boot, canal SSH, ferramentas de leitura e escrita, checkout, Ambiente de Investigação.                                                                                   |
| `issue-tracker`                    | Leitura de Tickets e dependências nativas no GitHub e no Jira; publicação de Perguntas, Avisos e Reivindicações e Notas do Builder.                                                                               |
| `code-repository`                  | Fatos de branches, PRs, checks, pilhas (stacked PRs) e entrega no GitHub.                                                                                                                                         |
| `protocol`                         | Envelopes versionados dos canais locais (CLI ↔ Controlador, Controlador ↔ workers).                                                                                                                               |
| `records`                          | Registros e evidências em disco, com redação de segredos; contexto, não um segundo banco de controle.                                                                                                             |
| `dashboard`                        | Painel web.                                                                                                                                                                                                       |
| `contracts`                        | Base neutra: identidades e tipos compartilhados, sem dependências.                                                                                                                                                |
| `platform/github`, `platform/host` | Zonas técnicas privadas: cliente do GitHub App; bootstrap de worker e IPC de segredos no host.                                                                                                                    |
| `entrypoints`                      | Composição de produção, comandos `factory`, `setup`/`doctor` e build da Release.                                                                                                                                  |

Cada SDK de terceiro tem um único dono: SQLite e Pi Durable em `control/durable`; Pi, MCP e Claude Agent SDK em `workers`;
Octokit nas zonas do GitHub; SDK do Daytona em `sandbox/daytona`; SDK da Lizard em `sandbox/lizard`.

## 5. Ciclo de vida de um Trabalho

```mermaid
stateDiagram-v2
  [*] --> Admitido: label de admissão + dependências Done
  Admitido --> EmExecucao: Slot livre
  EmExecucao --> EsperandoPessoa: Pergunta / Orçamento esgotado
  EsperandoPessoa --> Admitido: resposta autorizada
  EmExecucao --> EmRevisao: Proposta entregue
  EmRevisao --> EmExecucao: Achados
  EmRevisao --> PRDraft: reviews concluídos, Validações declaradas
  PRDraft --> Pronto: sem conflito nem Bloqueio
  Pronto --> EmExecucao: Reparo (check falhou, conflito, feedback)
  EmExecucao --> EmExecucao: Perda → Recuperação
  Pronto --> Entregue: merge humano confirmado
  Admitido --> Cancelado: label removida, Ticket fechado, cancel
  Entregue --> [*]: Cleanup
  Cancelado --> [*]: Cleanup
```

Os nomes dos estados no diagrama são ilustrativos; os termos oficiais estão no [GLOSSARY.md](../GLOSSARY.md).

1. **Admitir.** O Controlador consulta o tracker periodicamente. Um Ticket aberto, com a label de admissão e as Dependências
   satisfeitas, vira um **Trabalho**: a identidade persistente daquele ciclo de entrega. Ler o mesmo Ticket de novo não cria
   outro Trabalho. Há recusas explícitas, como um PR alheio que já fecha o Ticket ou um Ticket com sub-issues.
2. **Executar.** Com um **Slot** livre, começa uma **Execução**: o adapter sobe um Sandbox com o checkout da branch do
   Trabalho, e o Builder recebe o Ticket, a base e as instruções do repositório. A Execução seguinte volta ao mesmo adapter se
   houver Slot; senão migra para outro, partindo da branch. Quando o Ticket, um review humano ou as instruções do repositório
   pedem um registro no Ticket, o Builder registra uma **Nota do Builder** durante a Execução, e a fábrica a publica no Ticket
   quando a Execução termina ([ADR 0027](adr/0027-builder-note-preserved-by-a-tool-published-at-execution-end.md)).
3. **Perguntar.** Diante de uma ambiguidade, o Builder abre uma **Pergunta** no Ticket. Antes de sair, publica o trabalho
   parcial na branch, e o Controlador confere no ambiente que nada ficou sem push. Só então o Sandbox é encerrado e o Slot
   liberado. Uma resposta autorizada recoloca o Trabalho na fila, e a mesma sessão do Builder continua num boot novo
   ([ADR 0016](adr/0016-recovery-resumes-the-preserved-session.md)).
4. **Revisar e publicar.** Os Revisores leem a Proposta em paralelo, sem editar. O Builder trata os Achados, roda as
   Validações do repositório, declara o resultado de cada uma e publica o PR como draft
   ([ADR 0026](adr/0026-the-factory-trusts-the-declared-gates.md)).
5. **Acompanhar.** Esperas por CI ou por pessoas não ocupam Slot. Check obrigatório falhando, conflito ou feedback geram um
   **Reparo** no mesmo Trabalho. Mudanças humanas na branch são incorporadas sem Pergunta
   ([ADR 0018](adr/0018-human-changes-incorporated-without-question.md)).
6. **Entregar.** O merge humano confirmado no GitHub marca o Trabalho como Entregue; o Cleanup remove o ambiente e a branch.

Trabalhos que dependem de outros Trabalhos podem começar sobre o PR aberto da Dependência e formar uma stack nativa do GitHub,
se o repositório ligar a opção ([ADR 0009](adr/0009-stacked-prs-use-the-github-native-stack.md),
[ADR 0010](adr/0010-stacked-works-linearize-into-one-stack.md)).

## 6. Durabilidade e recuperação

Três registros guardam coisas diferentes, e nenhum substitui os outros:

| Registro                         | Guarda                               | Exemplo                                         |
| -------------------------------- | ------------------------------------ | ----------------------------------------------- |
| **SQLite** (Pi Durable), no host | Decisões e esperas do Controlador    | "estamos esperando a resposta da Pergunta Q-17" |
| **Sessão do agente**, no host    | Contexto para interpretar a resposta | a conversa do Builder até a Pergunta            |
| **Branch remota** no GitHub      | O trabalho em andamento              | o teste que o Builder escreveu                  |

A branch é a fonte da verdade do código: o disco de um Sandbox é cache, nunca o trabalho
([ADR 0011](adr/0011-installation-combines-sandbox-adapters.md)). Daí as regras de falha:

- **Parada planejada** (Pergunta, troca de boot perto do limite de duração): termina com o código confirmado no remoto.
- **Worker morto com o Sandbox vivo**: a fábrica faz um **Checkpoint**, um commit automático com identidade própria, depois de
  recusar segredos conhecidos.
- **Sandbox morto antes do push**: é uma **Perda**. O Controlador registra o que se perdeu e enfileira uma **Recuperação**,
  que gasta Orçamento. A sessão substituta recebe o último commit confirmado, a Perda e os **Efeitos incertos**, não a conversa
  antiga.
- **Conexão caída** não prova que a máquina morreu. Se o provedor ainda a vê ativa, o adapter reconecta, encerra o processo
  órfão e devolve resultado indeterminado, em vez de tratar "não recebi confirmação" como "posso repetir".
- **Queda do Controlador**: ao subir, ele reconcilia o SQLite com o GitHub e com os recursos que reconhece como seus no
  provedor de Sandbox, inclusive máquinas órfãs.

## 7. Pontos de extensão

| Eixo            | Hoje                          | Onde entra um novo                                                                           |
| --------------- | ----------------------------- | -------------------------------------------------------------------------------------------- |
| Sandbox adapter | `lambda`, `daytona`, `lizard` | `src/sandbox/<adapter>/`, uma entrada em `sandboxes` na configuração com o seu `concurrency` |
| Harness         | Pi, Claude Code               | ramo em `src/workers`, escolhido pelo campo `harness` do perfil de modelo de cada papel      |
| Issue tracker   | GitHub Issues, Jira           | `src/issue-tracker`, uma Ticket source na configuração ([guia Jira](jira-installation.md))   |

Criar um módulo novo ou uma aresta nova entre módulos é uma decisão de arquitetura e pede um ADR
([Guide](guides/architecture.md#julgamento)).

## 8. Decisões registradas

| Tema                    | ADRs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engenharia e integração | [0001](adr/0001-local-supervisor-is-the-change-mode-ci.md), [0002](adr/0002-qualified-engineering-harness-terms.md), [0003](adr/0003-integration-by-pull-request.md), [0006](adr/0006-e2e-tests-local-with-third-party-doubles.md), [0012](adr/0012-validation-by-change-in-180-s-and-release-family-only-integral.md), [0013](adr/0013-composition-tests-selected-by-the-root.md)                                                                                                                                                                                                                         |
| Release e instalação    | [0005](adr/0005-skill-packs-built-from-git.md), [0014](adr/0014-factory-does-not-check-installed-release-content.md), [0015](adr/0015-release-runs-on-the-host-node.md), [0024](adr/0024-the-alert-runs-outside-the-release-node-range.md)                                                                                                                                                                                                                                                                                                                                                                 |
| Sandbox e ambiente      | [0011](adr/0011-installation-combines-sandbox-adapters.md), [0015](adr/0015-repository-environment-is-a-free-dockerfile-verified-by-contract.md), [0017](adr/0017-environment-declaration-follows-the-base-of-each-execution.md), [0017](adr/0017-gondolin-removed-lambda-only-adapter.md), [0019](adr/0019-daytona-adapter-ssh-over-preview-url.md)                                                                                                                                                                                                                                                       |
| Harness                 | [0008](adr/0008-claude-code-harness-loop-on-host-tools-by-mcp.md), [0017](adr/0017-pi-runs-as-published-without-sdk-patches.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Ciclo do Trabalho       | [0007](adr/0007-developer-unblocks-works-through-the-tracker.md), [0009](adr/0009-stacked-prs-use-the-github-native-stack.md), [0010](adr/0010-stacked-works-linearize-into-one-stack.md), [0011](adr/0011-dependency-satisfied-when-done.md), [0016](adr/0016-recovery-resumes-the-preserved-session.md), [0018](adr/0018-human-changes-incorporated-without-question.md), [0020](adr/0020-base-delivery-releases-stacked-work-without-satisfying-dependency.md), [0021](adr/0021-trunk-only-conflict-of-stacked-work-waits-for-base-merge.md), [0026](adr/0026-the-factory-trusts-the-declared-gates.md) |
| Painel                  | [0004](adr/0004-dashboard-server-rendered-without-javascript.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## 9. Estado e evidência

O desenho está especificado no [PRD](../.scratch/software-factory/prd.md), na [spec do MVP](../.scratch/software-factory/spec.md)
e na [spec da v2](../.scratch/software-factory-v2/spec.md). Especificado não quer dizer homologado:

- No primeiro piloto do MVP, cinco tickets reais foram tentados e nenhum PR foi publicado.
- As provas da v2 exercitaram mecanismos isolados: [infraestrutura Lambda](../.scratch/software-factory-v2/research/lambda-proof-results.md),
  [continuidade do agente](../.scratch/software-factory-v2/research/agent-continuity-results.md) e
  [ambiente Alpine](../.scratch/software-factory-v2/research/alpine-guest-results.md). A de continuidade expôs limites ainda abertos.
- O [aceite no perfil Lambda](../.scratch/software-factory-v2-lambda/issues/16-v2-acceptance-on-lambda-profile.md), com
  repositório e modelos reais, ainda não foi demonstrado. Homologar para produção é uma decisão separada do operador.
