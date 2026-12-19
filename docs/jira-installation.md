# Jira Cloud como origem de Tickets

Uma instalação pode receber Tickets de um projeto Jira Cloud ao
lado do GitHub. O Card marcado vira um Trabalho num repositório GitHub já autorizado como destino; a
conversa (perguntas, respostas, cancelamento) acontece no Card; o PR continua no GitHub e o Card recebe
um _remote link_ para ele e um aviso quando o merge é confirmado. A Factory **nunca** escreve status,
responsável ou resolução no Jira.

Sem fonte Jira em `ticketSources` nada disso existe: nenhum cliente Jira é criado e nenhum arquivo de
credencial Jira é aberto.

## 1. Preparar a conta e o token (no host)

- Use uma conta Atlassian que consiga, **no projeto configurado**: _Browse projects_ (ler projeto,
  Tickets, vínculos, categoria de status e comentários), _Add comments_ (comentários comuns, sem
  restrição de visibilidade), _Link issues_ (manter os _remote links_ da Factory) e, só na fonte
  Jira que a Retro pode usar como saída de repositório (`retro.repository` ligado, Triagem ligada na
  fonte e a fonte escolhida para algum repositório que ela atende), _Create issues_ (criar o Card de
  cada Candidato da Retro no projeto; o `doctor --authenticated` cobra essa permissão dessa fonte e
  nomeia _"Create issues"_ no próximo passo quando falta). Fonte sem Triagem, ou com
  `retro.repository: false`, não precisa dela. A Factory nunca preenche campo customizado: um
  campo obrigatório que ela não conhece é uma recusa do Jira, não um convite para ampliar a conta. Nada
  além disso.
- **Não** é preciso uma conta exclusiva nem informar `accountId`: a Factory reconhece os próprios
  comentários pelo cabeçalho reservado `[Software Factory · …]` e descobre a conta pela própria leitura.
  Comentários seus, feitos pela mesma conta, continuam valendo como conversa ou comando.
- Crie um token de API dessa conta e grave-o **somente** num arquivo sob `credentials/` da raiz,
  arquivo regular seu, com uma única ligação, modo `0600`, dentro de diretórios `0700`:

```sh
umask 077
printf '%s\n' "$TOKEN_COLADO_NO_TERMINAL" > /caminho/privado/factory/credentials/jira-token
chmod 600 /caminho/privado/factory/credentials/jira-token
```

O token é lido pelo controlador a cada requisição Jira (trocar o conteúdo do arquivo troca o token, sem
reinício). Ele vai apenas no cabeçalho de autenticação para a origem configurada: não entra em
prompts, no agente, em observações, Records, comentários, logs, `status` ou `doctor`. Valores com
formato de token (`ATATT…`) dentro do `config.yaml` ou do `factory.yaml` fazem a configuração inteira ser recusada.

## 2. Configurar a fonte (`factory.yaml`)

A fonte fica na Factory definition, o `factory.yaml` da [instalação local](local-installation.md#configyaml). O
`tokenFile` precisa existir na instalação: sem ele, a definição é recusada com `CREDENTIAL_FILE_MISSING`.

```yaml
schemaVersion: 2
# ... modelProfiles e models como na instalação local ...
repositories:
  - { repository: equipe/payments-api, base: main, installationId: 456, workflows: false }
  - { repository: equipe/checkout-web, base: main, installationId: 456, workflows: false }
  - { repository: equipe/ops-tools, base: main, installationId: 456, workflows: false }
ticketSources:
  - { tracker: github, repository: equipe/ops-tools, discover: true }
  - tracker: jira
    discover: true
    siteId: site-A # nome estável escolhido por você para este site
    url: https://equipe.atlassian.net # só a origem https, sem caminho
    email: fabrica@example.org # e-mail da conta do token
    tokenFile: credentials/jira-token
    projectId: '10010' # ID numérico do projeto (não a chave PAG)
    label: factory-ready # etiqueta que marca o Card (sem espaços)
    routes: # componente (por ID) -> repositório de destino
      - { componentId: '10021', repository: equipe/checkout-web }
      - { componentId: '10022', repository: equipe/payments-api }
    linkTypes: # opcional: sentido de tipos de vínculo customizados (por ID)
      - { id: '10500', blocks: inward } # o vizinho em inwardIssue bloqueia o Card
      - { id: '10501', blocks: none } # nunca bloqueia
    retro: # opcional: o Card que a Retro cria para um Candidato do repositório
      label: factory:retro # a label de retro do Card (padrão factory:retro)
      issueTypeId: '10101' # o tipo do Card; sem padrão no Jira, quem cria nomeia
```

- Um repositório só é origem GitHub se aparecer em `ticketSources` com `tracker: github`.
  Rotas só podem apontar para repositórios de `repositories` (nunca para `dependencyRepositories`).
- Um repositório recebe Tickets de um único tracker: um repositório que é fonte GitHub e
  também destino de rota Jira faz a configuração ser recusada, com o caminho das duas fontes, mesmo
  quando uma delas tem `discover: false`. GitHub e Jira convivem na mesma instalação em repositórios
  diferentes; vários projetos Jira podem rotear para o mesmo repositório, e um projeto para vários.
- Um Card é admitido quando tem a etiqueta, está no projeto e os componentes levam a **um único**
  destino. Rota ausente ou destinos divergentes viram um aviso no Card; leitura incompleta fica só no
  diagnóstico local. As Dependências (bloqueadores visíveis, `is blocked by`) não impedem a admissão:
  o Trabalho fica pendente até cada uma estar na categoria _Done_ e começa sozinho depois. O Card não
  recebe aviso por Dependência; o Painel e a CLI mostram o impedimento e o dono dele. A Factory só
  enxerga o que a conta enxerga: ausência visível não prova ausência global.
- O tipo `Blocks` padrão do site (nome e rótulos originais, único) é interpretado sozinho. Um tipo de
  vínculo customizado (`JIRA_LINK_TYPE_CUSTOM`) ou um `Blocks` editado/duplicado
  (`JIRA_LINK_DIRECTION_AMBIGUOUS`) deixa a avaliação de Dependências do Trabalho **inconclusiva** (ele
  não começa) até você indicar o sentido em `linkTypes`, pelo
  ID do tipo (`GET /rest/api/3/issueLinkType`; o diagnóstico mostra o ID): `inward` = o vizinho que vem
  como `inwardIssue` bloqueia o Card, `outward` = o que vem como `outwardIssue` bloqueia, `none` = o tipo
  nunca bloqueia. A indicação nunca substitui o `Blocks` padrão nem os tipos padrão que não bloqueiam.
  Como o catálogo é do site, todas as fontes de um mesmo `siteId` precisam da mesma lista.
- O bloco `retro:` da fonte tem `label` (padrão `factory:retro`) e `issueTypeId`, sem padrão. A saída de
  repositório da Retro fica disponível quando a fonte tem Triagem ligada, `retro.issueTypeId` e uma rota
  que contém o repositório; com mais de uma fonte disponível para o mesmo repositório, vale a primeira na
  ordem de `ticketSources`. Sem `issueTypeId` ou sem Triagem, a saída de repositório fica indisponível e
  nenhum Card é criado; o `doctor` diz, por repositório, se a saída está disponível e, quando não está,
  qual desses motivos a deixou indisponível (e, com as duas saídas desligadas ou indisponíveis, que o
  repositório não tem Retro). Ligada, cada Candidato de destino `repository` vira um Card no projeto da fonte
  com: o tipo de `issueTypeId`; o componente da rota do repositório, para a Triagem roteá-lo sem ajuste à
  mão; o resumo igual ao título do Candidato; a descrição com o cabeçalho fixo da fábrica, o texto do
  Candidato e a evidência como links para os Cards e os PRs dos Works, sem caminho do host; e as labels
  `retro.label` e `triage.needsTriage`. Antes de criar, a fábrica procura o marcador do Candidato na
  descrição, então um reinício ou uma resposta perdida não cria o mesmo Card duas vezes. Uma recusa
  definitiva do Jira (um campo obrigatório do projeto, por exemplo) deixa o Candidato no relatório como
  não publicado, com o código, sem nova tentativa na mesma Retro, e ele volta como sobra na Retro
  seguinte; uma falha passageira é tentada de novo. Depois de criado, o Card não tem tratamento especial:
  gera um Pedido de Triagem como o de um desenvolvedor, e um Parecer "pronto para agente" leva a um Work
  no repositório da rota.
- Os Cards com a label de retro da fonte, abertos e fechados, entram na memória do Retrospector do
  repositório, com o título, o estado e o motivo do encerramento (a resolução do Jira), até os 50 mais
  recentes, como as issues de retro do GitHub.
- A configuração é lida no início do controlador: depois de editar, reinicie o serviço.

## 3. Conferir o acesso

Com o controlador no ar:

```sh
./factory doctor --authenticated --root /caminho/privado/factory --json
```

`jiraResults` traz uma linha por fonte Jira, de **uma** leitura das permissões da conta no projeto
(`/rest/api/3/mypermissions`): `facts.projectRead`, `facts.commentCreate` e `facts.remoteLinks` são
`granted`, `missing` ou `unverified`; `commentAudience` e `blockerVisibility` são sempre `unverified`
(nenhuma conta prova quem vê os comentários nem bloqueadores em projetos que ela não lê). Permissão
faltando dá `JIRA_PERMISSION_MISSING` com a permissão a pedir ao administrador do Jira; token ilegível
dá `JIRA_CREDENTIAL_UNAVAILABLE`. Qualquer resultado diferente de `ok` sai com exit 3. A Factory nunca
pede nem amplia acesso por conta própria.

Com o bloco `retro:` na Definição da fábrica, a fonte Jira que a Retro pode usar como saída de repositório
(`retro.repository` ligado, Triagem ligada na fonte e a fonte escolhida para algum repositório que ela atende;
as outras não são cobradas) é diagnosticada também para a Retro:
`facts.issueCreate` traz a permissão _Create issues_ (`CREATE_ISSUES`), exigida para o Card de cada
Candidato; faltando, o resultado sai bloqueado com `JIRA_PERMISSION_MISSING` e o próximo passo nomeia
_"Create issues"_ para pedir ao administrador do Jira, sem ler os tipos de Card. Com a permissão, o
`doctor` lista os tipos de Card que a conta pode criar no projeto
(`/rest/api/3/issue/createmeta/{projectId}/issuetypes`, todas as páginas) em `issueTypes`, cada um com
`id` e `name`, para o Operador preencher o `retro.issueTypeId`; `retro.issueTypeId` (o configurado na
fonte, `null` quando ela ainda não tem o bloco) e `retro.known` dizem se o tipo existe no projeto. Um
`issueTypeId` que não existe no projeto sai bloqueado com `JIRA_ISSUE_TYPE_UNKNOWN`, com os IDs
disponíveis no próximo passo; sem `issueTypeId` configurado, a lista sai com o próximo passo de
preencher o bloco. Uma listagem incompleta ou inválida conclui nada e bloqueia o diagnóstico. O valor do
token continua só no cabeçalho de autenticação: nada dele aparece no `doctor --authenticated --json`.

## 4. Usar pelo Card

- **Reivindicação**: ao admitir o Card num Trabalho, a Factory comenta `[Software Factory · Reivindicação R-n]`,
  dizendo que trabalha no Card enquanto ele tiver a label de admissão. Uma por Trabalho; tirar a label
  tira o Card da Factory. A Factory não lê esse comentário de volta, e ele não entra no texto do Card
  que o Builder recebe.
- **Pergunta**: a Factory comenta `[Software Factory · Pergunta Q-n]`. Responda num comentário **novo**
  que comece por `/factory <resposta>` (se for a única pergunta aberta do Card), `/factory qN: <resposta>`
  ou `/factory answer Q-N <resposta>`. Comentário editado, restrito ou sem o prefixo não é instrução.
  Comentário sem autor observado pela API, ou cujo corpo não é um documento ADF válido, também não:
  fica registrado localmente como entrada ignorada (`JIRA_COMMENT_AUTHOR_UNOBSERVED`,
  `JIRA_COMMENT_ADF_INVALID`), sem resposta no Card; para valer, publique um comentário novo.
- **Cancelar**: exatamente `/factory cancel` (a palavra `cancel` em minúsculas, sozinha) cancela o
  Trabalho daquele Card (resposta no próprio Card). `cancel` seguido de qualquer coisa
  (`/factory cancel PAG-43`) recebe orientação e não cancela nada. Outra palavra, mesmo parecida
  (`/factory cancelado não, siga`, `/factory CANCEL`), é texto livre: vale como resposta à pergunta
  aberta, nunca como cancelamento.
  Comandos globais (`pause`, `resume`, `forget`, `cleanup`, `new`…) continuam só na CLI local.
- **Nota do Builder**: quando a Execution de um Trabalho termina, a Factory comenta `[Software Factory · Nota do Builder N-n]`,
  em texto puro, com a nota que o Builder registrou durante a Execution. Um comentário por nota, e um Reparo publica a
  sua como comentário novo, sem editar as anteriores; um Trabalho cancelado não publica a nota.
- **PR**: a descrição do PR leva `Jira Card <CHAVE>: <url>` e nenhuma palavra de fechamento do GitHub.
  O Card recebe o _remote link_ `Trabalho T-n · …` (atualizado na entrega ou no fechamento sem merge) e,
  após o merge confirmado no GitHub, o aviso `[Software Factory · Entrega T-n]`.

## 5. Suspender novas entradas

Para parar de admitir Cards, troque `discover: true` por `discover: false` na fonte Jira e reinicie.
Isso desliga **só novas admissões** daquela fonte (o Jira não é nem listado). Trabalhos já admitidos
continuam ligados ao Card persistido: perguntas, respostas, `/factory cancel`, link e Relato de entrega
seguem no mesmo Card.

**Não remova a fonte** (nem o site) de `ticketSources` enquanto houver Trabalhos dela em andamento:
sem a fonte configurada a autorização do Trabalho deixa de ser confirmada (`JIRA_SOURCE_NOT_CONFIGURED`)
e os avisos pendentes deixam de ser enviados. Nada é redirecionado para o GitHub nem para outra fonte.

## 6. Recuperar acesso

Se o arquivo do token sumir, ficar ilegível ou com modo inseguro, nada é enviado e nada é perdido:

- `./factory status --json` conta os comentários pendentes por artefato e estado (`claims`, `notices`, `replies`,
  `reports`, `questions.publications`), os mesmos nomes do GitHub; `./factory list --json` mostra cada um no seu
  Trabalho (Aviso, resposta, Relato de incorporação, Relato de entrega `deliveryReport`), com o estado e o motivo
  (`publication.code = JIRA_CREDENTIAL_UNAVAILABLE`). O Aviso de um Card recusado aparece em
  `jiraNotices.impediments[].told`, e os _remote links_ em `jiraLinks.pending`, com a ação segura.
- O merge continua sendo registrado como **Entregue** a partir do GitHub, sem esperar o Jira.
- Restaure o arquivo (`0600`, mesmo caminho). Na leitura seguinte os efeitos são enviados uma vez, no
  mesmo Card, sem comando do operador. Enquanto o token falta, um efeito nunca é abandonado.
- Outras recusas do Jira (401, 403, 404, 429) também ficam visíveis em `status`. Nenhum comentário é
  abandonado: recusado ou com POST incerto, ele continua pendente com o motivo e é reenviado (sempre
  com a mesma referência) com espera crescente e limitada, de 1 a 15 minutos; um 429 respeita o
  `Retry-After`.
- Quando uma resposta do Jira se perde depois de um POST, a Factory relê os comentários antes de
  reenviar; duas cópias próprias ficam em `conflict` (`COMMENT_MULTIPLE_COPIES`) para você apagar a sobra.

## 7. Atualizar para esta release

A release com Jira usa o formato de armazenamento 3 ou posterior (a release com Triagem usa o 4, a com Slots por
Sandbox adapter, o 5, a que regrava as avaliações de Dependência no registro atual, o 6, a que grava a evidência de
acesso delas como texto neutro, o 7, a que retira as Perguntas de divergência, o 8, e a que publica a Reivindicação
e os comentários do GitHub e do Jira (a Pergunta, os Avisos, as respostas e os Relatos) pela máquina de estado única da conversa, o 9,
a que acrescenta os documentos da Retro, o 10). A atualização segue
`factory upgrade` com a migração explícita que `factory upgrade check` informa em `migration.required`: os passos do
formato atual até o da release, em ordem e separados por vírgula
(`--migrate factory-storage-3-to-4,factory-storage-4-to-5,factory-storage-5-to-6,factory-storage-6-to-7,factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10`
a partir do formato 3, `--migrate factory-storage-2-to-3,factory-storage-3-to-4,factory-storage-4-to-5,factory-storage-5-to-6,factory-storage-6-to-7,factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10`
a partir do 2).
A migração para o formato 5 é recusada (`upgrade:slots`) enquanto houver Slot ocupado. A migração para o formato 9 move cada
comentário do Jira para o seu artefato e é recusada (`upgrade:jira-comments`) enquanto um comentário de um artefato que já
não existe (um Trabalho esquecido, por exemplo) não estiver publicado nem retirado: deixe a release atual consultar o Jira até
resolvê-lo (`jiraNotices.unpublished` no `status` dela) e confira de novo. O rollback é pré-checado
contra dados **e** `config.yaml`: o `config.yaml` não volta para release que não declara o schema dele.

## Limites da evidência

Todo o fluxo foi validado offline, com sites Jira e GitHub simulados, IDs e token sintéticos
(`test/entrypoints/jira-coexistence-composed.test.ts` e os testes `test/control/jira-*`). Isso **não**
homologa permissões reais, audiência dos comentários, comportamento real do _remote link_ nem acesso ao
PR num tenant. Uma homologação exige ensaio separado e autorizado, conforme os
[guardrails de ensaios](agents/experiment-proofs.md).
