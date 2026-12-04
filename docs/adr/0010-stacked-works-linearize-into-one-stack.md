# 0010. Trabalhos empilhados independentes andam em paralelo e entram em linha na mesma pilha

Status: aceita (grilling sobre #273, 2026-12-04).

**Contexto.** A stack nativa do GitHub (ADR 0009) é linear: um PR está em no máximo uma stack, e só se entra nela pelo topo. Dois Trabalhos que dependem só do mesmo Trabalho (irmãos) não cabem lado a lado sobre a mesma Base. O segundo a entrar recebe a recusa `BASE_NOT_STACK_TOP`.

**Decisão.** Cada Trabalho empilhado começa sobre o PR da sua Dependência pendente, em paralelo com os irmãos. Para várias Dependências na mesma pilha, ele começa sobre a mais alta delas. Ele entra na pilha pelo topo, na ordem de publicação. Se o topo é outro Trabalho da fábrica, a fábrica rebaseia o Trabalho sobre ele, troca a base do PR e entra. Um rebase limpo não custa nova rodada dos Revisores nem orçamento de correções. Por isso a Base de um Trabalho empilhado é o Work logo abaixo dele na pilha, que pode não ser a sua Dependência.

**Razão.** Trabalhos que não dependem um do outro raramente conflitam: se conflitassem muito, haveria uma Dependência entre eles. Esperar o irmão, seja pelo merge ou por ele ficar Pronto, serializaria trabalho independente e anularia o ganho da pilha. Ramificar a pilha não é possível na stack nativa.

**Opções consideradas.**

- **Esperar o merge quando a Base já tem alguém em cima.** É simples, mas trava irmãos com Slot livre.
- **Começar direto no topo, esperando o topo ficar Pronto.** Dispensa o rebase, mas faz um irmão esperar o outro.
- **A fábrica se corrigir só quando a corrida acontecesse.** A corrida não é rara: é o caso normal dos irmãos.

**Consequências.**

- Um PR fechado sem merge, ou um Trabalho cancelado, para todos os Trabalhos acima dele na pilha, inclusive os que não dependiam dele. O Aviso no Ticket diz isso.
- O merge de um Trabalho do alto leva junto os de baixo.
- Um Reparo numa Base gera rebases em cascata, um nível de cada vez.
- A fábrica não reescreve a stack montada por uma pessoa nem empilha sobre PR de pessoa: a recusa nesses casos é Bloqueio do desenvolvedor.
- Não há corrida entre dois joins: um único controlador entra na stack um Trabalho de cada vez, sempre relendo a stack.
