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

  Cenário: O Painel mostra o teto de custo de um Trabalho cujo gasto não é medido
    Dado um mundo cujas atividades não medem o custo
    E um Trabalho Pronto para revisão humana
    E a CLI mostra o teto de custo do Trabalho sem medição
    Quando o operador abre o Painel
    E o operador abre o Trabalho no Painel
    E o operador abre o Uso do Trabalho no Painel
    Então o Painel mostra "teto sem medição" no teto de custo do Trabalho

  Cenário: O Trabalho muda de lista conforme de quem é a vez
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o operador abre o Painel
    Então o Painel lista o Trabalho em "Vez da fábrica", com o seu Ticket
    Quando o Builder entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então o Painel lista o Trabalho em "Sua vez", com o seu Ticket
    Quando o desenvolvedor faz o merge do PR
    Então o Painel lista o Trabalho em "Encerrados", com o seu Ticket

  Cenário: O Painel mostra a Pergunta como Espera do Trabalho, sem Bloqueio
    Dado um Trabalho aguardando a resposta da Pergunta "Qual banco de dados usar?"
    Quando o operador abre o Painel
    Então o Painel lista o Trabalho em "Sua vez", com o seu Ticket
    E o Painel mostra uma Pergunta na Espera do Trabalho
    Quando o operador abre o Trabalho no Painel
    Então o Painel mostra a Pergunta "Qual banco de dados usar?"
    E o Painel mostra "nenhum" no Bloqueio do Trabalho

  Cenário: Sem a credencial, o Painel não mostra nada
    Dado um Painel que exige credencial
    E um Trabalho Pronto para revisão humana
    Quando o operador abre o Painel sem a credencial
    Então o Painel pede a credencial e não mostra nenhum Trabalho
    Quando o operador abre o Painel com a credencial
    Então o Painel lista o Trabalho em "Sua vez", com o seu Ticket

  Cenário: Com a fábrica parada, o Painel avisa e mostra a última observação
    Dado um Trabalho Pronto para revisão humana
    Quando o operador abre o Painel
    Então o Painel lista o Trabalho em "Sua vez", com o seu Ticket
    Quando o operador para a fábrica
    Então o Painel mostra "Controlador indisponível"
    E o Painel continua listando o Trabalho em "Sua vez", como última observação

  Cenário: O Painel mostra o Relatório da Retro
    Dado a Retro está ligada
    E um Trabalho difícil Entregue
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato e o link da issue
    Quando o operador abre o Painel
    E o operador abre as Retros no Painel
    Então o Painel lista a Retro concluída de "acme/project", com publicados 1 e não publicados 0
    Quando o operador abre a Retro no Painel
    Então o Painel mostra o Relatório da Retro como texto
    Quando o operador cancela os Pedidos de Triagem das issues
