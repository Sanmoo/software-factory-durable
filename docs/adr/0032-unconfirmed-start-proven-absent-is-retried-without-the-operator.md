# 0032. O Início não confirmado provado ausente é tentado de novo sem o Operator

Status: aceita (spec #1225).

## Contexto

Um boot cujo pedido o adapter não respondeu de forma legível (`START_*_START_UNCONFIRMED`, por exemplo um 503 da API do lizard) virava um Hold sem nova tentativa. Só a reconciliação no reinício do controlador provava, pelo inventário do adapter, que o Sandbox não tinha começado, e depois disso o Work ainda ficava em `RECOVERY_BLOCKED` à espera de `factory resume --retry-blocked-start`. Em 18/12 (#1156), uma queda de cerca de uma hora do lizard deixou um Slot ocupado por mais de uma hora e pediu duas ações manuais; a fase do Work mostrava `awaiting-readiness` e não o Hold.

## Decisão

- Com o controlador rodando, a fábrica refaz a cada 5 min, para cada Hold de Início não confirmado, a mesma verificação de inventário da reconciliação no reinício. Vale para todos os adapters.
- Quando o inventário prova que o Sandbox não começou, no reinício ou na sonda, a fábrica confirma a Cessação, libera o Slot e põe o Work na espera de capacidade (ticket 50): mesmo lugar na fila, nada cobrado.
- O 3º Início não confirmado seguido do mesmo Work bloqueia como antes (`RECOVERY_BLOCKED`, `--retry-blocked-start`). Um boot operacional ou outro código zera a contagem.
- O critério é a prova de ausência, não a causa: o HTTP status não é lido.

## Consequências

- O Slot de um Hold de Início não confirmado fica preso no máximo cerca de 5 min depois de o adapter voltar a responder.
- Um adapter que alterna entre responder e cair gasta até três boots antes do bloqueio.

## Alternativas recusadas

- **Só mostrar o Hold na fase.** O Slot continuaria preso até um reinício.
- **Filtrar pelo HTTP 503.** O registro não guarda o status, e o que libera o Slot com segurança é a prova de ausência.
- **Gastar uma recuperação na nova tentativa.** Uma queda do provedor consumiria o orçamento do Work, o que a #1224 já recusou para a Perda de contato.
