# language: pt
Funcionalidade: Perda do Sandbox e sessão substituta
  Se o Sandbox morre no meio do trabalho, a fábrica registra a Perda e continua o Trabalho numa
  sessão substituta, gastando uma Recuperação. Se o Builder é interrompido com o Sandbox ainda vivo e
  trabalho ainda não confirmado no repositório, a própria fábrica o preserva num checkpoint e a
  Recuperação parte dele. Se o operador reinicia a fábrica, o Trabalho continua sem gastar Recuperação.

  Cenário: O Sandbox morre com o Builder trabalhando e uma sessão substituta continua o Trabalho
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder começa o comando "mvn deploy"
    E o Sandbox do Builder morre
    Então a CLI mostra a perda do Sandbox do Trabalho
    Quando o Builder retoma numa sessão substituta, que sabe que "mvn deploy" ficou incerto, e entrega uma proposta
    Então a CLI mostra uma recuperação gasta
    Quando os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O Builder é interrompido com o Sandbox vivo e trabalho não confirmado no repositório, e a Recuperação parte do checkpoint da fábrica
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder é interrompido com trabalho não confirmado no repositório e o Sandbox continua vivo
    Então a CLI mostra o trabalho preservado por um checkpoint da fábrica, sem perda do Sandbox
    Quando o Builder retoma a partir do checkpoint, que a fábrica avisa ser automático e possivelmente incompleto, e entrega uma proposta
    Então a CLI mostra uma recuperação gasta
    Quando os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a fábrica tira o PR de rascunho
    E a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: O operador reinicia a fábrica com o Builder trabalhando e o Trabalho continua sem gastar recuperação
    Dado um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    Então a CLI mostra um Trabalho em execução para o Ticket
    Quando o operador reinicia a fábrica
    E o Builder retoma o Trabalho e entrega uma proposta
    Então a CLI mostra o Trabalho sem recuperação gasta
    Quando os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: Um Ticket com uma especificação longa num comentário passa pela perda do Sandbox e o Builder o lê inteiro nas duas sessões
    Dado um Ticket no GitHub com uma especificação longa num comentário do desenvolvedor
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder lê a especificação longa inteira do Ticket
    E o Builder começa o comando "mvn deploy"
    E o Sandbox do Builder morre
    Então a CLI mostra a perda do Sandbox do Trabalho
    Quando o Builder retoma numa sessão substituta, que sabe que "mvn deploy" ficou incerto, e lê a especificação longa inteira do Ticket
    E o Builder entrega uma proposta
    Então a CLI mostra uma recuperação gasta
    Quando os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: No Daytona, que não tem marcador de perda, o Sandbox do Builder morre e uma sessão substituta continua o Trabalho a partir da branch
    Dado uma instalação com os Sandboxes no Daytona
    E um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder começa o comando "mvn deploy"
    E o Sandbox do Builder morre
    Então a CLI mostra a perda do Sandbox do Trabalho, sem marcador de perda
    Quando o Builder retoma numa sessão substituta, que sabe que "mvn deploy" ficou incerto, e entrega uma proposta
    Então a CLI mostra uma recuperação gasta
    Quando os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana

  Cenário: No Lizard, que não tem marcador de perda, o Sandbox do Builder morre e uma sessão substituta continua o Trabalho a partir da branch
    Dado uma instalação com os Sandboxes no Lizard
    E um Ticket no GitHub
    Quando o desenvolvedor marca o Ticket como pronto para agente
    E o Builder começa o comando "mvn deploy"
    E o Sandbox do Builder morre
    Então a CLI mostra a perda do Sandbox do Trabalho, sem marcador de perda
    Quando o Builder retoma numa sessão substituta, que sabe que "mvn deploy" ficou incerto, e entrega uma proposta
    Então a CLI mostra uma recuperação gasta
    Quando os Revisores não apontam achados
    E o Builder publica a proposta num PR rascunho
    Então a CLI mostra o Trabalho como Pronto para revisão humana
