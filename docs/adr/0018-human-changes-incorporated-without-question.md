# 0018. A fábrica incorpora sozinha a mudança humana na branch do Trabalho

Status: aceita (#580, 2026-12-07). Ainda não implementada: até os tickets de #580 entrarem, o código se comporta como o Contexto descreve.

**Contexto.** Quando uma pessoa faz push na branch de um Trabalho, a fábrica abre uma divergência do tipo `change`, faz uma Pergunta no Ticket e espera a resposta: `incorporate` abre uma Execução de reconciliação, `discard <tip>` autoriza descartar exatamente aquela ponta. A regra veio do [ticket 21 do tracker anterior](../../.scratch/software-factory-mvp/issues/21-human-changes-and-explicit-lease.md) e da [spec do MVP](../../.scratch/software-factory/spec.md), §10.1 ("Padrão: preservar/incorporar mudanças humanas; descarte exige autorização específica"). Na prática a resposta é quase sempre `incorporate`, e enquanto ela não vem o Trabalho fica parado por uma decisão que não pede julgamento. A Pergunta também promete que nada será escrito na branch até a resposta, e a promessa não é cumprida: o portão de preservação não sabe da divergência aberta e publica com lease sobre a ponta humana, substituindo o commit humano (#580).

**Decisão.**

- **A divergência humana do tipo `change` é incorporada pela fábrica sem Pergunta.** Ao detectá-la, a fábrica começa sozinha uma Execução de reconciliação para a ponta humana atual: integra a ponta humana (rebase, ou a estratégia de atualização documentada no AGENTS do repositório), resolve os conflitos mantendo a intenção humana, roda de novo as Validações e as duas revisões e publica com lease exatamente sobre a ponta humana. Os commits humanos nunca são reescritos, reordenados ou removidos pela fábrica; um achado sobre código humano é corrigido num commit novo da fábrica.
- **A fábrica conta o que fez num Relato de incorporação** (Incorporation report): um comentário no PR, ou no Ticket quando ainda não há PR, com os commits humanos incorporados, a ponta publicada, a estratégia usada e os conflitos resolvidos. Sai uma vez por incorporação. Não é um Aviso, porque o Trabalho não para, nem uma Pergunta, porque não espera resposta.
- **Descartar commits humanos é um ato nativo do desenvolvedor**: um revert ou um force push na branch. A resposta `discard` deixa de existir, e com ela a Pergunta de divergência.
- A fábrica só pergunta (`ask_user` do Builder) quando a mudança humana contradiz o Ticket e não pode ser mantida.
- Cada reconciliação gasta o orçamento normal de Execuções do Trabalho; o orçamento esgotado leva ao Bloqueio que já existe (`continue`/`end`).

Esta ADR supera o ticket 21 e a §10.1 da spec do MVP do tracker anterior no que eles dizem da Pergunta de divergência e da autorização de descarte; o lease explícito sobre a ponta esperada continua valendo. Ela aplica a [ADR 0007](0007-developer-unblocks-works-through-the-tracker.md): a fábrica se recupera sozinha antes de pedir uma pessoa, e a saída do desenvolvedor é um ato nativo sempre que ele existe.

**Razão.** Incorporar a mudança humana já era o padrão da spec; a Pergunta só confirmava esse padrão e custava um Trabalho parado. Descartar é a exceção, e o desenvolvedor já tem o ato nativo para isso. Alternativas descartadas:

- Manter a Pergunta e só corrigir o portão de preservação. O portão deixaria de apagar o commit humano, mas o Trabalho continuaria parado à espera de uma resposta quase sempre igual.
- Esperar uma janela de tempo (debounce) entre pushes humanos antes de incorporar, ou um contador de orçamento próprio para reconciliações. Ambos acrescentam estado e configuração sem um caso que os peça; pushes seguidos geram reconciliações seguidas, limitadas pelo orçamento.
- Um comando novo (`/factory discard` ou da CLI) para descartar. Repetiria o que o revert e o force push já fazem, contra a ADR 0007.

**Riscos residuais.**

- A fábrica pode alterar arquivos humanos ao resolver conflitos e ao corrigir achados, sem confirmação prévia. As revisões e o Relato de incorporação mostram essas alterações, e o PR continua exigindo review e merge humanos.
- Um push humano feito por engano é incorporado; desfazê-lo é um revert ou force push do desenvolvedor.
- Pushes humanos em série gastam o orçamento de Execuções do Trabalho e podem levá-lo ao Bloqueio de orçamento esgotado.
