# 0020. A entrega da Base libera o Trabalho empilhado sem satisfazer a Dependência

Status: aceita (spec de #652, 2026-12-07; implementada em #662).

**Contexto.** Pela [ADR 0011](0011-dependency-satisfied-when-done.md), uma Dependência só está satisfeita quando está Done no tracker, e merge confirmado sem Done não satisfaz. Um Trabalho empilhado não é segurado pela Dependência enquanto a Base está aberta: empilhar não satisfaz a Dependência, mas o Trabalho começa sobre a branch do PR da Base. Quando a Base é mergeada e o Ticket dela ainda não está Done, a avaliação das Dependências deixava de ver o empilhamento (a Base não está mais aberta) e passava a segurar o Trabalho com `DEPENDENCY_PENDING`. Isso barrava qualquer Execução: no Trabalho empilhado que já tem PR, depois da adoção do rebase do GitHub, nenhum Reparo (check, review humano, conflito) era despachado até alguém mover o Ticket da Base para Done, o que no Jira pode levar dias.

**Decisão.** A entrega da Base libera o Trabalho que já começou empilhado, sem satisfazer a Dependência, como espelho de "empilhar não satisfaz a Dependência".

- Um Trabalho com uma Execução que começou sobre a branch de uma Base que agora está Delivered (merge confirmado) não é segurado pelas Dependências pendentes dessa pilha: a Base e os Trabalhos abaixo dela. Elas continuam pendentes (`OWN_TICKET_NOT_DONE`) e visíveis em `status` e no Painel, com o próximo passo de mover o Ticket para Done, mas não geram `DEPENDENCY_PENDING` para ele.
- Uma Dependência pendente fora da pilha (por exemplo, uma Dependência ligada depois do início) continua gerando `DEPENDENCY_PENDING`.
- Um Trabalho que ainda não começou segue a ADR 0011 sem mudança: espera o Done.
- Vale com ou sem PR do Trabalho. Uma Base entregue implica tudo abaixo dela entregue, então não há "subir um nível".

A liberação entra na regra pura que decide o empilhamento sobre a Base (`stackBase`), que passa a dizer se o Trabalho está empilhado ou liberado, e na avaliação que a consome (`dependencyImpediments`, `startable`).

**Razão.** Done responde se um Trabalho pode **começar** sem o código da Base. Um Trabalho já empilhado já tem esse código; ele só precisa saber **para onde publicar**, e isso é um fato do código: o merge confirmado da Base.

**Opções consideradas.**

- **Esperar o Done (o comportamento anterior).** Segura um código que já está no tronco, por dias no Jira, sem proteger nada: Done não protege contra um revert.
- **Satisfazer a Dependência pelo merge confirmado.** Contradiz a ADR 0011 também para quem ainda não começou e esconderia que o tracker está atrasado.

**Consequências.**

- A avaliação registra a Base entregue que liberou o Trabalho e as Dependências da pilha que ela liberou; a conclusão continua `pending`.
- Sem migração: a regra vale na próxima avaliação de cada Trabalho.
