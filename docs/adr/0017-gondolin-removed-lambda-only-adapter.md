# 0017. O Gondolin sai: `lambda` é o único adapter de Sandbox até o Daytona, e as capacidades colapsam

Status: aceita (#549, 2026-12-06). Emenda a [ADR 0011](0011-installation-combines-sandbox-adapters.md).

**Contexto.** A Factory mantinha dois adapters de Sandbox, `gondolin` (microVM local, com systemd por boot, discos, guest assets e SDK
próprio) e `lambda` (Lambda MicroVMs na conta AWS do Operador). Nenhuma instalação roda com Gondolin, mas ele carregava boa parte do
contexto `sandbox`, as receitas `*-qualification`, os guest assets da Release e, no Control, a costura de capacidades
(`SandboxCapabilities`) cujos ramos alternativos só ele exercitava. O próximo adapter planejado, o Daytona, não precisa de nada disso.

**Decisão.**

- `lambda` é o único tipo de adapter. Uma entrada de `sandboxes` que cite `gondolin`, ou que não cite adapter nenhum, é recusada pelo
  `doctor` e pelo start com o `SANDBOX_CONFIGURATION_INVALID` genérico em `sandboxes.<i>.adapter`, sem diagnóstico dedicado.
- A forma `sandboxes: [...]`, com `concurrency` obrigatório por entrada e no máximo uma entrada por tipo, e as regras de seleção e de
  Migração da ADR 0011 continuam, agora com um tipo só. O Daytona entra como mais um item da lista.
- Não há compatibilidade nem upgrade: nenhuma instalação roda Gondolin. O registro durável da Execution continua guardando o adapter como
  texto, porque o Control não nomeia adapters; um registro com outro adapter não é roteado (`SANDBOX_ADAPTER_NOT_CONFIGURED`), e uma
  Execution não liquidada nele recusa o start (`SANDBOX_ADAPTER_RETIRED_IN_USE`).
- As capacidades colapsam: com um adapter só elas são constantes, então o Control passa a ter um comportamento só, o do Lambda (rotação de
  boot pelas durações do perfil, vigilância do ambiente, recuperação do canal, publicação dentro do boot, Bash dos Revisores). As
  capacidades que um repositório podia exigir e o impedimento por capacidade (V2-04) saem.

**Emenda à ADR 0011.** Continuam: a lista, os Slots por adapter, a seleção do primeiro adapter com Slot livre, a Migração e a branch como
fonte da verdade. Saem: o filtro de adapters por capacidade exigida e o impedimento de V2-04. A combinação de adapters fica à espera do
Daytona.

**Razão.** Cada mudança no Sandbox ou no Control pagava por um segundo caminho que ninguém usa, e a Release era maior e mais lenta de
construir. Manter a lista, em vez de voltar ao objeto `sandbox` único, deixa o Daytona entrar sem mudar a forma da configuração.

**Opções consideradas.**

- **Manter o Gondolin desligado por padrão.** Preserva o código, mas mantém todo o custo de manutenção e os ramos do Control.
- **Voltar à forma de um adapter só (`sandbox`).** Simplifica a configuração agora e obriga a mudá-la de novo quando o Daytona chegar.

**Consequências.**

- O Daytona reintroduz só o que de fato variar entre os adapters.
- Uma instalação ou Release antiga com Gondolin não sobe nem é convertida; o Operador reconfigura com `lambda`.
- O manifesto de uma Release anterior que traz `guestAssets` continua sendo lido, com o campo ignorado, para que upgrade e rollback entre
  Releases sigam funcionando: é mecânica de Release, não compatibilidade com o Gondolin.
