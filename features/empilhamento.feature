# language: pt
Funcionalidade: Empilhamento
  Um Trabalho que depende de outro Trabalho aberto entra na pilha dele, em vez de esperar o merge.

  Cenário: Uma Dependência ligada depois da publicação empilha o Trabalho
    Dado um repositório com PRs empilhados ligados
    E os Tickets "A" e "B" no GitHub, cada um com o seu Trabalho e o seu PR aberto contra o tronco
    Quando o Ticket "B" ganha o Ticket "A" como Dependência
    Então o PR do Trabalho do Ticket "B" passa a apontar para a branch do PR do Trabalho do Ticket "A"
    E os dois PRs formam uma stack nativa, com o do Ticket "A" embaixo
    E a CLI mostra o Trabalho do Ticket "B" empilhado sobre o do Ticket "A"
