# language: pt
Funcionalidade: Painel
  O Painel mostra, só para leitura, o estado da fábrica e dos seus Trabalhos.

  Cenário: O Painel mostra o Trabalho que espera a revisão humana
    Dado um Trabalho Pronto para revisão humana
    Quando o operador abre o Painel
    Então o Painel lista o Trabalho em "Sua vez", com o seu Ticket
    E o Painel mostra "Pronto para revisão humana" na Revisão humana do Trabalho
    Quando o operador abre o Trabalho no Painel
    Então o Painel mostra o PR do Trabalho
