# language: pt
Funcionalidade: Entrega, do Ticket ao PR
  A fábrica leva um Ticket Pronto para agente até um Trabalho Pronto para revisão humana.
  O merge é sempre do desenvolvedor, e só depois dele o Trabalho está Entregue.

  Cenário: Um Ticket vira um Trabalho Pronto para revisão humana
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O PR continua rascunho enquanto um check obrigatório não passa
    Dado um repositório que exige o check "build" para o merge
    E um Trabalho com PR rascunho publicado
    Quando o check "build" começa a rodar
    Então o PR continua rascunho
    E a CLI mostra que o Trabalho espera o check "build"
    Quando o check "build" passa
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O merge do desenvolvedor entrega o Trabalho
    Dado um Trabalho Pronto para revisão humana
    Quando o desenvolvedor faz o merge do PR
    Então a CLI mostra o Trabalho como Entregue
    E a branch do Trabalho some do GitHub
    E a CLI mostra a limpeza do Trabalho concluída
