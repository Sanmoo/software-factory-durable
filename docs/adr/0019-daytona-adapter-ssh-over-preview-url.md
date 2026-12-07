# 0019. O adapter `daytona`: canal SSH pela preview URL, boots descartáveis, sem loss marker

Status: aceita (spec #598, 2026-12-07). Emenda a [ADR 0006](0006-e2e-tests-local-with-third-party-doubles.md) e a [ADR 0017](0017-gondolin-removed-lambda-only-adapter.md), que deixava `lambda` como único adapter de Sandbox até o Daytona.

**Contexto.** Até aqui o `lambda` era o único Sandbox adapter: a capacidade da Installation era a de uma conta AWS, e um Operador sem conta AWS preparada não tinha onde rodar Trabalhos. O roadmap nomeia o Daytona como o próximo adapter. O SDK do Daytona oferece um caminho pronto para rodar comandos num Sandbox (a execução de comandos e os uploads do toolbox, como root), e é o caminho que o pi-sandboxed usa. Esse caminho não serve às ferramentas da Factory: os programas delas precisam de stdin, que a execução de comandos do SDK não tem; os uploads do toolbox se corrompem em concorrência; e tudo passaria em claro pelo Daytona, com a API key da organização inteira no caminho de cada chamada.

**Decisão.**

- `daytona` é um segundo tipo de adapter, uma entrada de `sandboxes` com o seu `concurrency`, sob as mesmas regras de seleção e de Migração da [ADR 0011](0011-installation-combines-sandbox-adapters.md). O perfil é estrito: a API key fica num arquivo sob `credentials/` (`apiKeyFile`), e nenhum campo a aceita. Só amd64, na região que o catálogo de CPU do Daytona dá. Os padrões de boot são os mesmos do `lambda`.
- As ferramentas rodam pelo mesmo canal do `lambda`: o OpenSSH do host com `websocat` como ProxyCommand, aqui para a preview URL do Sandbox na porta da ponte do `factory-agent`, autenticado por um token de preview curto e restrito àquela porta, renovado quando recusado. Mesma convenção (`ssh-channel`), mesmos usuários `builder` e `reviewer`, valores de ambiente pelo stdin, fim de chamada por grupo de processos e os mesmos desfechos de queda de canal. O SDK serve só ao ciclo de vida (imagens, Sandboxes, preview link) e à verificação do Contrato de ambiente, que não precisa de stdin.
- No Sandbox, o `factory-agent boot` é o entrypoint da imagem e faz o mesmo boot do hook `run` do Lambda, a partir de um payload sem segredo dado na criação. Nenhum segredo vai na criação do Sandbox.
- Cada boot é um Sandbox novo, não persistente, apagado quando o boot acaba, com um limite de tempo total um pouco acima de `maxBootSeconds` que o apaga e o timeout de ociosidade desligado. Nenhum disco é guardado entre boots: a próxima Execution parte da branch do Trabalho, como numa Migração.
- O Daytona não tem loss marker: não há hook de término, e um delete não avisa o guest. As paradas planejadas continuam cobertas pelo preservation gate e pelo Checkpoint; uma morte inesperada é uma Perda.
- O SDK (`@daytona/sdk`, versão exata) é importado sob demanda só pela implementação Daytona, atrás da porta `DaytonaService`, o único seam novo, na fronteira com o terceiro.
- Nos testes, a conta Daytona é um dublê de terceiro, como a conta AWS: o fake de `test/sandbox/daytona-service-fake.ts` modela uma organização (imagens, Sandboxes com estados e labels, busca eventualmente consistente, preview links), não chamadas roteirizadas.

**Razão.**

- O Daytona nunca vê credenciais nem o conteúdo dos comandos em claro: o canal é cifrado de ponta a ponta entre o host e o guest.
- A API key, que vale para a organização inteira, fica fora do caminho quente das ferramentas e nunca entra num Sandbox: o código que o Builder roda não cria, lê nem apaga os recursos do Operador.
- Com SSH, a queda da conexão e o fim do processo são observáveis, e o stdin existe.
- A superfície específica do provider encolhe para ciclo de vida mais entrada de rede; o resto (canal, ferramentas, usuários, desfechos) é o do `lambda`, já testado.
- Divergência do pi-sandboxed: ele executa comandos pelo SDK como root. A Factory precisa de usuários distintos para o Builder e os Revisores, de stdin e de não expor credenciais ao provider, e paga por isso uma ponte no guest.

**Alternativas descartadas.**

- Execução de comandos e uploads pelo SDK: sem stdin, uploads corrompidos em concorrência, tudo como root e em claro no provider, e a API key no caminho de cada chamada.
- Sandboxes persistentes entre boots: reaproveitariam um disco possivelmente desatualizado, e um Sandbox parado continuaria custando.

**Evolução possível.** Boots sem teto, com o limite de tempo do Sandbox renovado por heartbeat em vez de fixo na criação. Trariam de volta ao Control a capacidade de um boot sem fim marcado, que a ADR 0017 tirou; ficam para quando um Trabalho longo pagar caro a troca planejada.

**Riscos residuais.**

- Sem loss marker, uma morte inesperada no Daytona pode perder mais que no `lambda`: o que não foi publicado nem coberto por um Checkpoint se perde com o Sandbox.
- O fake da conta Daytona não comprova a fronteira: o canal, o boot, a busca e o limite de tempo reais são provados só pelo aceite real no Daytona.
- A rede de saída é a da organização: um tier sem saída aberta faz builds e Trabalhos falharem por rede, e o `validate` não testa a saída.
