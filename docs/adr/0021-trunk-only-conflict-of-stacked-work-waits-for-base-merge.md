# 0021. Um conflito só com o tronco num Trabalho empilhado espera o merge da Base e não impede a Prontidão

Status: aceita (spec de #661, 2026-12-09; implementada em #702, #703, #704, #705 e #706; emendada por #1124 e #1214).

**Contexto.** Numa stack nativa (ADR 0009), o GitHub calcula o conflito do PR de cima contra o tronco. Quando o tronco anda, o PR de um Trabalho empilhado fica `CONFLICTING` mesmo que a branch dele já contenha a ponta da Base. A fábrica abria então um Reparo `MERGE_CONFLICT` contra a branch da Base, que não mudava nada, gastava uma correção e deixava o Trabalho parado em `REPAIR_EVENT_ALREADY_TREATED`. Fora de Pronto, ele também não servia de Base para quem empilha acima, e a pilha inteira parava. E quando a Base era mergeada sem que o GitHub conseguisse rebasear o PR de cima, o conflito real com o tronco não tinha saída: o Reparo mirava a branch da Base, já apagada.

**Decisão.** Com a Base aberta, um conflito só com o tronco espera o merge da Base.

- Quando o PR empilhado está `CONFLICTING` e o head dele já contém o head atual da Base, a fábrica não abre Reparo, não gasta correção e não bloqueia o Trabalho. O estado `STACK_TRUNK_CONFLICT` aparece no `show` e no Painel; não é um Impediment.
- Um conflito só com o tronco é **herdado** quando a Base está em conflito no head atual dela, inclusive em `STACK_TRUNK_CONFLICT`; só esse espera o merge da Base. Quando a avaliação da Base no head atual confirma que ela não tem conflito, o conflito é **próprio** do PR de cima (`STACK_OWN_TRUNK_CONFLICT`): conta como `MERGE_CONFLICT` na Prontidão, e a fábrica abre no fundo da pilha, o Trabalho cujo PR aponta para o tronco, o Reparo `STACK_TRUNK_UPDATE_REQUIRED`, isento do orçamento de correções, que o rebaseia sobre a ponta do tronco; a cascata `BASE_UPDATE_REQUIRED` leva o tronco até o PR de cima e resolve o conflito. Ele só dispara com todos os Trabalhos abaixo Prontos e assentados, com o fundo sem a ponta do tronco, e uma vez por head do PR de cima. Com a mesclabilidade da Base desconhecida, a Prontidão de cima fica `unknown` e nenhum Reparo começa.
- Na Prontidão, o conflito herdado não conta: com o resto atendido, o Trabalho fica Pronto para revisão humana, serve de Base para quem empilha acima e dispara a cascata `BASE_UPDATE_REQUIRED`. O GitHub continua barrando o merge do PR de cima enquanto o conflito existir. Qualquer outro conflito continua impedindo a Prontidão.
- Depois do merge da Base, o `BASE_MERGED` passa a valer também para um Trabalho com PR: com a Base Entregue, `merge_commit_sha` informado, o PR aberto com base no tronco, `automatic_base_change_succeeded` sem troca de base por pessoa depois dele e o head igual ao registrado, a fábrica rebaseia os commits do Trabalho sobre o commit do merge e resolve o conflito. Como os outros Reparos de movimento da pilha, ele é isento do orçamento de correções.
- O PR também é adotado quando o head novo é um push da própria fábrica: com a Base Entregue, `merge_commit_sha` informado, o PR aberto com base no tronco, `automatic_base_change_succeeded` sem troca de base por pessoa depois dele, o head reconhecido como da fábrica pela mesma regra da Descoberta e o head mergeado da Base contido nele. É o caso de uma Execução do Trabalho empilhado que estava em curso durante o merge da Base e fez push sobre a branch dela. A Execução não é interrompida nem impedida de fazer push: a fábrica só percebe a entrega minutos depois do merge, e qualquer proteção no momento da entrega deixaria passar o push feito nesse intervalo. O Reparo `BASE_MERGED` leva os commits do Trabalho para o commit do merge, como no retarget sem rebase.

**Razão.** O conflito é do PR de cima com o tronco, e a Base vai trazer o tronco para baixo dele quando for mergeada. Até lá, nada que a fábrica faça no Trabalho de cima resolve o conflito sem misturar o que é da Base com o que é dele. A revisão do PR de cima em paralelo com a Base é o ganho do empilhamento, e o merge não corre risco porque o próprio GitHub o barra.

**Opções consideradas.**

- **Reparar contra o tronco com a Base aberta.** Põe na branch do Trabalho commits do tronco que não estão na Base, e o PR de cima passa a mostrar mudanças que não são dele.
- **Atualizar a Base sobre o tronco.** Dá um novo head ao PR da Base, já Pronto, por causa do Trabalho de cima: a Base perde a Prontidão e volta à revisão sem ter mudado de intenção. Vale desde #1214 quando a Base está limpa: o rebase do fundo é mecânico, o diff dele não muda, e só assim a pilha inteira fica integrável; o custo é uma nova avaliação do fundo.

**Consequências.**

- Um Trabalho empilhado pode ficar Pronto com o PR `CONFLICTING` só quando o conflito é herdado da Base; o `show` e o Painel explicam que a fábrica resolve o conflito depois do merge da Base.
- O estado deixa de valer quando o PR não conflita mais, quando o head da Base muda ou quando a Base é entregue.
- Sem migração: um Trabalho já parado em `REPAIR_EVENT_ALREADY_TREATED` por esse conflito é reclassificado na próxima avaliação.
- Uma adoção recusada deixa os motivos no history do Trabalho. Um Trabalho já parado em `BASE_TARGET_CHANGED` por um push próprio sobre a Base entregue é reclassificado na próxima avaliação, sem migração.
