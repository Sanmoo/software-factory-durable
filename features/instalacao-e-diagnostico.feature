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

  Cenário: Com o adapter de Sandbox `gondolin`, o doctor reprova a falta dos assets de guest
    Dado uma instalação configurada com o adapter de Sandbox `gondolin`
    Quando o operador roda `factory doctor`
    Então o doctor reprova a instalação por falta dos assets de guest

  Cenário: O doctor avisa que o Harness Claude Code ainda não foi provado
    Dado uma instalação configurada com o Builder no Harness Claude Code
    Quando o operador roda `factory doctor`
    Então o doctor avisa que o Harness Claude Code é aceito e ainda não foi provado

  Cenário: O doctor avisa que os Revisores no Claude Code ainda não foram provados
    Dado uma instalação configurada com os Revisores no Harness Claude Code
    Quando o operador roda `factory doctor`
    Então o doctor avisa que o Harness Claude Code é aceito e ainda não foi provado
