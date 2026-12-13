# Software Factory

Fábrica local que transforma tickets autorizados em PRs revisáveis, com agentes, controle durável, validação e merge humano.

A fábrica cuida do intervalo entre duas decisões humanas: **"este Ticket pode ser implementado"** (uma label no issue
tracker) e **"esta mudança pode entrar na base"** (o merge de um PR, feito por uma pessoa). Nesse meio-tempo, ela coordena
um agente que escreve o código, dois que o revisam e as esperas por respostas humanas e pelo CI. O resultado é um PR pronto
para revisão ou um Bloqueio que diz quem resolve e qual é o ato.

Os termos em negrito abaixo têm sentido preciso no [glossário](GLOSSARY.md).

## Como funciona

```mermaid
flowchart LR
  label["Ticket recebe a<br/>label de admissão"] --> builder["Builder implementa<br/>num Sandbox"]
  builder -- Pergunta --> dev(["Desenvolvedor responde<br/>no Ticket"])
  dev --> builder
  builder --> reviewers["Revisores de<br/>Spec e Standards"]
  reviewers -- Achados --> builder
  reviewers --> pr["PR draft, depois<br/>Pronto para revisão"]
  pr -- "check falhou, conflito,<br/>feedback: Reparo" --> builder
  pr --> merge(["merge humano:<br/>Entregue"])
```

1. O **Desenvolvedor** marca um Ticket do GitHub Issues ou do Jira com a label de admissão. Com as Dependências satisfeitas,
   o Ticket vira um **Trabalho**: a unidade persistente daquele ciclo de entrega.
2. Quando há capacidade livre, o **Builder** implementa o Trabalho num **Sandbox** descartável (MicroVM da AWS Lambda ou
   Sandbox do Daytona), montado a partir de um Dockerfile do próprio repositório. Diante de uma ambiguidade, ele publica
   uma **Pergunta** no Ticket, libera a capacidade e retoma a mesma sessão quando a resposta chega.
3. Os **Revisores** de Spec e de Standards leem a proposta em paralelo, sem escrita. O Builder trata os achados, roda as
   validações do repositório e abre o PR como draft.
4. Check obrigatório falhando, conflito ou feedback no PR geram um **Reparo** no mesmo Trabalho. Commits humanos na branch
   são incorporados sem perguntar.
5. O Trabalho só é **Entregue** quando uma pessoa faz o merge e o GitHub o confirma.

O loop de cada agente roda no host, no **Harness** escolhido por papel: o [Pi](https://github.com/earendil-works/pi) ou o
Claude Code. As credenciais de modelo ficam no host; nenhum segredo entra no Sandbox.

### Trabalhos empilhados

Um Trabalho que depende de outro Trabalho da fábrica não precisa esperar o merge da Dependência: num repositório que liga a
opção, ele começa sobre o PR aberto dela e os dois PRs formam uma
[stack nativa do GitHub](docs/adr/0009-stacked-prs-use-the-github-native-stack.md). Trabalhos irmãos andam em paralelo e
entram na pilha pelo topo, um de cada vez; quando a base muda, a fábrica refaz os rebases em cascata. Quem revisa vê a pilha
na interface do próprio GitHub, que impede o merge fora de ordem. A opção vem desligada e só vale onde o GitHub oferece
stacks; nos demais casos, o Trabalho espera o merge da Dependência.

## Garantias

- **Nenhum agente faz merge, aprova ou faz deploy.** Abrir PR não é entregar; quem decide é uma pessoa.
- **O Trabalho sobrevive a quedas.** As decisões do controlador ficam em SQLite, a conversa do agente fica no host e o
  código fica na branch remota. Antes de um Sandbox acabar, a fábrica confere que todo o trabalho chegou ao repositório;
  se o Sandbox cai, a recuperação parte da branch.
- **Limites explícitos.** Cada Trabalho tem orçamentos de correções, recuperações e continuações, e cada repositório pode
  fixar um tempo limite por Execução. Quando um deles acaba, o Trabalho para e espera a decisão de uma pessoa.
- **Quem resolve, resolve onde já trabalha.** O Desenvolvedor age só pelo issue tracker e pelo GitHub. O **Operador** só
  é chamado para bloqueios de infraestrutura, pela CLI `factory` ou pelo Painel.

## Estado

Projeto experimental, mantido por uma pessoa. A fábrica já entrega Trabalhos de ponta a ponta com Sandboxes na AWS Lambda
e no Daytona, Harnesses Pi e Claude Code e Tickets do GitHub Issues ou do Jira. As Releases publicadas ficam nas
[GitHub Releases](https://github.com/Sanmoo/software-factory-durable/releases), e a instalação parte delas.

## Instalação

Uma instalação pertence a um Operador e roda no host e nas contas dele; não é um SaaS. Ela precisa de:

- um host Linux **x64**, a única plataforma suportada (arm64 e macOS não são), com Node 24;
- uma GitHub App própria, instalada nos repositórios que a fábrica vai atender, com a branch base protegida;
- uma conta AWS com Lambda MicroVMs ou uma organização no Daytona, onde rodam os Sandboxes;
- acesso a um provedor de modelo pelo Pi ou uma assinatura da Anthropic para o Claude Code;
- opcionalmente, um projeto do Jira Cloud como fonte de Tickets.

Baixe da [GitHub Release](https://github.com/Sanmoo/software-factory-durable/releases) o `.tar`, o `.tar.sha256` e o `build-report.json`,
confira o archive e extraia numa raiz nova:

```sh
sha256sum -c software-factory-<versão>.tar.sha256   # no diretório do arquivo; só extraia com "OK"
tar -xpkf software-factory-<versão>.tar -C <raiz>
<raiz>/factory setup --json
<raiz>/factory doctor --json
```

O passo a passo começa no [guia de instalação](docs/local-installation.md) e segue nos guias de
[Lambda](docs/lambda-installation.md), [Daytona](docs/daytona-installation.md), [Lizard](docs/lizard-installation.md) e
[Jira](docs/jira-installation.md).
Cada repositório atendido declara o seu ambiente conforme o [Contrato de ambiente](docs/environment-contract.md). A partir da
`v0.1.0`, uma Release nova atualiza a instalação da anterior com `upgrade`; uma instalação anterior à `v0.1.0` reinstala uma vez,
numa raiz nova.

## Documentação

| Documento                                            | Para quê                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| [Arquitetura](docs/architecture.md)                  | Atores, processos, módulos, ciclo de vida de um Trabalho e recuperação de falhas |
| [Glossário](GLOSSARY.md)                             | O vocabulário do produto e o nome de cada termo no código                        |
| [ADRs](docs/adr/)                                    | Decisões de arquitetura e de engenharia, com o contexto e as alternativas        |
| [Features](features/)                                | Comportamento esperado, em Gherkin                                               |
| [Desenvolvimento](docs/development.md)               | Baseline de desenvolvimento, gates e grafo executável                            |
| [Publicação de Release](docs/release-publication.md) | O processo do mantenedor: validação, comando, recusas, rascunho e ensaios        |

## Desenvolvimento

É um monólito modular em TypeScript sobre Node 24, com fronteiras entre módulos verificadas no gate.

```sh
npm ci
npm run build
npm run test:fast   # ciclo de TDD
npm run test:ci     # validação por mudança, exigida antes de um PR
```

Toda mudança entra em `main` por pull request, com review e merge humanos
([ADR 0003](docs/adr/0003-integration-by-pull-request.md)). Antes de contribuir, leia o [AGENTS.md](AGENTS.md) e os guias de
[arquitetura](docs/guides/architecture.md), [padrões de código](docs/guides/coding-standards.md) e
[estratégia de testes](docs/guides/testing-strategy.md).

## Licença

[MIT](LICENSE).
