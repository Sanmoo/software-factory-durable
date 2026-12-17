# 0026. A fábrica confia nas validações que o Builder declara

Status: aceita (ticket #794, 2026-12-12). Emendada pela [0029](0029-a-declared-gate-that-did-not-pass-gains-a-label-on-the-pr.md): uma
Validação declarada `failed` ou `not-run` continua sem impedir a publicação nem a prontidão, e agora põe o rótulo `factory:gate-not-passed`
no PR. Substitui a parte de "prova de execução" da verificação do fim da Execution (ticket 13) e completa a decisão do ticket 636 sobre
validações não declaradas.

## Contexto

Desde o ticket 13 a fábrica conferia, por conta própria, se o Builder tinha rodado mesmo as validações que declarava. O Host registrava cada
chamada de `bash` do Builder e o conteúdo do checkout antes e depois dela, e o Control só aceitava uma validação como `passed` quando a última
chamada do comando **exato**, sozinha, tinha saído verde sobre o conteúdo final capturado. Uma declaração que a conferência não conseguia
provar virava motivo de não-publicação (`GATE_NOT_CURRENT`, `GATE_RESULT_UNVERIFIED`, `GATE_RESULT_UNKNOWN`, `GATE_FAILED`,
`GATE_NOT_RUN`, `GATES_NOT_BOUND_TO_FINAL_CONTENT`, `WAIVER_NOT_AUTHORIZED`, `WAIVER_CANNOT_BYPASS_REQUIRED_CHECK`) ou, antes disso, uma
recusa na própria entrega (`HANDOFF_GATE_NOT_DOCUMENTED`, `HANDOFF_GATE_NOT_RUN`, `HANDOFF_GATE_FAILED`).

A #636 já tinha decidido que garantir a execução das validações não é papel da fábrica, mas retirou só o bloqueio por validação **não declarada**.
Quem declarava continuava sujeito a toda a conferência, e ela é frágil: o caso #790 tinha o código pronto, a última revisão sem achados, e
o Builder tinha rodado `npm run test:fast` e `npm run test:ci` com `| tail` no fim do comando depois da correção. As duas rodadas passaram;
a fábrica só reconhece a chamada com o comando exato, e a última era de antes da correção. O Trabalho parou em
`PUBLICATION_NOT_PUBLISHABLE (REVIEW_NOT_VERIFIED, VERIFICATION:GATE_NOT_CURRENT:test-fast, VERIFICATION:GATE_NOT_CURRENT:test-ci)`, com uma
Pergunta `continue|end` que gastou uma recuperação e ficou horas esperando uma pessoa sem haver nada para ela decidir.

## Decisão

A fábrica **confia no que o Builder declara** sobre as validações e não tenta verificar se foram executadas.

- A declaração carrega o resultado: `passed` (rodou e passou), `failed` (rodou e falhou) ou `not-run` (não rodou); as duas últimas exigem
  o motivo que o Builder dá. Não existe mais o estado `run` sem resultado (não há resultado observado a ligar a ele) nem a dispensa
  (`waived`): uma validação nunca precisa de autorização para não passar, porque não passar não bloqueia nada.
- Nenhum motivo ligado à prova de execução impede a entrega ou a publicação. Saem os oito motivos de verificação acima e as três recusas de
  entrega acima, junto com o código que só existia para eles: o registro de chamadas do `bash` do Builder com as sondas de conteúdo em volta
  de cada comando, o modo `probe` do programa de captura, a conferência de comando documentado e a dispensa autorizada de validação.
- O que o Builder declara continua visível, identificado como declaração dele: no `factory show`, no Painel e no PR. Uma validação declarada
  falha ou não executada vai para uma seção própria do corpo do PR, com o motivo dado pelo Builder; não há aviso no título nem check novo.
- As demais condições da verificação continuam valendo: as duas Opiniões atuais e correlacionadas da rodada revisada, o conteúdo final
  revisado, e a correlação dos Tratamentos (um tratamento de achado desconhecido ainda é motivo).
- Os checks do PR no GitHub continuam observados pela prontidão como antes. O `requiredCheck` que o Builder nomeia numa validação declarada
  continua sendo lido dali: a GitHub readiness observa o check, e a declaração nunca o satisfaz.

## Consequências

- A qualidade é a do quality gate do próprio projeto (a CI do repositório e os checks do PR) e a da revisão humana do PR, como na #636.
- Uma validação declarada `passed` sem ter rodado é possível; o preço é o mesmo da #636: a confiança na declaração, com o check do PR e a
  revisão humana como rede. O PR mostra a declaração, e quem revisa sabe que ela é do Builder.
- A Pergunta `continue|end` e a recuperação gasta por falta de prova deixam de existir; um Trabalho pronto publica.
- A skill `implement` perde as regras que existiam só por causa da conferência (rodar cada validação exata, sozinha e por último, nunca dentro de
  um comando composto, e a dispensa autorizada) e passa a pedir uma declaração verdadeira e útil a quem revisa. A skill `pr` ganha a seção
  "Gates declarados".
- Acabou a prova de que o resultado é do conteúdo final: `GATES_NOT_BOUND_TO_FINAL_CONTENT` sai. Uma validação que rodou num conteúdo anterior é
  uma declaração do Builder, e o check do PR cobre o conteúdo que o GitHub tem.
