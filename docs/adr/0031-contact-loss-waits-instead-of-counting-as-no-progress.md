# 0031. A Perda de contato espera em vez de contar como boot sem progresso

Status: aceita (spec #1224).

## Contexto

A regra V2-14 bloqueia com `NO_PROGRESS_BETWEEN_BOOTS` um Work cujos dois últimos boots terminaram por troca planejada ou Perda sem commit novo no `origin`. Ela existe contra o passo maior que um boot. Em 18/12, uma queda de cerca de uma hora da API da Lizard derrubou dois boots seguidos de dois Works em 12 min, e os dois foram bloqueados com o diagnóstico do passo longo (#1125, #966). A espera entre os boots era a da recuperação operacional (5/15/45 s), e cada Perda gastava uma das recuperações do Work.

## Decisão

- **Perda de contato**: a Perda cuja causa registrada é `GATE_OBSERVATION_UNAVAILABLE` ou `SANDBOX_CHANNEL_UNRECOVERABLE`, em qualquer adapter. A fábrica não vê o provedor; ela vê só que perdeu o contato com o Sandbox.
- A Perda de contato não conta para a V2-14 e não quebra a sequência: a V2-14 lê os dois últimos boots que não são Perda de contato.
- Depois de uma Perda de contato, o Work espera 5, 15 ou 45 min (1ª, 2ª e 3ª seguida) e retoma como numa recuperação operacional, sem gastar recuperação. A espera é só do Work.
- A 4ª Perda de contato seguida bloqueia com `SANDBOX_CONTACT_LOST` e uma Pergunta. Qualquer outro fim de boot zera a sequência.
- O registro de boots guarda a causa de cada Perda, e o diagnóstico de `NO_PROGRESS_BETWEEN_BOOTS` a mostra.

## Consequências

- Um guest que se derruba sozinho (ex.: falta de memória num teste) também perde o contato. Ele não é bloqueado pela V2-14: gasta até quatro boots e cerca de 65 min de espera antes de `SANDBOX_CONTACT_LOST`.
- Esta ADR emenda a V2-14 de `.scratch/software-factory-v2/spec.md`, que continua congelado.

## Alternativas recusadas

- **Só corrigir o diagnóstico.** A queda continuaria bloqueando o Work no segundo boot.
- **Só não contar para a V2-14.** As recuperações operacionais (3, com esperas de segundos) acabariam em minutos, e o bloqueio só mudaria de código.
- **Checagem de saúde do adapter antes do boot.** Exige uma porta nova nos três adapters, e no incidente a Lizard aceitou um boot que durou 8 min no meio da queda: uma checagem que responde bem não garante que o boot sobrevive.
- **Espera para todos os Works do adapter**, como a espera do Harness para a credencial. Pelo critério, um guest que cai sozinho seguraria todos os Works do adapter.
- **Usar os sinais do Builder** (`WORKER_SESSION_CLOSED_BY_HOST`, `WORKER_INTERRUPTED`). Aparecem também em falhas que não são de contato.
