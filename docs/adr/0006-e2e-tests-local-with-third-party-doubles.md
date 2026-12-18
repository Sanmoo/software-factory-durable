# 0006. Os testes E2E são locais: composição de produção em processo, com dublês só nos sistemas de terceiros

Status: aceita (2026-12-02, grilling de #43). Emendada em 2026-12-03 (grilling de #237): o CI do repositório age no "Quando", e "o desenvolvedor" substitui "uma pessoa no GitHub ou no Jira". Emendada em 2026-12-03 (feature "Feedback humano no PR"): "uma pessoa de fora do repositório" age no "Quando", e o vocabulário do GitHub ganha review, mudanças pedidas, conflito e base. Emendada em 2026-12-03 (grilling de #243): a infraestrutura do Sandbox age no "Quando" como evento, e o operador age também na máquina. Emendada em 2026-12-03 (feature "Triagem"): o Ambiente de Investigação entra na lista de dublês, mesmo sendo um mecanismo do Host e não um sistema de terceiros. Emendada pela [ADR 0017](0017-gondolin-removed-lambda-only-adapter.md) (#549, 2026-12-06): o adapter Gondolin saiu, e a consequência que o cita não vale mais. Emendada pela [ADR 0019](0019-daytona-adapter-ssh-over-preview-url.md) (spec #598, 2026-12-07): a conta Daytona entra na lista de dublês de terceiros. Emendada em 2026-12-18 (spec #1100): os testes de integração que não provam o processo `gh` passam a usar a porta em processo do mundo do GitHub, e o risco residual dessa fronteira nomeia os testes que continuam a prová-la.

**Contexto.** O quality gate E2E tests estava bloqueado. O plano de adoção o definia como cenários que dirigem a CLI `factory` da release construída, e para isso esperava assets de guest bootáveis, sessões reais de modelo e autorização por execução. Uma rodada assim é paga, não determinística e rara: não serve de especificação que o mantenedor lê e que roda a cada mudança. Os testes compostos que já existiam também eram caros demais para esse papel, e uma medição de 2026-12-02 mostrou por quê: cerca de dois terços do tempo de uma jornada eram processos do dublê do GitHub (156 a 218 processos `gh` por jornada), não trabalho da fábrica.

**Decisão.**

- Os cenários E2E são especificações executáveis em Gherkin português (`# language: pt`), rodadas pelo `@cucumber/cucumber` com versão fixada. O `.feature` é o artefato que o mantenedor revisa, e ele aprova o texto antes de existirem step definitions.
- Os cenários de comportamento rodam em processo, sobre a composição de produção com o adapter `lambda` (ou com `lambda` e `daytona` combinados, nos cenários sobre a combinação de adapters), e o operador age pela CLI real sobre o socket do controlador. São dublês só os sistemas de terceiros: a conta AWS, a conta Daytona, o guest, o GitHub, o Jira, os agentes (retornos fixos das LLMs) e o relógio. A exceção é o Ambiente de Investigação, um mecanismo do Host: nos cenários ele é o de processo dos testes de fluxo de Control, porque o agente que ele inicia é o Triador narrado; o real fica com os seus próprios testes.
- `createGitHubAccess` ganha uma porta opcional que responde à chamada do `gh` dentro do processo, como o Jira já tem com `send`. A produção não a usa.
- Só a feature de instalação e diagnóstico roda sobre a release construída, com uma construção por rodada.
- Um cenário narra na ordem em que as coisas acontecem. Agem no "Quando" o desenvolvedor (no GitHub ou no Jira), o operador (na CLI, no Painel ou na máquina: "o operador reinicia a fábrica"), uma pessoa de fora do repositório (quem a fábrica não reconhece como desenvolvedor), o tempo, os agentes, o CI do repositório e a infraestrutura do Sandbox; os passos dos dois últimos são eventos ("o check "build" começa a rodar", "o check "build" falha", "o Sandbox do Builder morre"). A fábrica aparece só no "Então", pelo que esses atores veem: saída da CLI, Painel, PR, comentários e labels.
- Toda chamada de agente é narrada. Se a fábrica chama um agente e o cenário não diz o que ele responde, o cenário falha; um passo de agente falha se a fábrica não chamou aquele agente ali.
- Os cenários usam só termos do [GLOSSARY.md](../../GLOSSARY.md), na forma em português, mais o vocabulário do GitHub que não tem verbete (PR, rascunho, check, merge, branch, label, comentário, review, mudanças pedidas, conflito, base).
- Os cenários em processo rodam na validação por mudança que toque `src/`, as features ou os steps. Os de release seguem a cadência da `release-family`.
- VM, modelo e GitHub reais ficam fora do quality gate. Continuam como provas autorizadas por execução, pelos [guardrails de ensaios](../agents/experiment-proofs.md).

**Razão.** O que se quer do E2E aqui é o comportamento da fábrica legível para uma pessoa e verificado a cada mudança, e isso pede cenários baratos: a meta é 1 s por cenário, fora o setup único da suíte, informada pelo executor e sem reprovar por tempo. Três alternativas foram descartadas:

- Dirigir a release como processo, com `gh`, `aws`, `ssh` e `websocat` falsos no PATH. Não exige costura em `src/`, mas pede uma segunda família de dublês fora do processo e espera em relógio real: minutos por cenário.
- Interceptar `child_process` no processo de teste, em vez da porta em `createGitHubAccess`. Não muda `src/`, mas é frágil e esconde a fronteira.
- Dar aos agentes que o cenário não narra um comportamento padrão. Encurta o texto, mas o cenário passa a omitir parte da história e deixa passar a fábrica chamando um agente que não devia.

**Riscos residuais.**

- Dublê não comprova fronteira substituída: E2E verde não diz que a fábrica funciona com VM, modelo, AWS, GitHub ou Jira reais.
- A fronteira do processo `gh` (argumentos, entrada, saída e código de saída) é provada só pelos testes de integração em que a fábrica inicia um executável `gh`: `github-delivery.test.ts` e `github-access.test.ts`, com os seus próprios executáveis, o caso do limite de saída do `gh` em `github-publication.test.ts` e os que iniciam a fábrica como processo.
- O adapter Gondolin não é exercitado pelos cenários; fica com os testes de integração e com as provas reais.
- Um defeito de empacotamento que só aparece no caminho de entrega da release não é visto por este quality gate (#247).
- "Os cenários, juntos, alcançam todos os contextos" é declarado na adoção, não verificado por ferramenta.
