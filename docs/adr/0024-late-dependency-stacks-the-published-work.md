# 0024. Uma Dependência ligada depois da publicação empilha o Trabalho quando a pilha permitiria

Status: aceita (grilling de #869, 2026-12-12). Ainda não implementada.

**Contexto.** Um desenvolvedor pode ligar uma Dependência entre dois Tickets cujos Trabalhos já têm PR aberto contra o tronco: B passa a ser bloqueado por A. A fábrica só relia as Dependências dos Trabalhos com fila pendente ou na conversão de Prontidão, e o empilhamento exigia que o PR de B já apontasse para a branch de A. B não entrava na pilha, não recebia o Reparo `BASE_MERGED` quando A era mergeado e, quando a Dependência era percebida, ficava com `DEPENDENCY_PENDING`, o que congela toda Execução, inclusive Reparos de review humano (ADR 0020).

**Decisão.**

- **Percepção barata.** A listagem dos Tickets com a label de admissão, que o polling já faz a cada ciclo, traz um resumo das Dependências de cada Ticket (no GitHub, `issue_dependencies_summary`; no Jira, os `issuelinks` pedidos na mesma busca). Um Trabalho aberto com PR tem as Dependências relidas por inteiro só quando esse resumo muda em relação ao da última avaliação.
- **Empilhar quando a pilha permitiria.** Se as condições de empilhamento de um Trabalho novo valem (Dependência da fábrica, mesmo repositório, `stackedPullRequests` ligado, stack nativa disponível, Base aberta com PR), B entra na pilha da Dependência pelo topo, pela regra da ADR 0010: rebase sobre o topo, troca da base do PR e join. Não espera a Base ficar Pronta, como um Trabalho que já começou. Um rebase limpo não custa rodada de Revisores nem correção; com conflito, vira Reparo `MERGE_CONFLICT`. Uma Execução em curso não é interrompida: o join acontece entre Execuções. Nenhum comentário novo é publicado.
- **Mover a pilha inteira.** Se B já é Base de outros Trabalhos, a pilha dele sobe inteira, na ordem: `unstack` da stack de B e troca da base do PR de B para a branch do topo; depois cada PR volta à stack, B sobre o topo e cada um dos de cima sobre o de baixo, só quando já contém a head dele, pelo rebase de B e pela cascata de rebases. A pilha de B com PR de pessoa, PR na fila de merge ou falha no meio da sequência é um Bloqueio do desenvolvedor.
- **Senão, esperar.** Quando não dá para empilhar, B fica com `DEPENDENCY_PENDING` e em rascunho. Uma recusa transitória (a Dependência ainda sem PR) é reavaliada e empilha quando a Dependência publicar; uma permanente espera o Done (ADR 0011), sem rebase forçado sobre o tronco: um conflito depois do merge da Dependência é o Reparo de conflito de sempre.
- Uma Dependência removida depois do empilhamento não desempilha o Trabalho.

**Razão.** É a regra que já vale para quem começa agora, aplicada a quem já publicou. Empilhar evita o congelamento de um PR em revisão humana até o Done, que no Jira pode levar dias, e a stack nativa impede o merge de B antes de A. O sinal da listagem mantém o custo em requests igual ao de hoje em regime estável.

**Opções consideradas.**

- **Sempre esperar (`DEPENDENCY_PENDING` até o Done, depois rebase sobre o tronco).** Simples, mas congela Reparos de review humano por dias e B nunca recebe o `BASE_MERGED`.
- **Sempre empilhar.** Impossível com Dependência externa, PR de pessoa, outro repositório ou sem stacks nativas (ADR 0009).
- **Reler as Dependências de todo Trabalho publicado a cada ciclo.** Pelo menos duas requests por nó do grafo, por PR aberto, por ciclo, contra a cota do GitHub App.

**Consequências.**

- A fábrica passa a reescrever a branch e a base de PRs que estão em revisão humana.
- Trocar uma Dependência aberta por outra dentro de um único intervalo de polling mantém as contagens do resumo do GitHub e passa despercebido.
- O `PATCH` da base de um PR numa stack e o `unstack` não estão documentados pelo GitHub em detalhe: um ensaio contra a API real precede a implementação. O ensaio só viu o `add` de um PR que já contém a head do topo, por isso o `add` espera o rebase.
