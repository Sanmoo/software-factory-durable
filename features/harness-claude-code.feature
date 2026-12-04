# language: pt
Funcionalidade: Harness Claude Code
  O operador escolhe o Claude Code como Harness do Builder e dos Revisores. Quando a
  credencial ou a quota falham, a fábrica mostra a causa e não gasta as recuperações do Trabalho.

  Cenário: O limite de quota faz o Trabalho esperar e voltar sozinho
    Dado uma instalação com o Builder no Harness Claude Code
    E um Trabalho em execução
    Quando o Builder esbarra no limite de quota do Harness, com reinício às 19:00
    Então a CLI mostra que o Trabalho aguarda a quota do Harness até as 19:00
    E o Painel mostra que o Trabalho aguarda a quota do Harness
    Quando chegam as 19:00
    Então a CLI mostra um Trabalho em execução para o Ticket

  Cenário: Durante a espera de quota, outro Trabalho não começa
    Dado uma instalação com o Builder no Harness Claude Code
    E um Trabalho que aguarda a quota do Harness
    Quando o desenvolvedor marca outro Ticket como pronto para agente
    Então a CLI mostra que o novo Trabalho aguarda a quota do Harness

  Cenário: A credencial recusada bloqueia o Trabalho e diz o que fazer
    Dado uma instalação com o Builder no Harness Claude Code
    E um Trabalho em execução
    Quando o Builder tem a credencial recusada pelo Harness
    Então a CLI mostra o Trabalho com um Bloqueio de credencial do Harness
    E a CLI mostra `factory login --harness claude-code` como próximo passo

  Cenário: A quota de um Revisor faz o Trabalho esperar e a revisão volta sozinha
    Dado uma instalação com os Revisores no Harness Claude Code
    E um Trabalho em revisão
    Quando o Revisor de Standards esbarra no limite de quota do Harness, com reinício às 19:00
    Então a CLI mostra que o Trabalho aguarda a quota do Harness até as 19:00
    E o Painel mostra que o Trabalho aguarda a quota do Harness
    Quando chegam as 19:00
    Então a CLI mostra um Trabalho em execução para o Ticket

  Cenário: A credencial recusada de um Revisor bloqueia o Trabalho e diz o que fazer
    Dado uma instalação com os Revisores no Harness Claude Code
    E um Trabalho em revisão
    Quando o Revisor de Spec tem a credencial recusada pelo Harness
    Então a CLI mostra o Trabalho com um Bloqueio de credencial do Harness
    E a CLI mostra `factory login --harness claude-code` como próximo passo
