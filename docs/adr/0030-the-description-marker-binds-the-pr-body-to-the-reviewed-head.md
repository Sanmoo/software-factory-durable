# 0030. O marcador da descrição amarra o corpo do PR ao head revisado

Status: aceita (spec #1091, ticket #1150, 2026-12-17).

## Contexto

Depois de um Reparo, o corpo do PR do Work continuava o da publicação anterior, e a fábrica aceitava a Publicação: o Gate de descrição
confere só a forma do corpo (marcador, seções, link do Ticket, caminho local, bloco longo, Evidência visual), e o marcador identificava só o
Work. Um corpo antigo, já conforme, passava sem mudança. Nos casos da #1091, ou o `gh pr edit` falhou no guest e a sessão acabou antes de
um contorno, ou o Builder nem editou o corpo.

## Decisão

- **O marcador leva o head.** A primeira linha do corpo passa a ser `<!-- software-factory:work:<work-id> head:<sha> -->`, com o sha
  completo. A checagem da descrição recusa, com `MARKER_HEAD_MISMATCH`, um marcador cujo head não é o head revisado da Publicação; no Work
  e na Pergunta o motivo aparece como `DESCRIPTION_NONCONFORMANT:MARKER_HEAD_MISMATCH`. A regra vale nos dois pontos que já chamam a
  checagem: a decisão da Descoberta sobre o PR próprio existente e o registro da descrição ao ligar o PR. A classificação do PR próprio
  aceita as duas formas, com e sem head, e qualquer head: a identidade do PR continua sendo o id do Work.
- **O head revisado, não o head verificado.** Depois do merge da Base, a fábrica adota o rebase que o GitHub faz num Stacked Work como head
  verificado, sem nova publicação do Builder; o head que os Revisores verificaram fica guardado. O marcador é comparado com esse head
  revisado, a mesma regra que a prontidão usa. Comparar com o head verificado bloquearia todo Stacked Work depois do merge da sua Base.
- **Transição.** Um marcador sem head só é aceito num PR que a fábrica já tinha ligado naquele mesmo head revisado. Num head novo, de um
  Reparo inclusive, o marcador sem head é recusado com o mesmo motivo.
- **Depois de uma sessão de publicação com sucesso**, o Gate de descrição devolve a recusa ao Builder como qualquer outro motivo de forma:
  três recusas seguidas bloqueiam com a Pergunta, e nada gasta Orçamento. A instrução de publicação e a instrução de correção trazem o
  marcador com o head.
- **Depois de uma sessão que terminou sem sucesso depois do push**, a Descoberta bloqueia a Publicação em vez de ligar o PR com o corpo
  antigo. O próximo passo do bloqueio e a Pergunta mostram o marcador exato, para uma pessoa corrigir o corpo no GitHub e responder
  `continue`, que relê o GitHub.
- **Antes de qualquer tentativa no head**, o PR próprio que já está no head verificado (o trabalho em andamento do Builder ou uma
  preservação o levou até ali) e cuja única falta é o marcador de outro head não é ligado nem bloqueado: a fábrica pede uma ativação de
  publicação, sem push, que atualiza a descrição. Sem isso, um Reparo cujo commit já estava no PR seria ligado com o corpo antigo, sem
  nenhuma sessão que pudesse corrigi-lo.
- **A conferência continua só de forma.** Nenhuma checagem da fábrica compara o Summary ou a Validação do corpo com o diff.

## Alternativas recusadas

- **Exigir que o hash do corpo mude.** A fábrica já grava o sha256 do corpo ao ligar o PR. Não muda o marcador nem precisa de transição,
  mas só vale depois de uma publicação do Builder (não serve à Descoberta comum nem ao rebase do GitHub) e aceita qualquer edição mínima.
- **A rodada de revisão no marcador.** Duas publicações podem ter a mesma rodada, e uma Publicação pode não ter rodada conhecida.
- **Um agente que compara o Summary com o diff.** Pegaria um corpo reescrito só nos números, mas interpreta conteúdo, gasta modelo em cada
  publicação e quebra a regra de que a conferência da descrição é de forma. Fica fora até haver um papel com dono e custo definidos.

## Consequências

- O marcador do corpo diz qual head ele descreve; um corpo não editado depois de um head novo não é aceito, e o Work registra o motivo.
- Quando a sessão de publicação termina sem sucesso depois do push, a Descoberta bloqueia a Publicação; o próximo passo e a Pergunta
  mostram o marcador exato, para uma pessoa corrigir o corpo no GitHub e responder `continue`.
- Num Reparo que não gera commit novo, o marcador antigo já cita o head certo: a regra não detecta um corpo que não foi editado ali.
- Um Summary reescrito só em parte, com o marcador novo, continua passando: a instrução é a única defesa contra ele.
