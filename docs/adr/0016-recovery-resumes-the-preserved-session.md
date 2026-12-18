# 0016. A Recuperação retoma a sessão preservada do Builder

Status: aceita (#470, 2026-12-06).

**Contexto.** Toda Recuperação de um Builder abria uma sessão nova: depois de uma interrupção (`OPERATIONAL_RECOVERY`), de uma parada administrativa (`ADMINISTRATIVE_STOP`) ou de um orçamento esgotado com progresso (`BUDGET_CONTINUATION`). A sessão interrompida ficava guardada como evidência e nunca era continuada. A regra veio da V2-18 (pacote da substituta, "sem transcript nem resumo da sessão anterior"). Ela foi decidida para a **perda de ambiente**, mas também era aplicada quando o workspace tinha sido preservado. Em tarefas longas, a sessão nova refazia leituras e medições que a anterior já tinha feito. A troca planejada de boot já continuava a mesma sessão, e a resposta a uma Pergunta também.

**Decisão.**

- Uma Recuperação com o ambiente preservado retoma a sessão nativa que a Execução anterior registrou. A regra vale para interrupção, parada administrativa e orçamento esgotado com progresso. A decisão é a mesma da retomada depois de uma resposta (`sessionDecision`): a sessão precisa estar registrada, e o Host precisa observá-la íntegra e compatível, com o mesmo pacote de skills e as mesmas políticas.
- A sessão substituta sem transcript (V2-18) fica restrita a dois casos: ambiente perdido e `origin` divergente do que a sessão conhecia. Uma sessão ausente, alterada ou incompatível também cai para uma sessão nova, com a instrução de recuperação de sempre.
- A sessão substituta continua sem transcript e sem resumo. Ela recebe, como dado, os Commits perdidos: os commits que a sessão perdida fez depois do último push que deu certo, com hash e assunto, extraídos de forma determinística da sessão perdida guardada no host. A conduta pede que o Builder refaça cada um ou declare numa Nota do Builder por que não refaz. Uma sessão que não pode ser lida vira um aviso com o código, nunca uma lista vazia. (#1133)
- A mensagem de retomada é um `continue` que diz o motivo e, quando conhecida, a causa. Ela avisa que a última chamada de ferramenta tem efeito incerto e que o que não estava commitado pode ter sido perdido, e repete a conduta da V2-19: inspecionar antes de repetir e nunca repetir às cegas. Ela não traz o resumo de estado, porque a sessão já tem o contexto.
- Se os Workers recusarem a sessão ao lançar (`SESSION_*`), a mesma ativação cai para a sessão nova, e a recusa fica registrada na decisão da Execução e no histórico.
- A contagem de Recuperações e continuações não muda; muda só a sessão. `factory show` mostra, por Execução, se a sessão foi retomada ou substituída, e por quê.

**Razão.** Um ambiente preservado ainda é o ambiente que a sessão conhecia. Descartar a conversa nesse caso só custa tempo e tokens. A desconfiança da V2-18 vale para o que de fato mudou: um ambiente que morreu ou uma branch reescrita.

**Consequência.** A sessão retomada carrega o contexto acumulado, inclusive o que levou à interrupção. O efeito incerto da última chamada é tratado pela conduta da mensagem, não por uma sessão limpa. Uma parada administrativa (limpa ou forçada, com a cessação confirmada) fecha o canal do worker antes de a conclusão dele voltar; por isso o fim dela registra a sessão que o Host encontra no boot encerrado pelo registro de lançamento daquela invocação (#541), e a Recuperação seguinte a retoma pela mesma regra. Sem sessão encontrável, ou se a busca não responde no prazo, a Recuperação abre uma sessão nova com o motivo `SESSION_NOT_RECORDED`.
