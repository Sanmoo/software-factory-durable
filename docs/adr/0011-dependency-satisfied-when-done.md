# 0011. Uma Dependência está satisfeita quando está Done no tracker, com checagem dupla do ciclo da fábrica

Status: aceita (grilling sobre #431, 2026-12-05).

**Contexto.** No GitHub, uma Dependência externa era satisfeita pela issue fechada como `completed`, mas uma Dependência da fábrica ignorava o tracker e só era satisfeita pelo merge confirmado do PR do ciclo vigente. Um Trabalho cancelado ou um PR fechado sem merge prendia o dependente para sempre, mesmo com a issue concluída por uma pessoa. No Jira, qualquer Dependência já era satisfeita pelo Card na categoria Done. A mesma situação tinha regras diferentes por tracker.

**Decisão.** Uma Dependência está satisfeita quando está **Done** no tracker: no GitHub, a issue fechada como `completed`; no Jira, o Card na categoria Done. Isso vale também para uma Dependência da fábrica, com uma **checagem dupla**: se ela está Done mas o ciclo vigente dela ainda está aberto (com ou sem PR), ela continua pendente com `OWN_CYCLE_OPEN`, e o dependente pode empilhar sobre o PR Pronto da Base. Um ciclo cancelado, fechado sem merge ou entregue nunca segura uma Dependência Done. Merge confirmado sem Done não satisfaz: o próximo passo (`OWN_TICKET_NOT_DONE`) orienta a mover o Ticket para Done. Um Trabalho que já começou empilhado sobre a Base é liberado pela entrega dela, sem que a Dependência seja satisfeita ([ADR 0020](0020-base-delivery-releases-stacked-work-without-satisfying-dependency.md)). Uma Dependência da fábrica sem memória de ciclo continua segurando (`OWN_CYCLE_MEMORY_MISSING`) e pede o operador.

**Razão.** O tracker é a fonte de verdade da conclusão: quem decide que um Ticket terminou é a pessoa que o move para Done, não o destino do PR. A checagem dupla usa a memória de ciclos da fábrica, que não depende de tracker, e impede que o hábito de mover o Ticket cedo faça o dependente começar sobre o tronco sem o código da Base.

**Opções consideradas.**

- **Manter o merge confirmado para Dependência da fábrica.** Prende o dependente quando o Trabalho é cancelado ou o PR é fechado sem merge, e deixa o GitHub diferente do Jira.
- **Done sem checagem dupla.** Libera o dependente sobre o tronco enquanto o PR da Base ainda está aberto: o código da Base se perde.
- **Mover o Ticket para Done automaticamente no merge.** Fica fora desta decisão; o próximo passo orienta a pessoa.

**Consequências.**

- Sem migração: a regra vale na próxima avaliação de cada Trabalho. Trabalhos presos por ciclo cancelado ou fechado sem merge, com o Ticket Done, começam sozinhos; Cards do Jira hoje recusados por bloqueador pendente passam a ser admitidos e pendentes quando a admissão for unificada (#439).
- Saem `OWN_CYCLE_NOT_DELIVERED`, `OWN_DELIVERY_NOT_CONFIRMED`, `OWN_PULL_REQUEST_CLOSED_UNMERGED` e `OWN_CYCLE_CANCELLED`; entram `OWN_CYCLE_OPEN` e `OWN_TICKET_NOT_DONE`.
- Uma Dependência externa não Done tem um código só, `EXTERNAL_BLOCKER_NOT_DONE`, decidido pela regra do core, com próximo passo neutro; saem `EXTERNAL_BLOCKER_OPEN` e `EXTERNAL_BLOCKER_NOT_COMPLETED`, que dependiam do estado da issue no GitHub. Um Status ilegível é `DEPENDENCY_STATUS_UNKNOWN` (inconclusiva).
- O dono de `DEPENDENCY_EVALUATION_INCONCLUSIVE` vem da causa de cada problema da observação: ciclo de Dependências ou direção de link ambígua, developer; tipo de link sem indicação, operator; falha ou leitura incompleta, none; com causas misturadas, o operator vence o developer.
- Fronteira entre `issue-tracker` e `control` (#437 para o GitHub, #438 para o Jira): um port de Dependências no `issue-tracker`, com um adapter por tracker, entrega uma observação neutra das Dependências diretas (referência, URL, rótulo, `done` sim/não/desconhecido, problemas e completude). Grafo, ciclos, catálogo de tipos de link, direção de links e Status ficam no adapter. O `control` aplica uma regra pura única sobre essa observação e os fatos de ciclo da fábrica, sem caminho por tracker.
