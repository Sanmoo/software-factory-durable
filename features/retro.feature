# language: pt
Funcionalidade: Retro
  Uma Retro avalia os Works difíceis encerrados de um repositório e registra Candidatos: mudanças no
  ambiente em que os agentes trabalham, nunca no código do produto. O Retrospector investiga num
  Ambiente de Investigação, com o índice de cada Work e o clone do repositório só para leitura; a
  fábrica publica os Candidatos do repositório como issues no GitHub ou Cards no Jira, com um Pedido
  de Triagem, e a CLI mostra o resultado e o link de cada issue ou Card.

  Cenário: O Candidato do repositório vira issue e o ciclo chega ao Work
    Dado a Retro está ligada
    E um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder pergunta "Qual banco de dados usar?" e para
    Quando o desenvolvedor responde "PostgreSQL" no Ticket
    E o Builder recebe a resposta "PostgreSQL" e entrega uma proposta
    E os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Quando o desenvolvedor faz o merge do PR
    Então a CLI mostra o Trabalho como Entregue
    E a CLI mostra a Retro em investigação
    E a Retro em curso não ocupa Slot nem Capacidade de Triagem
    Quando o Retrospector registra um Candidato
    Então a issue do Candidato nasce no GitHub com o cabeçalho, o texto, a evidência e as labels
    E a CLI mostra a Retro concluída com o Candidato e o link da issue
    Então a CLI mostra o Pedido de Triagem da issue em investigação
    Quando o Triador da issue registra um Parecer com o desfecho "pronto para agente"
    Então a CLI mostra um Trabalho em execução para a issue

  Cenário: A Retro vence pelo relógio manual e a seguinte espera o período
    Dado a Retro está ligada
    E um Trabalho cancelado porque o desenvolvedor tirou a label do Ticket
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector termina sem registrar resultado nas duas tentativas
    Então a CLI mostra no status a última Retro falha, com o código "RETRO_ATTEMPTS_EXHAUSTED", e a próxima em 7 dias
    E a CLI continua sem mostrar outra Retro em investigação
    Quando passam 7 dias
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato
    E a CLI mostra no status a última Retro concluída, e a próxima em 7 dias
    Quando o operador cancela os Pedidos de Triagem das issues

  Cenário: O comando manual roda a Retro antes do vencimento
    Dado a Retro está ligada
    E um Trabalho cancelado porque o desenvolvedor tirou a label do Ticket
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector termina sem registrar resultado nas duas tentativas
    Então a CLI mostra no status a última Retro falha, com o código "RETRO_ATTEMPTS_EXHAUSTED", e a próxima em 7 dias
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato
    Quando o operador cancela os Pedidos de Triagem das issues

  Cenário: Um Work já tratado não gasta vaga de investigação
    Dado a Retro está ligada
    E uma instalação com uma vaga de investigação por Retro
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "B"
    Quando o operador pausa a fábrica pela CLI
    E o desenvolvedor tira a label do Ticket "A"
    Então a CLI mostra o Trabalho do Ticket "A" como Cancelado
    E o desenvolvedor tira a label do Ticket "B"
    Então a CLI mostra o Trabalho do Ticket "B" como Cancelado
    E a CLI mostra a Retro do repositório em espera na fila
    Quando o operador retoma a fábrica pela CLI
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector marca o Work do Ticket "A" como já tratado e investiga o Work do Ticket "B"
    Então a CLI mostra a Retro concluída com o Work do Ticket "A" já tratado e o do Ticket "B" investigado
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro concluída sem Work entregue

  Cenário: O Work não alcançado volta na Retro seguinte
    Dado a Retro está ligada
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "B"
    Quando o operador pausa a fábrica pela CLI
    E o desenvolvedor tira a label do Ticket "A"
    Então a CLI mostra o Trabalho do Ticket "A" como Cancelado
    E o desenvolvedor tira a label do Ticket "B"
    Então a CLI mostra o Trabalho do Ticket "B" como Cancelado
    E a CLI mostra a Retro do repositório em espera na fila
    Quando o operador retoma a fábrica pela CLI
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector não alcança o Work do Ticket "A" e investiga o Work do Ticket "B"
    Então a CLI mostra a Retro concluída com o Work do Ticket "A" não alcançado e o do Ticket "B" investigado
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação só com o Work do Ticket "A"
    Quando o Retrospector investiga o Work entregue
    Então a CLI mostra a Retro concluída com o Work investigado

  Cenário: A pausa segura a fila da Retro
    Dado a Retro está ligada
    E um Trabalho em execução
    Quando o operador pausa a fábrica pela CLI
    E o desenvolvedor tira a label do Ticket
    Então a CLI mostra o Trabalho como Cancelado, sem Execução em curso
    E a CLI mostra a Retro do repositório em espera na fila
    E a CLI continua sem mostrar a Retro em investigação
    Quando o operador retoma a fábrica pela CLI
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato
    Quando o operador cancela os Pedidos de Triagem das issues

  Cenário: Com mais Candidatos que retro.tickets, só os primeiros viram issues e os demais ficam por teto
    Dado a Retro está ligada
    E um Trabalho difícil Entregue
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra 5 Candidatos do repositório
    Então o GitHub tem 3 issues do Candidato de Retro
    E a CLI mostra a Retro concluída com 3 Candidatos publicados e 2 não publicados por teto
    Quando o operador cancela os Pedidos de Triagem das issues

  Cenário: Um reinício da fábrica no meio da publicação não cria a issue duas vezes
    Dado a Retro está ligada
    E um Trabalho difícil Entregue
    E que o GitHub cria a issue do Candidato e responde 503
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro em publicação
    E o GitHub tem a issue do Candidato de Retro
    Quando o operador reinicia a fábrica
    E a agenda da fábrica avança 1 minuto
    Então a CLI mostra a Retro concluída com o Candidato e o link da issue
    E o GitHub tem a issue do Candidato de Retro
    Quando o operador cancela os Pedidos de Triagem das issues

  Cenário: Uma falha passageira do GitHub é tentada de novo, e a Retro só conclui depois
    Dado a Retro está ligada
    E um Trabalho difícil Entregue
    E que o GitHub recusa a criação da issue com 502
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro em publicação
    E a CLI mostra a parada da publicação na Retro e no status
    Quando a agenda da fábrica avança 1 minuto
    Então a CLI mostra a Retro concluída com o Candidato e o link da issue
    E o GitHub tem a issue do Candidato de Retro
    E o GitHub recebeu 2 tentativas de criar a issue
    Quando o operador cancela os Pedidos de Triagem das issues

  Cenário: A Retro que falha não cria Bloqueio e deixa os Works elegíveis
    Dado a Retro está ligada
    E um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket
    Quando o desenvolvedor tira a label do Ticket
    Então a CLI mostra o Trabalho como Cancelado
    E a CLI mostra a Retro em investigação
    Quando o Retrospector falha por um motivo passageiro nas duas tentativas
    Então a CLI mostra a Retro como falha com o código "RETRO_ATTEMPTS_EXHAUSTED"
    E o Trabalho não ganha Bloqueio pela Retro
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação com o Trabalho do Ticket
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Candidato
    Quando o operador cancela os Pedidos de Triagem das issues

  Cenário: O Candidato da fábrica aparece só no Relatório da Retro
    Dado a Retro está ligada
    E um Trabalho difícil Entregue
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato da fábrica para o operador
    Então a CLI mostra a Retro concluída com o Relatório da Retro
    E o Relatório da Retro traz o Candidato da fábrica sob o audience "operator" com as datas do Work citado
    E o GitHub não tem issue do Candidato de Retro

  Cenário: A saída de repositório desligada não publica nada
    Dado a Retro está ligada
    E uma instalação com a saída de repositório desligada
    E um Trabalho difícil Entregue
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Relatório da Retro
    E o Relatório da Retro não traz o Candidato do repositório
    E o GitHub não tem issue do Candidato de Retro

  Cenário: A sobra do teto é publicada na Retro seguinte
    Dado a Retro está ligada
    E um Ticket "A" no GitHub
    E um Ticket "B" no GitHub
    Quando o desenvolvedor marca o Ticket "A" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "A"
    Quando o desenvolvedor tira a label do Ticket "A"
    Então a CLI mostra o Trabalho do Ticket "A" como Cancelado
    E a CLI mostra a Retro em investigação
    Quando o Retrospector registra 5 Candidatos do repositório
    Então o GitHub tem 3 issues do Candidato de Retro
    E a CLI mostra a Retro concluída com 3 Candidatos publicados e 2 não publicados por teto
    Quando o desenvolvedor marca o Ticket "B" como pronto para agente
    E a CLI mostra um Trabalho em execução para o Ticket "B"
    Quando o desenvolvedor tira a label do Ticket "B"
    Então a CLI mostra o Trabalho do Ticket "B" como Cancelado
    Quando o operador pede a Retro do repositório
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra as sobras da Retro anterior
    Então a CLI mostra a Retro concluída com 2 Candidatos publicados
    E o GitHub tem 5 issues do Candidato de Retro
    Quando o operador cancela os Pedidos de Triagem das issues

  Cenário: O Candidato do repositório vira Card no Jira com o componente da rota e o ciclo chega ao Work
    Dado a Retro está ligada
    E um repositório cuja Ticket source é um projeto do Jira
    E um Trabalho difícil Entregue
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então o Jira tem o Card do Candidato de Retro com o tipo configurado, o componente da rota e as labels
    E a CLI mostra a Retro concluída com o Candidato e o link do Card
    Então a CLI mostra o Pedido de Triagem do Card do Candidato em investigação
    Quando o Triador registra um Parecer com o desfecho "pronto para agente"
    Então a CLI mostra um Trabalho em execução para o Card do Candidato

  Cenário: O Card recusado pelo Jira fica no Relatório da Retro com o código
    Dado a Retro está ligada
    E um repositório cuja Ticket source é um projeto do Jira
    E um Trabalho difícil Entregue
    E que o Jira recusa a criação do Card do Candidato com um campo obrigatório
    Então a CLI mostra a Retro em investigação
    Quando o Retrospector registra um Candidato
    Então a CLI mostra a Retro concluída com o Relatório da Retro
    E o Relatório da Retro traz o Candidato não publicado com o código "JIRA_REQUEST_REJECTED"
    E o Jira não tem o Card do Candidato de Retro
