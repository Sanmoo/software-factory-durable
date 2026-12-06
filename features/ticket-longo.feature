# language: pt
Funcionalidade: Ticket longo
  O prompt do Builder leva a referência do Ticket e um resumo curto; o texto inteiro, com o comentário longo do desenvolvedor, ele lê
  com a ferramenta da fábrica. O tamanho do Ticket não impede a primeira Execução nem a Recuperação.

  Cenário: Um comentário longo do desenvolvedor não impede a Recuperação depois da Perda do Sandbox
    Dado um Ticket no GitHub com um comentário do desenvolvedor de 12 KB
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder lê o Ticket inteiro e começa o comando "mvn deploy"
    E o Sandbox do Builder morre
    Então a CLI mostra a perda do Sandbox do Trabalho
    Quando o Builder retoma numa sessão substituta, que sabe que "mvn deploy" ficou incerto, lê o Ticket inteiro e entrega uma proposta
    Então a CLI mostra uma recuperação gasta
    Quando os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana
