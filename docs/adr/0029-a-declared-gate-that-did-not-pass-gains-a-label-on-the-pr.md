# 0029. Uma Validação que não passou ganha um rótulo no PR

Status: aceita (ticket #1083, 2026-12-17). Emenda a [0026](0026-the-factory-trusts-the-declared-gates.md).

## Contexto

A [0026](0026-the-factory-trusts-the-declared-gates.md) fez a fábrica confiar na declaração do Builder: uma Validação declarada `failed` ou
`not-run` não impede a publicação nem a prontidão, vai para a seção "Gates declarados" do corpo do PR com o motivo, e não há aviso no título
nem check novo. O lado de confiar na declaração continua correto, e não volta prova de execução.

O PR de um Work, porém, sai de rascunho e fica Pronto para revisão humana mesmo quando o próprio Builder declarou uma Validação que não
passou. Quem revisa precisa ler o corpo inteiro do PR para descobrir a falha, e na lista de PRs ele parece igual a um PR com tudo verde. Um
rascunho quer dizer que nenhuma pessoa precisa olhar o PR; um PR com uma Validação que não passou precisa de uma pessoa.

Esta ADR emenda a 0026 e registra por que agora existe um aviso.

## Decisão

Uma Validação declarada `failed` ou `not-run` continua sem impedir a publicação e a prontidão: a fábrica confia na declaração, e a decisão
de aceitar o desvio é de quem faz o merge, e o merge vale como aceite.

- **Um rótulo no PR.** Quando alguma Validação declarada do conteúdo verificado publicado tem resultado diferente de `passed` (`failed` ou
  `not-run`), o PR do Work recebe o rótulo `factory:gate-not-passed`. Quando todas as Validações declaradas são `passed` ou quando não há
  Validação declarada, o PR não tem o rótulo: uma Validação que o Builder não declara continua sem efeito. O rótulo aparece na lista de PRs
  e na lateral do PR, e dá para filtrar por ele. Se o rótulo não existir no repositório, a própria adição o cria.
- **O conteúdo verificado decide.** A fábrica põe ou tira o rótulo para que ele bata com a regra aplicada às Validações declaradas do
  conteúdo verificado publicado: um conteúdo novo com todas as Validações em `passed` tira o rótulo, e um conteúdo novo com uma Validação que
  não passou o põe de novo. O rótulo nunca mente sobre o conteúdo atual. Um Work empilhado reflete só as Validações do seu próprio conteúdo,
  não as da Base.
- **O rótulo antes da prontidão.** A fábrica não marca o PR como pronto enquanto o rótulo observado no PR não bater com o que a regra pede
  para o conteúdo verificado. Uma divergência depois de o PR estar pronto (alguém tira o rótulo, por exemplo) não devolve o PR para rascunho:
  a fábrica só corrige o rótulo.
- **A seção "Gates declarados" continua.** O corpo do PR continua listando cada Validação que não passou e o motivo do Builder, para quem
  revisa decidir se aceita o desvio.
- **A observação vem da leitura que a prontidão já faz.** O estado do rótulo vem do campo de labels do PR que a prontidão já lê; nenhuma
  leitura nova do GitHub é necessária.
- **A escrita segue o padrão da conversão de rascunho.** Pôr ou tirar o rótulo é um efeito do controlador com grant de uso único por escrita,
  de propósito próprio (`readiness-label`), só com `metadata: read` e `pull_requests: write`, revogada logo depois, e a origem de consumo do
  GitHub é `readiness`, a mesma da prontidão. Pôr e tirar um rótulo são operações idempotentes: um resultado desconhecido é tentado de novo na
  avaliação seguinte, ao contrário da conversão de rascunho, que nunca se repete sem autorização.
- **Nada mais muda.** Os motivos de prontidão por checks (só checks obrigatórios), a seção "Gates declarados", o Description gate, a recusa
  `UNSAFE_APP_PERMISSIONS`, as permissões do App e o `factory authorize-readiness` continuam como estão.

## Alternativas recusadas

- **Um commit status ou check run da fábrica.** A fábrica recusa um App com escrita em checks ou statuses (`UNSAFE_APP_PERMISSIONS`, spec §8),
  para nenhuma credencial dela poder satisfazer um check obrigatório que aceita "any source". Um check obrigatório satisfeito pela própria
  fábrica não seria uma prova independente, e a declaração continua sendo só declaração.
- **Um aviso no título do PR.** A fábrica disputaria o título com o Builder e com a pessoa, e num squash merge o aviso iria para o tronco
  junto com a mensagem do commit.
- **Uma Pergunta da fábrica ou um comando de aceite.** O rascunho quer dizer que nenhuma pessoa precisa olhar o PR, e a decisão de aceitar o
  desvio é de quem faz o merge: o merge é o aceite, numa revisão de um passo só, sem responder Pergunta nem pedir comando ao Operador.
- **Manter o PR em rascunho por causa de uma Validação que não passou.** Era a proposta do Triager, recusada porque o rascunho quer dizer que
  nenhuma pessoa precisa olhar o PR: se uma precisa, o PR sai do rascunho como hoje.
- **Uma lista de Validações obrigatórias por repositório.** Configurar quais Validações avisam é um passo a mais sem ganho: toda Validação
  declarada que não passou é um desvio que quem revisa precisa ver.

## Consequências

- **O PR avisa sem bloquear.** O rótulo `factory:gate-not-passed` torna o desvio visível na lista de PRs e na lateral do PR; quem faz o merge
  o aceita ao fazer o merge, e o PR mergeado leva o rótulo como registro de que o merge aceitou uma Validação que não passou.
- **A confiança na declaração continua.** Não volta prova de execução (a 0026 continua valendo para isso) e nada novo impede a publicação ou
  a prontidão.
- **Nenhuma instalação precisa mudar.** O propósito novo usa permissões que o App já tem (`metadata: read` e `pull_requests: write`), e a
  recusa de escrita em checks ou statuses continua.
- **O custo aparece no Painel.** As requisições do rótulo contam na origem `readiness` do consumo do GitHub do Painel.
- **O Builder sabe o que declarar.** O prompt da Release e a skill `pr` dizem que uma Validação declarada `failed` ou `not-run` põe o
  rótulo no PR e não impede nada.
