# language: pt
Funcionalidade: Feedback humano no PR
  Depois de publicado o PR, a fábrica acompanha o que acontece nele.
  Mudanças pedidas pelo desenvolvedor, a falha de um check obrigatório e um conflito com a base
  abrem um Reparo, e a proposta do Reparo é publicada no mesmo PR.

  Cenário: O desenvolvedor pede mudanças no review e a fábrica abre um Reparo
    Dado um Trabalho Pronto para revisão humana
    Quando o desenvolvedor pede mudanças no review do PR: "Troque o título da página"
    Então a fábrica devolve o PR a rascunho
    E a CLI mostra o Trabalho em Reparo por mudanças pedidas no review
    Quando o Builder entrega outra proposta para o pedido "Troque o título da página"
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: Um check obrigatório falha e a fábrica abre um Reparo
    Dado um repositório que exige o check "build" para o merge
    E um Trabalho com PR rascunho publicado
    Quando o check "build" falha
    Então o PR continua rascunho
    E a CLI mostra o Trabalho em Reparo por falha do check "build"
    Quando o Builder entrega outra proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    E o check "build" passa
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O PR entra em conflito com a base e a fábrica abre um Reparo
    Dado um Trabalho Pronto para revisão humana
    Quando o desenvolvedor faz o merge de outro PR, que entra em conflito com o PR do Trabalho
    Então a fábrica devolve o PR a rascunho
    E a CLI mostra o Trabalho em Reparo por conflito com a base
    Quando o Builder incorpora a base e entrega outra proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O review de uma pessoa de fora do repositório não abre Reparo
    Dado um Trabalho Pronto para revisão humana
    Quando uma pessoa de fora do repositório pede mudanças no review do PR: "Reescreva tudo"
    Então o PR continua fora de rascunho
    E a CLI continua mostrando o Trabalho como Pronto para revisão humana

  Cenário: O desenvolvedor pede um Reparo em comentário no PR
    Dado um Trabalho Pronto para revisão humana
    Quando o desenvolvedor pede um Reparo em comentário no PR: "Troque o título da página"
    Então o Ticket recebe um comentário da fábrica aceitando o pedido
    E a fábrica devolve o PR a rascunho
    E a CLI mostra o Trabalho em Reparo por pedido do desenvolvedor
    Quando o Builder entrega outra proposta para o pedido "Troque o título da página"
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana
