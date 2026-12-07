# language: pt
@release
Funcionalidade: Instalação e diagnóstico
  O operador instala a Factory a partir de uma release e usa `factory doctor`
  para saber o que impede a instalação de rodar.

  Contexto:
    Dado uma release da Factory sem assets de guest, extraída numa raiz de instalação nova

  Cenário: O setup prepara a instalação sem mexer no host
    Quando o operador roda `factory setup`
    Então a instalação tem os diretórios privados da Factory
    E nenhuma definição de serviço é criada no host

  Cenário: Com o adapter de Sandbox `lambda`, o doctor não exige assets de guest
    Dado uma instalação configurada com o adapter de Sandbox `lambda`
    Quando o operador roda `factory doctor`
    Então o doctor não exige assets de guest

  Cenário: Com o adapter de Sandbox `gondolin`, o doctor recusa a configuração
    Dado uma instalação configurada com o adapter de Sandbox `gondolin`
    Quando o operador roda `factory doctor`
    Então o doctor recusa o adapter de Sandbox da configuração

  Cenário: Com o adapter de Sandbox `daytona` sem o arquivo da API key, o doctor diz onde gravá-la
    Dado uma instalação configurada com o adapter de Sandbox `daytona`, sem o arquivo da API key
    Quando o operador roda `factory doctor`
    Então o doctor bloqueia o adapter `daytona` pela falta do arquivo da API key, com o próximo passo

  Cenário: Com os adapters de Sandbox `lambda` e `daytona`, o doctor aceita a configuração e mostra os Slots de cada um
    Dado uma instalação configurada com 1 Slot no adapter de Sandbox `lambda` e 2 Slots no `daytona`
    Quando o operador roda `factory doctor`
    Então o doctor aceita a configuração com 1 Slot no `lambda` e 2 Slots no `daytona`

  Cenário: O doctor dá o Builder no Harness Claude Code como provado
    Dado uma instalação configurada com o Builder no Harness Claude Code
    Quando o operador roda `factory doctor`
    Então o doctor dá o Builder no Harness Claude Code como provado

  Cenário: O doctor avisa que os Revisores no Claude Code ainda não foram provados
    Dado uma instalação configurada com os Revisores no Harness Claude Code
    Quando o operador roda `factory doctor`
    Então o doctor avisa que o Harness Claude Code é aceito e ainda não foi provado
