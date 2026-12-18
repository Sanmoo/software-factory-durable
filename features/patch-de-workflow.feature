# language: pt
Funcionalidade: Patch de workflow
  Num repositório que não deixa a fábrica alterar workflows, a mudança de workflow de um Ticket que também pede código
  chega ao PR como Patch de workflow, numa seção própria, e o PR fica rascunho até a branch do Trabalho recebê-la.

  Cenário: O push do desenvolvedor aplica o Patch de workflow e o Trabalho fica Pronto para revisão humana
    Dado um repositório que não deixa a fábrica alterar workflows
    E um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder entrega uma proposta com a mudança de workflow como Patch de workflow
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então o PR continua rascunho
    E o PR traz o Patch de workflow numa seção própria
    E o PR recebe um Aviso da fábrica com a causa e as duas saídas
    E a CLI mostra o Trabalho com o Bloqueio do Patch de workflow
    E o Ticket não recebe Pergunta da fábrica
    Quando o desenvolvedor faz push do Patch de workflow na branch do Trabalho
    E o Builder incorpora o push do desenvolvedor e entrega outra proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta no mesmo PR
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana
    E o PR continua com um único Aviso do Patch de workflow
