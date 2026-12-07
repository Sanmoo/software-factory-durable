# Roadmap

A fábrica entrega Trabalhos sem operador no dia a dia, em qualquer Sandbox e Harness que a instalação ofereça, e seus agentes
têm o contexto de que precisam para decidir bem.

Os temas estão em ordem de prioridade. Cada um diz o problema de hoje e o estado desejado; o desenho fica na triagem da issue.
Sem datas nem estimativas.

## 1. Autonomia da fábrica

**Hoje:** vários Bloqueios de um Trabalho só saem com um comando do operador na CLI da instalação.

**Desejado:** o operador só é necessário em bloqueio de infraestrutura. Quem desbloqueia um Trabalho é o desenvolvedor, pelo
issue tracker ou pelo GitHub.

Issue: #252.

## 2. Stacked PRs

**Hoje:** um Trabalho cuja Dependência é outro Trabalho da fábrica só começa depois do merge humano do PR dela, mesmo com Slot
livre.

**Desejado:** num repositório que liga a opção, o Trabalho começa sobre o PR aberto da sua Dependência, no mesmo repositório,
em vez de esperar o merge, e os dois PRs formam uma stack nativa do GitHub. A opção é desligada por padrão: dá mais autonomia
à fábrica e mais risco de trabalho desperdiçado.

Issue: #273.

## 3. Contexto dos agentes

**Hoje:** os Revisores só leem arquivos, um a um. O Builder alcança só o repositório do Trabalho e as issues e PRs dele.

**Desejado:** os Revisores buscam no código, consultam o git e leem o Ticket, as issues linkadas e o PR, sempre sem escrita.
O Builder, e depois os Revisores, alcançam as fontes externas de que o Trabalho precisa.

Issues: #257 (Revisores, primeiro passo) e #40 (acessos do Builder).

## 4. Sandboxes combinados

**Hoje:** a configuração lista adapters em `sandboxes`, cada um com seus Slots ([ADR 0011](adr/0011-installation-combines-sandbox-adapters.md)),
e há dois: `lambda` e `daytona` ([ADR 0019](adr/0019-daytona-adapter-ssh-over-preview-url.md)). Um Trabalho roda de ponta a ponta
em cada um; a combinação dos dois na mesma instalação, com Migração, ainda não foi exercitada (#609).

**Desejado:** uma instalação combina adapters, cada um com seus Slots (por exemplo, 2 no Lambda e 2 no Daytona). Um Trabalho
prefere o adapter onde já rodou e migra para outro com Slot livre em vez de esperar; a migração custa um cold start.

Issue: #254.

## 5. Claude Code como Harness

**Hoje:** o Builder e os Revisores rodam no Claude Code pela assinatura da Anthropic, provados por aceites reais na
Lambda (#291, #362). O Triager também pode rodar nele, ainda sem aceite real (#279).

**Desejado:** Claude Code como Harness alternativo, com suporte à assinatura da Anthropic, escolhido por papel (Builder,
Revisores, Triager).

Issue: #258.

## 6. Novos adapters de Sandbox

**Hoje:** há o adapter `lambda` (Lambda MicroVMs na conta AWS do Operador) e o `daytona` (Sandboxes do Daytona com a API key do
Operador; [instalação Daytona](daytona-installation.md)), este ainda sem reconciliação na partida, limpeza de imagens e relato de uso
(#608) e sem aceite real (#612).

**Desejado:** o Daytona completo; depois, outros providers em nuvem quando servirem, a começar pela investigação do lizard.build. Um adapter
Docker local está fora do escopo ([.out-of-scope/local-docker-sandbox-adapter.md](../.out-of-scope/local-docker-sandbox-adapter.md)).

Issue: #256 (lizard.build).
