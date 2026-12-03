# 0007. Quem desbloqueia um Trabalho é o desenvolvedor, pelo issue tracker ou pelo GitHub

Status: aceita (2026-12-03, grilling de #252). Ainda não implementada: até a spec de #252 entrar, o código se comporta como o Contexto descreve.

**Contexto.** A fábrica vai rodar num servidor para um time. Quem conhece um Trabalho é quem escreveu o Ticket e revisa o PR, e essa pessoa não tem acesso à máquina. Em 2026-12-03, doze Bloqueios só saíam por um comando da CLI na instalação (`factory resume` e suas variantes, `grant`, `reopen`, `reevaluate-publication`), nove não tinham saída nomeada (o próximo passo dizia "decide explicitly") e nenhum Bloqueio de Trabalho era publicado no tracker. No GitHub, só as contas da lista `operators` da configuração respondiam Perguntas e pediam Reparos. No Jira bastava a permissão de comentar no Card, e a admissão nunca olhou quem pôs a label.

**Decisão.**

- **O dono de um Bloqueio é definido pela sua saída, não pelo que está parado.** É do operador quando a saída exige a máquina ou as contas da instalação. É do desenvolvedor quando a saída é uma decisão sobre o Trabalho ou um conteúdo no tracker ou no repositório. Não é de ninguém quando basta tempo ou outra tentativa. Todo Bloqueio tem saída nomeada.
- **A fábrica se recupera sozinha antes de pedir uma pessoa.** Uma perda ou incerteza que não pede julgamento gasta uma unidade do orçamento de recuperações e não cria Bloqueio: pedido do Builder perdido, fim ou início de Execução incerto, Pergunta do Builder perdida, Revisor além das retentativas, base de ambiente não preparada, disco preservado reprovado na verificação.
- **A saída do desenvolvedor é um ato nativo ou uma Pergunta da fábrica, nunca um comando espelhado da CLI.** Onde existe ato nativo, ele basta: reabrir o PR, fazer o commit na base, restaurar a base do PR. Onde não existe, a fábrica pergunta no Ticket, numa forma só: `continue` autoriza mais uma tentativa (no orçamento esgotado, concede de novo o limite inicial daquele contador) e `end` cancela o Trabalho. Não existe `/factory resume` nem `/factory grant`.
- **A label de admissão é o estado.** A fábrica trabalha num Ticket enquanto ele está aberto e com a label. Colocar a label começa um ciclo. Tirar a label ou fechar a issue cancela o Trabalho, depois de duas leituras seguidas sem ela. A fábrica tira a label quando o ciclo termina, por entrega, por `end` ou por cancelamento, e a label só vale como pedido de novo ciclo depois de confirmada essa saída. Issue fechada com o PR do Trabalho mergeado é entrega, não cancelamento. A suspensão por autorização retirada deixa de existir.
- **No GitHub, quem comanda é reconhecido pela associação com o repositório**: `OWNER`, `MEMBER` ou `COLLABORATOR`, a regra que já seleciona os comentários entregues ao Builder. A chave `operators` sai da configuração, numa versão nova do esquema. Bots e comentários feitos por Apps continuam recusados.
- Quando um Trabalho para à espera de um ato nativo ou do operador, a fábrica publica um Aviso no Ticket, uma vez por Bloqueio.
- Os comandos de Trabalho da CLI continuam, como alternativa de quem tem a máquina, e nenhuma saída do desenvolvedor existe só neles. Triagem, limpeza, esquecimento e pausa continuam com o operador.

**Razão.** O operador deve ser necessário só para a instalação. Cada alternativa descartada devolvia a ele um Trabalho, ou custava mais do que o caminho escolhido:

- Classificar o Bloqueio pelo que ele para, como o campo `scope` fazia. `RECOVERY_BLOCKED` para um Trabalho só, e a saída dele era um comando na máquina.
- Espelhar a CLI em comentários (`/factory resume`, `/factory grant`). Cada verbo pede parser, autorização, resposta e deduplicação nos dois trackers, e o desenvolvedor precisa saber quando cada um vale. A Pergunta feita pela fábrica já existia, para a branch que some de `origin` e para a divergência, e leva o aviso junto com a saída.
- Manter a lista `operators`, ou renomeá-la. Cada pessoa nova no time exigiria o operador editando a configuração na máquina. Aceitar a chave e ignorá-la deixaria o operador acreditando que só as contas listadas comandam.
- Consultar na API a permissão exata de cada autor (escrita ou acima). Custa uma chamada por autor; fica para quando um time tiver membros que não devem comandar.
- Pedir o novo ciclo tirando e recolocando a label, ou com um comando `/factory new`. O primeiro é pouco intuitivo e depende de ler o histórico de labels. O segundo obrigaria a fábrica a ler os comentários de todo Ticket encerrado.
- Manter a pausa quando a label sai. Ela preserva o trabalho num engano, mas a Execução em curso não era cortada, e o Ticket é lido na primeira Execução do Trabalho, de modo que a retomada seguia com o texto antigo.

**Riscos residuais.**

- `MEMBER` é membro da organização mesmo sem escrita no repositório. Um colega só com leitura pode responder uma Pergunta ou liberar orçamento. O PR continua exigindo review e merge humanos.
- Tirar a label por engano custa o ciclo. A janela para desfazer são as duas leituras: de um a dois minutos no polling padrão. O mantenedor aceitou este risco com ressalva.
- Mover o Ticket para outra label de triagem cancela o Trabalho.
- O Ticket Entregue perde a label, e com ela o filtro de issues fechadas por label.
- Uma automação que recoloca a label em toda issue aberta reinicia um Trabalho cancelado.
- Não há teto para respostas `continue`; cada uma fica no histórico do orçamento com o autor.
- Num Bloqueio do operador, a única saída do desenvolvedor é cancelar, e o operador não recebe notificação: ele vê o Bloqueio pela CLI e pelo Painel.
