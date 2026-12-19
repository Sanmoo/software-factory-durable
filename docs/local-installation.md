# Preparação e diagnóstico offline

Construir com a [baseline de desenvolvimento](development.md). Usar raiz explícita
(ou o diretório atual, se `--root` for omitido); não há busca de instalação no home.

```sh
./factory setup --root /caminho/privado/factory --json
# Editar somente a configuração da instalação, sem colocar valores secretos nela.
./factory doctor --root /caminho/privado/factory
./factory doctor --root /caminho/privado/factory --json
./factory --help
```

Use uma raiz curta e privada, preferencialmente conta dedicada. Setup cria somente
`releases/`, `credentials/`, `data/`, `environments/`, `run/` (0700),
`config.yaml` e `factory.yaml` (0600). Não cria banco operacional, lock/socket ou ambiente. Recursos
preexistentes nunca são sobrescritos nem recebem chmod recursivo; symlinks/tipos
incompatíveis nos paths conhecidos são recusados antes de criar filhos. A raiz é
canonicalizada. Repetição não autoriza nenhum repo nem altera configuração,
dados, credenciais ou filhos desconhecidos. Setup não instala pacotes, usa sudo,
registra serviços ou repara host. Corridas host adversariais não fazem parte do
perfil confiável aprovado; não prometemos instalador resistente a atacantes locais.

Setup retorna `SETUP_PREPARED` quando preparou/preservou recursos próprios e inclui
`diagnostics`. O exemplo inicial é **deliberadamente incompleto** (App ID no `config.yaml` e models no
`factory.yaml` nulos), com `repositories: []` e `ticketSources: []`; seu diagnóstico não é verde.
É preciso completar a configuração, não assumir que preparação é início operacional.

## `config.yaml`

A configuração fica em dois arquivos na raiz da instalação, lidos na partida:

- `config.yaml`, a **Installation configuration** (`schemaVersion: 5`): o que depende do host, das contas e do custo:
  `githubApp`, `sandboxes`, `dashboard`, `alerts`, `pollingSeconds`, `retentionDays` e, opcional, `definition`
  (ver [Factory definition num repositório](#factory-definition-num-repositório)).
- `factory.yaml`, a **Factory definition** (`schemaVersion: 2`): o comportamento da fábrica: `modelProfiles`, `models`,
  `repositories`, `dependencyRepositories`, `ticketSources`, `mcpServers`, `mcpProfiles` e `triager`.

Para aplicar uma mudança em qualquer dos dois, o Operator reinicia a fábrica. A configuração efetiva, em
`doctor --json` (`configuration.effective`), junta os dois arquivos. Os dois recusam valores com cara de segredo.

- Um bloco no arquivo errado é recusado na chave dele com `CONFIGURATION_BLOCK_MISPLACED`, e a mensagem nomeia o arquivo certo.
- Os erros do `factory.yaml` trazem `file: factory.yaml`, além do código e do caminho; nenhum erro ecoa o valor.
- Um `factory.yaml` ausente, que não é arquivo regular (um symlink, por exemplo) ou que não é YAML válido é recusado com
  `FACTORY_DEFINITION_UNREADABLE` em `factory.yaml`, e a fábrica não parte.
- A Factory definition cita arquivos de credencial (`credentialFile` dos Perfis de modelo que algum papel usa, `tokenFile` das fontes Jira e dos MCP
  servers) só pelo caminho `credentials/...`; o arquivo fica na instalação. Um arquivo citado que não existe torna a
  definição inválida, com `CREDENTIAL_FILE_MISSING` no caminho que o cita.

### Webhook de alerta

A seção opcional `alerts` declara para onde vai o motivo de o controlador ter ficado `failed`:

```yaml
alerts:
  webhookFile: credentials/webhook
```

`webhookFile` é o caminho de um arquivo sob `credentials/`, como toda credencial citada na configuração: outro valor
— `data/webhook`, `credentials/../webhook`, ou a própria URL — é recusado pela validação do `config.yaml`
(`CONFIGURATION_INVALID` em `alerts.webhookFile`). O arquivo guarda a URL e nada mais, com o modo `0600`, como as outras
credenciais da instalação:

```sh
printf '%s\n' 'https://hooks.example.com/services/<canal>/<segredo>' > <raiz>/credentials/webhook
chmod 600 <raiz>/credentials/webhook
```

A URL é um segredo: ela mora só nesse arquivo, nunca no `config.yaml`, e o `factory alert` não a escreve em stdout, em
stderr nem no journal. Um incoming webhook do Slack serve como está — o corpo do POST traz `text`, `unit`, `code` e
`message`, e o `text` é a linha que o canal mostra. Sem a seção, nada é enviado: o motivo da falha do controlador fica
só no journal, e o comando do alerta escreve no stderr dele, em uma linha JSON, por que não alertou. A
[seção de alertas](#avisos-e-alertas-quem-fica-sabendo-do-quê) descreve o resto.

### Validar um `factory.yaml` antes de aplicá-lo

```sh
./factory definition validate /caminho/do/factory.yaml --root /caminho/privado/factory
./factory definition validate /caminho/do/factory.yaml --root /caminho/privado/factory --json
```

O comando roda no host da instalação e confere o arquivo com o mesmo validador da partida: o schema e as referências à
instalação, como os arquivos de credencial citados. Não escreve nem aplica nada, não fala com o controlador e funciona com a
fábrica parada. Sem repositório da definição, o Operator aplica o arquivo copiando-o para a raiz da instalação e
reiniciando a fábrica.

- Válido: sai com 0 e `FACTORY_DEFINITION_VALID`, válido para a Release instalada e para esta instalação.
- Inválido: sai com 2 e `FACTORY_DEFINITION_INVALID`, com o código e o caminho de cada erro, sem ecoar valores.
- Ausente, não regular (um symlink, por exemplo) ou YAML inválido: sai com 2 e `FACTORY_DEFINITION_UNREADABLE` no arquivo.
- Com `--json`, a saída é um objeto: `code`, `file`, `root` e, quando inválido, `errors`.

### Factory definition num repositório

O `factory.yaml` pode ficar na raiz de um repositório GitHub próprio, um por instalação. O `config.yaml` declara o
repositório, a branch e o `installationId` do GitHub App nele:

```yaml
definition: { repository: acme/factory-definition, branch: main, installationId: 789 }
```

Basta instalar o App da fábrica nesse repositório, com as permissões que ele já tem: a fábrica lê o arquivo pela API do
GitHub, com o token de instalação (`contents: read`), sem clone. O repositório não entra em `repositories` nem em
`dependencyRepositories`, e o App não ganha permissão nova.

- Com o bloco, o `factory.yaml` local é ignorado. Na partida (`factory run`), o controlador lê o `factory.yaml` da raiz do
  repositório na ponta da branch e o valida com o mesmo validador do arquivo local.
- Uma ponta cujo texto do `factory.yaml` é novo é aplicada, e a instalação guarda a **cópia aplicada** em
  `factory.applied.json` (0600, na raiz da instalação): o texto do `factory.yaml` e o commit da última aplicação que o pôs em
  vigor. Na partida, uma ponta com o mesmo texto da cópia mantém o commit da cópia e só compõe a definição de novo (a cópia
  só é regravada para tirar um `tip` recusado que ela guarde). O `factory status` e o Painel mostram esse commit em `definition`.
- Uma ponta inválida não impede a partida: a fábrica parte da cópia e escreve `FACTORY_DEFINITION_TIP_REFUSED` com o commit
  da ponta e os erros. O `doctor` (check `factory-definition`) e o Painel mostram o commit e os códigos de erro.
- Na partida e, no ciclo de polling, para uma ponta com um texto do `factory.yaml` novo, a validação inclui a composição: uma
  ponta que passa no schema e nas credenciais mas que a composição recusa (por exemplo, um modelo que nenhuma Harness aceita
  para um papel) é recusada como uma inválida, com o commit e o motivo. A composição de tudo o que a Definição da fábrica decide
  é uma função só da definição validada (os perfis de cada papel, as fontes MCP, os escopos de repositório, as Ticket sources e
  o Triager). O `doctor`, o `factory definition validate` e o `factory upgrade` leem a definição só pelo schema e pelas
  credenciais citadas: a composição decide na partida e, no ciclo de polling, só quando o texto é novo.
- Com o GitHub fora, a fábrica parte da cópia e escreve `FACTORY_DEFINITION_BRANCH_UNREAD` com o motivo.
- Sem cópia, uma ponta inválida ou ilegível recusa a partida com `CONFIGURATION_INVALID`: os erros da ponta, com o commit,
  ou `FACTORY_DEFINITION_BRANCH_UNREAD`. Antes da primeira partida, o `doctor` mostra `FACTORY_DEFINITION_NOT_APPLIED`.
- O `doctor` não acessa a rede: ele lê só a cópia.

O merge na branch aplica a Factory definition sem comando do Operator, sem pausa e sem reiniciar o controlador. O texto do
`factory.yaml`, byte a byte, identifica a Factory definition. A cada ciclo de polling, o controlador lê a ponta da branch e, no
fim do ciclo, uma ponta com um texto do `factory.yaml` novo, válido e componível passa a ser a definição em vigor e é escrita
logo como cópia aplicada: a admissão, o polling das Ticket sources, a Discovery, a leitura de Dependencies e as
decisões entre Execuções que vêm depois usam essa definição, e um repositório ou uma Ticket source nova é atendida a partir do
ciclo seguinte. Um texto novo substitui o anterior do mesmo jeito; um comentário ou espaço em branco mudado no `factory.yaml` já
é um texto novo.

Uma ponta com um commit novo e o mesmo texto do `factory.yaml` da definição em vigor não é uma Factory definition nova: ela não
é validada nem composta, não troca a definição em vigor, não regrava a cópia aplicada e não abre transição. A cópia aplicada e
`definition.commit` continuam com o commit da última aplicação efetiva, e as Execuções despachadas depois fixam esse mesmo
commit. Se a ponta volta ao texto em vigor depois de uma ponta recusada, a recusa sai de `definition.tip` e da cópia aplicada,
sem compor de novo. Uma ponta com texto diferente segue o fluxo acima, inclusive a regra de que uma ponta já recusada no mesmo
commit não é composta de novo a cada ciclo.

Nenhuma Execução em andamento é tocada. No despacho, cada Execução fixa a definição em vigor — os modelos e a Harness do Builder
e dos Revisores, o Execution timeout, o `builderBudget` e o `reviewerBudget`, os MCP Profiles ativos com os seus servidores e o
acesso ao repositório — e a usa em todas as suas ativações até terminar, inclusive nas rodadas de revisão lançadas depois da
aplicação. O registro da Execução guarda o commit da definição que ela fixou (ausente nos registros anteriores), e o `factory show`
mostra esse commit em cada Execução. Cada Triage fixa, no seu início, o modelo, a Harness e os MCP Profiles do Triager. O
controlador guarda em memória cada definição antiga enquanto houver uma Execução em andamento que a fixou, e a descarta depois:
nada de definição antiga vai para o armazenamento. Um reinício do controlador durante uma Execução segue a regra de hoje: a
Execução é interrompida e a Recuperação é uma Execução nova, na definição em vigor.

O `factory status` e o Painel mostram o commit em vigor e, para cada Execução em andamento cujo commit fixado é outro, esse commit
(`definitionTransitions`), comparados por esse commit: uma ponta que mantém o texto do `factory.yaml` em vigor não abre transição.
Eles não mostram mais uma aplicação esperando Slots. Uma ponta nova e inválida, ou que a composição recusa, não muda nada: ela é
recusada como na partida, a definição em vigor e a cópia aplicada continuam, e o `factory status` e o Painel mostram o commit e os
erros em `definition.tip`. A pausa do Operator continua valendo como antes, e uma troca de definição nunca a desfaz nem a cria; um
registro de pausa automática deixado por uma Release anterior é descartado na partida.

O `factory upgrade` confere a Factory definition contra a release nova (check `upgrade:definition`): a cópia aplicada e
a ponta da branch, cada uma com o seu commit, pelo schema da release nova e pelas credenciais que ela cita — a composição
não entra nessa conferência. A release nova parte da ponta se ela passar nessa conferência e, se não, da cópia; se nenhuma
das duas valer para ela, o upgrade é recusado. Uma ponta que só a composição recusa passa no upgrade e é recusada na
partida da release nova, como qualquer ponta inválida, com a cópia continuando. Para mudar o schema do `factory.yaml`, faça o merge da definição
nova antes do upgrade (confira-a com o `factory definition validate` da release nova): a release atual a recusa e mantém
a cópia, e a release nova a aplica ao partir. O `upgrade rollback` confere o schema da cópia aplicada contra o que a
release anterior declara (`rollback:definition`). O upgrade nunca escreve na Factory definition, na cópia nem na branch.

O `config.yaml` tem um único schema, `schemaVersion: 5`. Qualquer outro valor, ou a ausência dele, é recusado
com `CONFIGURATION_SCHEMA_VERSION_NOT_5` em `schemaVersion`; do resto do documento, só a lista `sandboxes` ainda é avaliada.
O `factory.yaml` tem um único schema, `schemaVersion: 2`; qualquer outro valor é recusado com
`FACTORY_DEFINITION_SCHEMA_VERSION_NOT_2`, e a versão 1 com o diagnóstico da migração (ver
[Migração de um `factory.yaml` da versão 1](#migração-de-um-factoryyaml-da-versão-1)). Um `config.yaml` da versão 3 é recusado com a instrução de remover `operators`,
mover os blocos da Factory definition e declarar a versão 5: não há lista de contas autorizadas. No GitHub, responde Perguntas, pede Reparos e abre um Reparo com review pedindo mudanças o desenvolvedor,
a conta de usuário com associação `OWNER`, `MEMBER` ou `COLLABORATOR` com o repositório. Bots e comentários feitos por Apps
são recusados com qualquer associação. No Jira, comanda quem pode comentar no Card.

### Migração de um `config.yaml` da versão 4

Um `config.yaml` da versão 4 é recusado com `CONFIGURATION_SCHEMA_VERSION_NOT_5` e uma mensagem que lista os blocos que vão
para o `factory.yaml`. Não existe comando de conversão; a migração é à mão:

1. Parar a fábrica.
2. Criar `factory.yaml` na raiz da instalação, com modo 0600 e `schemaVersion: 2`.
3. Mover para ele os blocos `models`, `repositories`, `dependencyRepositories`, `ticketSources`, `mcpServers`,
   `mcpProfiles`, `triager` e `retro` que existirem no `config.yaml`, e converter o `models` na forma da versão 2: cada
   papel passa a citar um Perfil de modelo declarado em `modelProfiles` (ver a migração do `factory.yaml` abaixo).
4. Trocar `schemaVersion: 4` por `schemaVersion: 5` no `config.yaml`, que fica com `githubApp`, `sandboxes`, `dashboard`,
   `pollingSeconds` e `retentionDays`.
5. Rodar `factory doctor` e, com a configuração válida, reiniciar a fábrica.

A configuração efetiva é a mesma da versão 4. Uma release que lê só a versão 4 recusa o `config.yaml` da versão 5: antes de
um `upgrade rollback` para ela, desfazer a migração.

### Migração de um `factory.yaml` da versão 1

A versão 2 do `factory.yaml` declara cada combinação de Harness, provedor, modelo, nível de raciocínio e credencial uma só vez,
em `modelProfiles`, e cada papel de `models` cita o Perfil que roda pelo nome. A versão 1 repetia os campos em cada papel e é
recusada com `FACTORY_DEFINITION_SCHEMA_VERSION_NOT_2`, com uma mensagem que aponta esta migração. Não existe conversão
automática nem suporte simultâneo às duas versões, e o `config.yaml` não muda (continua `schemaVersion: 5`). A migração é à mão,
antes do upgrade:

1. Para cada combinação distinta de `provider`, `model`, `harness`, `thinkingLevel` e `credentialFile` do `models` atual,
   criar um Perfil em `modelProfiles`, com um nome à escolha (letras, dígitos, `_` e `-`, até 64 caracteres, único sem
   distinguir maiúsculas). Papéis que repetiam a mesma combinação citam o mesmo Perfil.
2. Trocar cada papel de `models` (`builder`, `standards`, `spec`, `triager` e, com o bloco `retro`, `retro`) pelo nome do Perfil,
   ou por uma lista de um nome (`[gpt]`), que se comporta como o nome. Cada papel mantém o padrão de raciocínio e a regra de
   Harness e de credencial de hoje: o `triager` e o `retro` rodam em `max` quando o Perfil não declara `thinkingLevel`, e os
   outros papéis seguem o padrão da release.
3. Trocar `schemaVersion: 1` por `schemaVersion: 2`.
4. Conferir com o `factory definition validate` da release de destino (ver
   [Validar um `factory.yaml` antes de aplicá-lo](#validar-um-factoryyaml-antes-de-aplicá-lo)). Com a definição num
   repositório, integrar a nova na branch declarada **antes** do upgrade; a cópia aplicada nunca se edita à mão.
5. Fazer o `factory upgrade`. A release nova parte da ponta da branch se ela passar na conferência e, se não, da cópia aplicada
   (que ainda está na versão 1 e é recusada por ela: sem uma ponta válida na versão 2, o upgrade é recusado).

Entre o `apply` e a primeira partida, o `factory doctor` mostra a cópia aplicada antiga como inválida: ele responde
`INVALID_CONFIGURATION`, com o mesmo código de saída de qualquer configuração inválida, e o erro cita `factory.applied.json`
(`FACTORY_DEFINITION_SCHEMA_VERSION_NOT_2` em `schemaVersion`, para a cópia na versão 1). A linha `factory-definition` fica
`unverified` e diz que a cópia aplicada é recusada pela release e que a próxima partida lê a ponta da branch; ela nunca diz que a
fábrica roda a cópia. É o esperado: o `doctor` não acessa a rede e lê só a cópia, e o `upgrade` nunca a escreve. A partida aplica a
ponta que o `upgrade check` conferiu (se ela mudou e é inválida, a partida a recusa com o motivo) e grava-a como cópia aplicada;
depois dela o `doctor` volta a ficar limpo. Isso vale para qualquer cópia que a release nova recuse, não só pela versão do schema.

Uma definição recusada nunca troca a definição em vigor nem a cópia aplicada: uma ponta inválida continua indicada com o commit e
os códigos em `definition.tip`, e uma Execução já iniciada segue com a definição que fixou. Para se recuperar de uma atualização
recusada, corrija o `factory.yaml` na branch (ou na raiz da instalação), valide-o de novo e aguarde o próximo ciclo de polling.

**Rollback.** A release anterior só lê a versão 1, e não existe migração reversa. Com a definição num repositório, o
`factory upgrade rollback` confere a versão da cópia aplicada contra o que a release anterior declara (`rollback:definition`) e,
com a cópia já na versão 2, se recusa sem mudar nada: mantenha a release nova e corrija para a frente, porque a cópia aplicada
nunca se edita à mão e a release nova não escreve uma definição da versão 1. Com o `factory.yaml` local, não há cópia: antes de
um rollback, pare a fábrica e devolva o arquivo à versão 1, com os campos do Perfil de volta em cada papel, porque a release
anterior recusa a versão 2 na partida. O upgrade e o rollback nunca escrevem na Factory definition, na cópia nem na branch.

Os Perfis que a versão 2 aceita hoje são os mesmos modelos de antes, e cada papel resolve **um** Perfil. Uma lista de alternativas
(`[gpt, sonnet]`) é recusada com `MODEL_QUEUE_UNSUPPORTED`: a fila de modelos de um papel é habilitada por papel nas entregas
seguintes, e a validação nunca aceita uma alternativa para ignorá-la.

Exemplo sintético estruturalmente completo; não acessa os serviços indicados. O `config.yaml`:

```yaml
schemaVersion: 5
githubApp:
  appId: 123
  privateKeyFile: credentials/github-app.pem
sandboxes: # ordem de preferência para Trabalhos novos
  - adapter: lambda
    concurrency: 1 # Slots deste adapter, obrigatório
    schemaVersion: 1
    awsProfile: factory # nome do perfil AWS; ver lambda-installation.md
    installation: acme
```

O `factory.yaml`:

```yaml
schemaVersion: 2
modelProfiles: # cada combinação, uma vez e com um nome à escolha; ver "Perfis de modelo" abaixo
  builder:
    provider: provedor-explicito
    model: modelo-builder
    credentialFile: credentials/model.json # opcional; somente referência, e o arquivo precisa existir
  standards: { provider: provedor-explicito, model: modelo-standards, thinkingLevel: high } # opcional; ver abaixo
  spec: { provider: provedor-explicito, model: modelo-spec }
  triager: { provider: provedor-explicito, model: modelo-triager } # thinkingLevel padrão max
models: # o Perfil que cada papel roda: um nome, ou uma lista de um nome
  builder: builder
  standards: standards
  spec: spec
  triager: triager # obrigatório, mesmo sem Triagem
repositories:
  - repository: owner/repo
    base: main
    installationId: 456
    workflows: false # escolha obrigatória: true ou false, nunca presumida
ticketSources: # sempre explícito; [] é válido e não admite Ticket nenhum
  - { tracker: github, repository: owner/repo, discover: true }
```

`repositories[].workflows` decide se a fábrica pode publicar mudanças em `.github/workflows/` naquele repositório. Com `true`,
o grant de publicação do Builder (o mesmo com que o Checkpoint publica) sai com `workflows: write`, e o App precisa ter essa
permissão: sem ela, a emissão é recusada com `WORKFLOWS_PERMISSION_MISSING`. Com `false`, nenhum token da fábrica recebe
`workflows`. Os outros grants (leitura, fetch, diagnóstico, emissões do controlador) nunca recebem `workflows`.

### Perfis de modelo

Um **Perfil de modelo** é uma combinação nomeada de Harness, provedor, modelo, nível de raciocínio e credencial. `modelProfiles`
é um mapa obrigatório de nomes (letras, dígitos, `_` e `-`, até 64 caracteres, únicos sem distinguir maiúsculas) para os campos
`provider`, `model`, `harness`, `thinkingLevel` e `credentialFile`, com os mesmos padrões e restrições de sempre. `models`
tem os papéis `builder`, `standards`, `spec` e `triager`, e `retro` quando o bloco `retro:` existe, e cada papel cita um
Perfil pelo nome. O mesmo Perfil serve a papéis diferentes. Cada papel mantém as regras dele: um Perfil aceito no Builder
(o `deepseek-v4.1-flash` do `opencode-go`, por exemplo) é recusado no Triager, com o papel e o motivo.

Um exemplo copiável dos cinco papéis, com um Perfil por papel (todos no modelo da própria release, que não pede arquivo de
credencial além do login `factory login`); troque `owner/repo`, o `installationId` e o que mais for seu:

```yaml
schemaVersion: 2
modelProfiles:
  builder: { provider: openai, model: gpt-6-luna, thinkingLevel: high }
  standards: { provider: openai, model: gpt-6-luna }
  spec: { provider: openai, model: gpt-6-luna }
  triager: { provider: openai, model: gpt-6-luna }
  retro: { provider: openai, model: gpt-6-luna }
models:
  builder: builder
  standards: standards
  spec: spec
  triager: triager
  retro: retro # obrigatório só com o bloco retro:
retro: {}
repositories:
  - { repository: owner/repo, base: main, installationId: 456, workflows: false }
ticketSources:
  - { tracker: github, repository: owner/repo, discover: true }
```

Por papel, a validação recusa, indicando o papel e o caminho, nunca o valor escrito (que pode ser um segredo):

- `MODEL_PROFILE_UNKNOWN`: o papel cita um nome que `modelProfiles` não declara. `MODEL_PROFILE_DUPLICATE` e
  `MODEL_PROFILE_NAME_INVALID`: nomes repetidos ou fora da forma.
- `MODEL_REFERENCE_INVALID`: o papel traz um objeto com os campos do modelo, uma sobrescrita (`{ profile: gpt, thinkingLevel: low }`)
  ou qualquer valor que não seja um nome ou uma lista de nomes. Não há herança nem sobrescrita por papel.
- `MODEL_QUEUE_EMPTY`: lista vazia. `MODEL_QUEUE_DUPLICATE`: o mesmo nome repetido na lista. `MODEL_QUEUE_UNSUPPORTED`: mais de um
  nome. Uma lista de um nome equivale ao nome; as alternativas ficam para os papéis que as habilitarem.
- Papel ausente em `models`, ou `models.retro` ausente com o bloco `retro:`: `CONFIGURATION_INVALID` no caminho do papel.
- `modelProfiles` ausente, campo desconhecido num Perfil ou num papel, e segredo em qualquer campo: `CONFIGURATION_INVALID`.
- As recusas de Harness e de modelo de sempre (`HARNESS_PROVIDER_MISMATCH`, `HARNESS_MODEL_UNSUPPORTED`,
  `HARNESS_THINKING_LEVEL_UNSUPPORTED`, `HARNESS_CREDENTIAL_FILE`), no caminho `models.<papel>` do papel que as dispara e com o
  Perfil e o campo na mensagem. Um Perfil que nenhum papel cita só passa pelas recusas que não dependem do papel, no campo dele.

A CLI (`factory show`, em `chain.models`, com `modelProfile`) e o Painel (a página do Trabalho, "Modelos por papel") mostram o
nome do Perfil com que cada papel rodou; um registro anterior aos nomes não o tem e continua legível. O `doctor` cita o Perfil
nas mensagens de `worker-profile:<papel>`. Trocar o nome de um Perfil não torna incompatível uma sessão já preservada: o que
decide a continuação é o modelo, e não o nome.

`thinkingLevel` (opcional) é o nível de raciocínio que o Perfil dá aos papéis que o usam:
`low`, `medium`, `high`, `xhigh` ou `max`. Ausente, o papel roda em `max` no Triager e no Retrospector e no padrão da release
nos outros. Não existe `off`:
todo papel exige raciocínio, e um valor fora da lista invalida a configuração inteira. Uma sessão
cujo modelo não aceite o nível pedido é recusada com `WORKER_THINKING_LEVEL_UNSUPPORTED`, sem
redução silenciosa.

`harness` (opcional) é o Harness do Perfil. Ausente, vale `pi`. `claude-code` é aceito em qualquer papel: ver
[Claude Code no Builder, nos Revisores, no Triager e no Retrospector](#claude-code-no-builder-nos-revisores-no-triager-e-no-retrospector).
No Pi, o Builder e os Revisores também aceitam o `deepseek-v4.1-flash` do provedor `opencode-go`, com uma
API key: ver [OpenCode Go no Builder e nos Revisores](#opencode-go-no-builder-e-nos-revisores).

`sandboxes` (ADR 0011) lista os adapters da instalação, em ordem de preferência para Trabalhos novos. Os adapters são
`lambda`, `daytona` e `lizard`: cada entrada tem `adapter`, `concurrency` (inteiro positivo, obrigatório: os Slots do
adapter) e o perfil do adapter: ver [instalação Lambda](lambda-installation.md) (conta AWS preparada pelo Operador),
[instalação Daytona](daytona-installation.md) (API key do Operador) e [instalação Lizard](lizard-installation.md) (conta, projeto e
API key do Operador, no plano Pro). O `lizard` roda os Trabalhos da instalação como os outros e é diagnosticado do mesmo jeito: o
`doctor` e o começo da partida leem o arquivo da key e consultam a API com ela
([ADR 0025](adr/0025-lizard-adapter-rootfs-in-snapshot-and-boot-in-chroot.md); um `lizard` que não responde fecha só os Slots dele). A
capacidade da instalação é a soma dos Slots. São
recusados, com o caminho da entrada: lista vazia ou ausente (`SANDBOXES_EMPTY`), o mesmo tipo de adapter repetido
(`SANDBOX_ADAPTER_REPEATED`), `concurrency` ausente ou inválido, adapter ausente ou desconhecido e perfil inválido
(`SANDBOX_CONFIGURATION_INVALID`).
A forma anterior, o bloco `sandbox` e `concurrency` no topo, é recusada com
`SANDBOX_CONFIGURATION_FORM_REPLACED` e uma mensagem que nomeia `sandboxes`, sem conversão: mova o perfil para
uma entrada da lista, com `adapter` e `concurrency`. Não há escolha por repositório ou por Trabalho. Os Revisores
têm sempre `read` e `bash`. O `bash` do Revisor roda como o usuário `reviewer` do guest, que só lê, com um ambiente
fixo, sem token do GitHub nem identidade de commit, e serve para busca, listagem e git (ver
[instalação Lambda](lambda-installation.md)). A `read` do Revisor lê o mesmo que esse `bash`, também fora de `/workspace`
e `/artifacts`, menos as cópias de saída do Builder que a rodada não selecionou para ele. Só o `read` conta como leitura
de uma entrada obrigatória.

Defaults aprovados, visíveis em `doctor --json` (`configuration.effective`):

| Campo                                             | Default                                         |
| ------------------------------------------------- | ----------------------------------------------- |
| `pollingSeconds`                                  | 60                                              |
| `retentionDays`                                   | 30                                              |
| `repositories[].label`                            | `ready-for-agent`                               |
| `repositories[].correctionLimit`, `recoveryLimit` | 3 / 3 (inteiros >= 0)                           |
| `repositories[].costLimitUsd`                     | 10 (inteiro positivo; teto de custo por Work)   |
| `repositories[].timeoutSeconds`                   | 14400 (4 h); se presente, inteiro positivo      |
| `repositories[].mcpProfiles`                      | `[]` (nenhum Perfil MCP ativo para o Builder)   |
| `repositories[].stackedPullRequests`              | `false` (booleano; ver Stacked Work, #273)      |
| `repositories[].repairUpdate`                     | `rebase` (ou `merge`; método do Reparo)         |
| `repositories[].requireBaseProtection`            | `true` (booleano; `false` aceita o risco)       |
| `repositories[].visualEvidence`                   | `true` (booleano; `false` desliga)              |
| `repositories[].builderBudget`                    | release: 150 / 300 / 60 min; até 8x             |
| `repositories[].reviewerBudget`                   | release: 48 / 160 / 30 min; até 8x              |
| `recoveryBackoffSeconds`                          | saída fixa `[5,15,45]`, não override arbitrário |

Os defaults do perfil `lambda` estão na [instalação Lambda](lambda-installation.md#3-configyaml).

`builderBudget` ajusta o orçamento do Builder e `reviewerBudget` o dos dois
Revisores (padrões e spec), com os campos opcionais `requests`, `toolCalls` e
`requestTimeoutMinutes` (pedidos ao modelo, chamadas de ferramenta e timeout de
cada pedido). Um campo ausente vale o da release; cada um aceita um inteiro de 1
até 8x o da release: 1200 / 2400 / 480 no Builder, 384 / 1280 / 240 nos
Revisores. Acima disso a configuração inteira é recusada, com
`BUILDER_BUDGET_ABOVE_MAXIMUM` ou `REVIEWER_BUDGET_ABOVE_MAXIMUM`. Os dois são
gravados na Execução quando ela é reservada: mudar a configuração não altera uma
Execução em andamento.

`repairUpdate` escolhe como um Reparo atualiza a branch do Trabalho com a base num conflito ou numa regra
strict. `rebase` reaplica os commits da branch sobre a base atual e publica pelo push com lease; use-o num
repositório que integra por rebase-merge. `merge` faz `merge --no-ff` da base e resolve os conflitos no commit de
merge, sem reescrever commit nenhum. Qualquer outro valor recusa a configuração. O método é gravado no pedido de
Reparo quando ele começa. Num repositório que aceita **só** rebase — os métodos que as configurações do repositório
(`allow_merge_commit`, `allow_squash_merge`, `allow_rebase_merge`) e os rulesets aceitam deixam só o rebase —, o Reparo
sempre atualiza por rebase, qualquer que seja `repairUpdate`: a fábrica lê os métodos aceitos no momento do Reparo e
grava a estratégia forçada no pedido, porque um merge resolve o `mergeable` e deixa o PR sem `rebaseable`. Quando a
branch tem um commit que outra pessoa enviou (incorporado pela fábrica), o Reparo sempre atualiza por `merge`, qualquer
que seja `repairUpdate`: o commit humano nunca é reescrito, a captura da proposta confere que ele segue ancestral do
HEAD e a publicação com lease só sai assim. Nesse repositório que só aceita rebase, um conflito com a base e um commit
humano na branch não abrem Reparo: um rebase reescreveria o commit da pessoa e um merge não tornaria a branch
reaplicável, então o Trabalho espera uma pessoa fazer o rebase e o `status` diz o motivo (`MERGE_CONFLICT`). A fábrica
publica um Aviso no PR (`HUMAN_COMMIT_REBASE_REQUIRED`), uma vez por head do PR: ele diz que o PR conflita com a base, que a
branch tem um commit humano e que o desenvolvedor precisa fazer o rebase da branch sobre a base e o force push. Um Aviso
que ainda não saiu quando o conflito acaba é retirado e nunca sai. O force push do rebase é uma mudança humana como as
outras: a fábrica lê o PR numa ponta que ela não publicou, incorpora a nova ponta numa Execução de reconciliação, publica o
Relato de incorporação e continua o Trabalho, sem Pergunta. O commit humano antigo, que saiu da branch pelo push da pessoa,
não é um commit perdido: a fábrica não o busca de volta. Sem commit
humano, a atualização de um Trabalho empilhado sobre a nova ponta da Base é sempre por rebase. Uma release anterior a
este campo recusa uma configuração que o declare: antes de um `upgrade rollback` para ela, remova `repairUpdate`.

A leitura dos métodos aceitos é a única da fábrica que exige um grant com escrita em Contents (`contents:write`): o
GitHub só devolve `allow_merge_commit`, `allow_squash_merge` e `allow_rebase_merge` a um token com essa escrita, e um
token de leitura recebe o repositório sem os três campos. Por isso ela tem um grant próprio e reduzido, usado só nesse
GET do repositório: a sessão continua só com GET, o token não sai do Host e nenhuma outra leitura ganha escrita. A
GitHub App já tem `contents:write`, então não há permissão nova a instalar. Quando a leitura não traz os campos, os
métodos aceitos ficam desconhecidos, a avaliação dá `MERGEABILITY_UNKNOWN` e o Work não fica Pronto, sem Reparo e sem
Pergunta.

`requireBaseProtection` diz se a publicação exige que a branch base do repositório exija pull request por uma
regra (branch protection ou ruleset) que a GitHub App da Factory não contorna. Ausente ou `true`, nada muda: o
Controle lê a proteção da branch `base` antes de cada pedido de publicação, espera enquanto a leitura não se completa
(`BASE_PROTECTION_UNKNOWN`) e bloqueia quando a regra falta (`BASE_PROTECTION_NOT_VERIFIED`). Quando o GitHub nega a
leitura da proteção com um 403 que pede "Upgrade to GitHub Pro" (o plano do dono não oferece a proteção àquele
repositório), a publicação fica bloqueada com `BASE_PROTECTION_UNAVAILABLE_ON_PLAN`, e a Pergunta no Ticket diz o
próximo passo: o Operador define `requireBaseProtection: false` naquele repositório e reinicia o controlador, e depois o
desenvolvedor responde `continue`; qualquer outro 403 continua como `BASE_PROTECTION_UNKNOWN`. Com `false`, o Operador
aceita o risco naquele repositório, e só nele: a proteção da branch `base` não é lida nem verificada, e o PR é aberto
mesmo sem regra de PR e mesmo quando a leitura seria negada com 403, como num repositório privado de uma conta
gratuita do GitHub, que não tem rulesets nem branch protection. O risco é que a branch `base` fica sem barreira: o
token de publicação da App **e o Builder**, que tem o token de escrita durante a Execução em qualquer adapter de
Sandbox (`lambda`, `daytona` e `lizard`), conseguem fazer push ou merge direto nela. A fábrica continua sem fazer merge, e a
conferência depois de cada ativação (`REFS_UNKNOWN`, `UNEXPECTED_REF_CHANGE`, `GUEST_EFFECT_OUT_OF_SCOPE`) continua
bloqueando o Trabalho quando uma ref muda, a branch `base` inclusive, sem que nada da fábrica explique; ela vê o push,
mas não o desfaz. O `doctor` avisa, sem mudar o código de saída, cada repositório com `false`
(`base-protection:<repositório>`), e o `show` e o Painel do Trabalho dizem que a branch `base` não foi verificada por
decisão do Operador (`unverifiedBaseBranch`). O valor é lido da configuração em vigor a cada decisão de publicação: vale a
partir do primeiro ciclo depois de reiniciar o controlador, inclusive para um Trabalho que já esperava a leitura da
proteção em `awaiting-discovery`, e voltar a `true` (ou remover o campo) e reiniciar volta a exigir a proteção.

`visualEvidence` liga a Visual evidence no repositório ([ADR 0021](adr/0021-visual-evidence-in-a-hidden-ref.md)). Ausente ou
`true`, o Builder que deixa imagens ou vídeos em `/artifacts/evidence/` os publica, na ativação de publicação, por um comando exato da
Controle: um commit órfão numa ref oculta do repositório, `refs/factory/evidence/<work>/<ponta>`, que não é branch, não vem no clone e
não dispara CI. O PR embute as imagens por `https://github.com/<repositório>/raw/<commit>/<arquivo>`, visíveis só para quem tem acesso ao
repositório. Usa o grant de publicação que o Builder já recebe, sem permissão nova na GitHub App; a fábrica nunca exige evidência e as
refs ficam depois do merge. Com `false`, a publicação é a de antes: sem o segundo comando, sem menção ao diretório na instrução do
Builder e sem leitura da ref. Use `false` num repositório que não aceita refs fora de `refs/heads` e `refs/tags`. O valor é lido da
configuração em vigor a cada Execução; uma release anterior a este campo recusa uma configuração que o declare.

O mesmo `false` também vale para a prontidão do PR: a fábrica não depende das regras (rulesets) da branch `base` para
saber quais checks são obrigatórios. A leitura dessas regras continua sendo feita a cada avaliação, mas o resultado é
ignorado por decisão do Operador, e não fica indeterminado (`REQUIREMENTS_UNKNOWN:rules`), mesmo quando o GitHub a nega
com 403. Os checks obrigatórios vêm só da proteção clássica da branch, que continua sendo lida e, se exigir um check,
continua segurando a prontidão; num repositório privado de conta gratuita ela não existe, o conjunto obrigatório fica
vazio (`empty-without-base-rules`, com a nota `BASE_RULES_NOT_READ_BY_OPERATOR_DECISION`) e o PR sai de rascunho assim
que o resto da evidência de prontidão está completo. Um check que o GitHub não exige não segura o PR: nesse repositório,
um CI vermelho não mantém o PR em rascunho nem abre um Reparo, e o resultado dele fica para o revisor humano ver no
próprio PR. A marca `unverifiedBaseBranch` do `show` e do Painel diz também que os checks obrigatórios das regras da
branch `base` não são lidos.

Model/provider por papel, operadores (inclusive lista vazia explícita), repo/base, App/installation e Workflows
não têm fallback.

YAML com chave duplicada/alias, schema desconhecido, campo/override desconhecido,
valor/tipo inválido ou segredo inline é recusado. Arquivos de credencial são
referências relativas de um único arquivo sob `credentials/`, nunca paths pessoais,
URLs, `..`, tokens ou chaves inline. O validador rejeita campos secretos e formatos
conhecidos de tokens; isso não é detector universal de segredos disfarçados de nomes.
Doctor não lê conteúdo das credenciais nem testa autenticação/provider.
Configuração inválida não produz `effective`, aplicação parcial, escrita de estado
ou substituição pelo perfil pessoal. Alterações operacionais entram por reinício,
não hot reload: o controlador nunca aplica uma configuração em execução.

## Pi: o login OAuth da instalação

Um papel no Pi com o `provider` e o `model` da release (`openai` / `gpt-6-luna`) lê a credencial OAuth da instalação,
`credentials/chatgpt.json`, que o Operador cria no host, num terminal humano, com `<raiz>/factory login --root <raiz>`
([primeiro login humano](first-human-login.md)). O login não inicia nada: o `doctor` só confere que o arquivo existe e é
privado (`credential-file:factory-oauth`), sem ler nem testar a credencial, e a primeira Execução prova o acesso ao
modelo.

## Claude Code no Builder, nos Revisores, no Triager e no Retrospector

O Builder, o Revisor de Standards, o Revisor de Spec, o Triager e o Retrospector podem rodar no Claude
Code, com um modelo da Anthropic. Cada papel escolhe o seu Harness, independente dos outros: o Builder
no Pi com os Revisores no Claude Code, o inverso, um Revisor em cada Harness, só o Triager no Claude
Code ou os cinco nele são configurações válidas. Sem `harness`, o Triager continua no Pi.

```yaml
modelProfiles:
  sonnet:
    provider: anthropic
    model: claude-sonnet-5-5 # qualquer id de modelo da Anthropic
    harness: claude-code
    credentialFile: credentials/claude-code.json # obrigatório, e sempre este arquivo
  haiku:
    provider: anthropic
    model: claude-haiku-5-5 # cada Perfil com o seu modelo
    harness: claude-code
    credentialFile: credentials/claude-code.json
  gpt: { provider: openai, model: gpt-6-luna } # este Revisor fica no Pi
models:
  builder: sonnet
  standards: haiku
  spec: gpt
  retro: haiku # o papel do Retrospector, obrigatório só com o bloco `retro:` da Definição
  # ... o triager
```

Um Revisor no Claude Code tem as mesmas ferramentas que teria no Pi (`read` e `bash` de leitura), o prompt da
fábrica para o seu papel, o orçamento `reviewer-v1` e o mesmo formato de parecer. O Triager no Claude Code tem as mesmas ferramentas que no Pi (`bash`, `read`,
`request_clone`, `concluir_triagem` e as ferramentas selecionadas dos Perfis MCP ativos), o orçamento
`triager-v1` e o mesmo Veredito. O Retrospector no Claude Code tem as mesmas ferramentas que no Pi
(`bash`, `read` e `concluir_retro`, sem MCP nem `ask_user`), o orçamento `retro-v1`, a mesma skill
`retro` no primeiro pedido, a mesma validação do resultado, o mesmo Pedido de reenvio e o mesmo
registro de consumo, de onde `usage` mede o custo da Retro.

- O provedor `anthropic` vai com `harness: claude-code`, e só com ele. `pi` com `anthropic`, ou
  `claude-code` com outro provedor, são recusados com `HARNESS_PROVIDER_MISMATCH`.
- `credentialFile` é o arquivo que `factory login --harness claude-code` grava. Outro valor, ou a
  ausência dele, é recusado com `HARNESS_CREDENTIAL_FILE`. Assim o login nunca grava um arquivo que o
  worker não lê. Cada papel usa a credencial da sua própria entrada; hoje todas apontam para o mesmo
  arquivo.
- O id do modelo não depende de release: um modelo novo da Anthropic se usa pelo id. Ele tem letras,
  dígitos, `.`, `_` e `-`.
- A versão do binário do Claude Code é a que a release traz. Nada da configuração pessoal do Claude
  Code do operador entra na sessão.

A credencial entra por `factory login --harness claude-code --root <raiz>`, num terminal:

- **Assinatura** (padrão): o login roda o `claude setup-token` do binário da release no terminal do
  operador. É o fluxo oficial da Anthropic, e o uso é o do próprio operador, pela sua assinatura. O
  operador cola o token que o comando mostrou; o login confere o formato e grava o arquivo.
- **API key** (`--api-key`): a alternativa que não depende das condições da assinatura. O operador
  cola a chave, cobrada por uso na conta da API.

O Claude Code e o Claude Agent SDK que a release traz são software proprietário da Anthropic: seguem os
[Commercial Terms](https://www.anthropic.com/legal/commercial-terms) da Anthropic, não a `LICENSE` da fábrica,
e a release os leva sem alteração sob as condições da seção "Can customers offer Claude Code in their products?"
da página [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance). A credencial, seja
`subscription-token` ou `api-key`, precisa ser do próprio operador: o uso é dele, sem revenda nem intermediação
para outras pessoas. O `THIRD-PARTY-NOTICES` na raiz da release traz esses termos e as licenças dos demais pacotes.

O arquivo é `credentials/claude-code.json`, modo `0600`, com o tipo, o valor e a data em que foi
gravado. A fábrica nunca o renova: quando ele expira ou é revogado, o operador roda o login de novo.

O `doctor` confere, sem chamada de rede e para cada papel no Claude Code, que o arquivo é privado e
deste usuário (`credential-file:models.<papel>`, como toda credencial) e que existe e está no formato
do seu tipo (`claude-code-credential:models.<papel>`). O token de assinatura vale um ano: a partir de
335 dias da data gravada, o `doctor` avisa para renová-lo. O perfil do Builder no Claude Code
(`worker-profile:builder`) sai `ok`: ele foi provado por um aceite real, com um Trabalho entregue na
Lambda (#291). Os perfis dos Revisores no Claude Code (`worker-profile:standards` e `worker-profile:spec`)
também saem `ok`: eles foram provados por Trabalhos entregues na Lambda, com rodadas que continuam a
sessão da anterior (#362). O do Triager (`worker-profile:triager`) sai `ok`: ele foi provado por um
aceite real. O do Retrospector (`worker-profile:retro`) sai `unverified`: **o Retrospector no Claude
Code é aceito e ainda não foi provado** numa instalação real.

Uma credencial recusada pelo Harness bloqueia o Trabalho com `WORKER_CREDENTIAL_REFUSED` e indica
`factory login --harness claude-code`. O limite de quota da assinatura faz o Trabalho esperar até o
reinício que o Harness informou, sem gastar Recuperação, e nenhuma Execução nova começa com a mesma
credencial enquanto isso. O mesmo vale para um Revisor: a credencial recusada bloqueia o Trabalho
nomeando a credencial daquele papel, e a quota faz a rodada esperar. No Triager, a credencial recusada,
a quota e o provedor indisponível encerram a tentativa como `TRIAGER_PROVIDER_UNAVAILABLE`, pelas
regras de tentativa da Triagem. O `show` diz, em cada Execução da
cadeia e em cada Revisor das suas rodadas, o Harness e o `profile` com que rodou: `runtime` (a versão
do binário, ou o perfil do Pi), `model` e `credential` (o tipo da credencial). Uma Execução cujo início
a fábrica só confirmou ao se recuperar, pelo recibo gravado, tem `credential: null`, e um Revisor nessa
situação tem `profile: null`: o perfil só é conhecido no início ao vivo.

Para trocar o Harness de um papel: parar a fábrica, fazer o papel citar outro Perfil (ou mudar o `harness` do Perfil, que vale para
todos os papéis que o citam) no `factory.yaml` e reiniciar. A fábrica nunca troca de Harness, de modelo ou de credencial por conta
própria.

## OpenCode Go no Builder e nos Revisores

No Pi, o Builder, o Revisor de Standards e o Revisor de Spec podem rodar o modelo `deepseek-v4.1-flash`
do provedor `opencode-go` (a assinatura OpenCode Go), autenticado com uma API key. O Triager continua no
modelo da release. Cada papel escolhe o seu provedor: o Builder no `opencode-go`, um Revisor no
`gpt-6-luna` com o login OAuth e o outro no Claude Code é uma configuração válida.

```yaml
modelProfiles:
  deepseek-high: { provider: opencode-go, model: deepseek-v4.1-flash, harness: pi, credentialFile: credentials/opencode-go.json, thinkingLevel: high }
  deepseek: { provider: opencode-go, model: deepseek-v4.1-flash, credentialFile: credentials/opencode-go.json } # sem nível: max
  gpt: { provider: openai, model: gpt-6-luna } # este Revisor continua no login OAuth
models:
  builder: deepseek-high
  standards: deepseek
  spec: gpt
  # ... o triager, que continua no modelo da release
```

- `opencode-go` vai com `harness: pi` (ou sem `harness`). Com `claude-code`, é recusado com `HARNESS_PROVIDER_MISMATCH`.
- O único modelo aceito é `deepseek-v4.1-flash`, e só no `builder`, no `standards` e no `spec`. Outro modelo, ou o
  `opencode-go` no `triager`, é recusado com `HARNESS_MODEL_UNSUPPORTED`, numa mensagem que diz o que é aceito.
- O modelo aceita só os níveis `low`, `high` e `max`. `medium` e `xhigh` são recusados com
  `HARNESS_THINKING_LEVEL_UNSUPPORTED`, nunca trocados em silêncio. Sem `thinkingLevel`, o papel roda em `max`.
- `credentialFile` é sempre `credentials/opencode-go.json`, o arquivo que o login grava. Outro valor, ou a ausência
  dele, é recusado com `HARNESS_CREDENTIAL_FILE`.
- Uma chave da OpenCode (`oc_sk_…`) escrita na configuração é recusada como segredo.

`factory definition validate` e a partida aplicam essas recusas com o campo e o motivo.

A chave entra por `factory login --provider opencode-go --root <raiz>`, num terminal: o operador cola a chave, que
não aparece na tela; o login confere o formato (`oc_sk_…`) e grava `credentials/opencode-go.json`, modo `0600`, com
`{ type: "api-key", value, createdAt }`, o formato do arquivo do Claude Code. A fábrica nunca o renova: quando a chave
é revogada, o operador roda o login de novo. O `doctor` confere que o arquivo existe e é privado
(`credential-file:models.<papel>`), sem ler nem mostrar o conteúdo, e que o modelo de cada papel é aceito
(`worker-profile:<papel>`, sem chamada de rede).

A sessão usa a definição de `opencode-go` do catálogo do Pi, sem patch: o endereço
`https://opencode.ai/inference/go/openai/v1`, os ajustes do modelo (o formato de raciocínio do DeepSeek e `max_tokens`)
e o cabeçalho `x-opencode-session`, o mesmo em toda a conversa, inclusive numa continuação do Builder e na rodada
seguinte de um Revisor. O worker lê a chave do arquivo, registra-a como segredo antes de qualquer requisição e a
guarda só na memória: ela não vai para o guest, para os registros, para as sessões nem para os recibos. A janela de
1.000.000 de tokens é a da compactação, e os orçamentos `builder-v1` e `reviewer-v1` e o registro de consumo
(`factory usage`) valem como no `gpt-6-luna`.

**Região da workspace.** O DeepSeek só roda numa workspace da OpenCode cuja configuração de privacidade aceita a
região `Global`: em Settings › Privacy, um owner ou admin seleciona `Global` em Regions. Sem isso, a API recusa o modelo.

O que a API responde decide o que acontece com o Trabalho:

- **Chave recusada ou sem assinatura** (401, 403): o Trabalho bloqueia com `WORKER_CREDENTIAL_REFUSED` (no Revisor,
  `REVIEWER_CREDENTIAL_REFUSED`), com a mensagem da API e o próximo passo: `factory login --provider opencode-go`, ou
  conferir a assinatura Go da workspace.
- **429, ou outro 4xx que não recuse a chave** (como o 402 de um plano esgotado): a sessão do worker termina na falha,
  sem nova tentativa, e a fábrica consulta o endpoint de uso (`https://opencode.ai/inference/go/v1/usage`) com a mesma
  chave. A consulta tem três resultados: um medidor em
  `rate-limited` (com o `resetsAt` mais distante entre eles, a renovação que libera todos os medidores esgotados; se algum
  deles não traz um reset válido, o reset fica desconhecido), nenhum medidor em `rate-limited`, ou a consulta falhou
  (status não-ok, corpo inválido, tempo esgotado ou exceção). Nos dois casos abaixo a espera não gasta Recuperação, o
  Trabalho mantém a posição na fila e volta sozinho, e ela vale para todos os papéis da mesma credencial; o `factory show`
  (`quotaWait`) e o Painel mostram o fim da espera e a credencial.
  - **Cota esgotada** (`WORKER_HARNESS_QUOTA_LIMIT`, motivo `HARNESS_QUOTA_WAIT`): o corpo traz `error.type` igual a
    `GoUsageLimitError` (o Go tem limites de 5 horas, semanal e mensal) em qualquer 4xx que não recuse a chave, inclusive o
    402 de um plano esgotado cujo saldo da workspace também acabou, ou a consulta mostra um medidor em
    `rate-limited`. A espera vai até o reset do medidor; sem reset, espera o intervalo fixo da espera de cota, como no
    Claude Code.
  - **Limite de ritmo** (`WORKER_HARNESS_RATE_LIMIT`, motivo `HARNESS_RATE_WAIT`): qualquer outro 429, inclusive quando
    a consulta falhou, que nunca muda o tipo do 429. A espera cresce a cada limite de ritmo seguido da mesma credencial:
    60 s, 120 s, 240 s, 480 s e 960 s; do sexto seguido em diante, o intervalo fixo. Uma Execution da credencial que
    termina sem 429 recomeça a contagem, e uma cota esgotada não soma a ela. Num Revisor, o limite de ritmo para a
    rodada de revisão com a mesma espera.
- **Outra recusa permanente** (outro 4xx, como modelo desconhecido ou bloqueado pela região, e o 402 sem sinal do plano nem
  medidor esgotado: um 402 genérico não prova falta de créditos, e nenhum sinal do OpenCode Go a prova): o Trabalho bloqueia com
  `WORKER_PROVIDER_REFUSED` (no Revisor, `REVIEWER_PROVIDER_REFUSED`), com a mensagem da API e o próximo passo:
  conferir o modelo e a configuração de privacidade da workspace.
- **Indisponibilidade** (408, 5xx, rede ou tempo esgotado): segue a regra de toda falha transitória do modelo
  (`WORKER_PROVIDER_UNAVAILABLE`). Uma falha que nenhum desses fatos explica não é indisponibilidade: termina a sessão como
  interrompida (`WORKER_INTERRUPTED`, no Revisor `REVIEWER_INTERRUPTED`), sem classe.

### O que a API da OpenAI responde (login da fábrica)

Pelo caminho OpenAI Responses (`gpt-6-luna` com o login da fábrica) o Pi entrega uma falha de requisição HTTP como
`OpenAI API error (<status>): <corpo do erro>`, com uma linha de dica depois do corpo nos dois códigos de assinatura
compartilhada; a falha de uma resposta já aberta chega como `<code>: <mensagem>`, e a de transporte com as frases do
próprio SDK (`Connection error.`, `Request timed out.`, o fim do stream sem evento terminal). O worker lê só o status e
os campos `code` e `type` do corpo, nunca a mensagem do provedor, e a sessão termina na falha, sem nova tentativa:

- **Limite explícito de uso da assinatura** (`WORKER_HARNESS_QUOTA_LIMIT`): `usage_limit_reached`,
  `subscription_sharing_usage_limit_exceeded` (a assinatura dividida com outros apps) ou
  `subscription_sharing_workplace_individual_usage_limit_exceeded` (o limite individual do membro do workspace). O prazo
  vem do corpo (`resets_at` em segundos de época, ou `resets_in_seconds` a partir de agora) só quando é confiável: no
  futuro e a menos de 31 dias; sem ele, vale o intervalo fixo da cota.
- **Saldo insuficiente explícito** (`WORKER_HARNESS_CREDITS_EXHAUSTED`): só o código `insufficient_quota`. Uma falha
  do login (401, 403), um 429 isolado ou uma mensagem genérica nunca provam falta de créditos. O resultado só traz a classe: a
  reação a ela (espera, troca de modelo) é do Control.
- **Ritmo** (`WORKER_HARNESS_RATE_LIMIT`): qualquer outro 429.
- **Login recusado** (401, 403: `WORKER_CREDENTIAL_REFUSED`), **modelo inexistente** (`model_not_found`:
  `WORKER_MODEL_NOT_FOUND`) e **outra recusa permanente** (outro 4xx: `WORKER_PROVIDER_REFUSED`) bloqueiam para o operador.
- **Indisponibilidade** (408, 5xx, transporte): `WORKER_PROVIDER_UNAVAILABLE`. Um erro ambíguo é só uma sessão
  interrompida e não autoriza nenhuma troca.

O resultado público leva a classe (e o prazo da cota) no Builder, no Revisor, no Triager e no Retrospector; nenhum deles
leva a mensagem bruta do provedor, a chave ou o token. A mensagem da API só acompanha, filtrada e limitada, a recusa que o
operador corrige.

## Fontes de Tickets

`ticketSources` separa as origens de Tickets (GitHub e Jira Cloud) dos repositórios executáveis. Um
repositório executável só recebe Tickets do GitHub se aparecer ali com `tracker: github`; sem fonte,
ele é válido e não admite nada. Configuração do Jira no host (URL, e-mail, arquivo de token,
permissões mínimas), suspensão com `discover: false` e recuperação de acesso: ver
[Jira Cloud como origem de Tickets](jira-installation.md). Sem fonte Jira, nenhuma credencial Jira é
aberta.

O prompt do Builder e o dos Revisores levam só a referência do Ticket e um resumo (o título e os
primeiros 1.000 caracteres do corpo ou da descrição), em toda ativação: a inicial, a de recuperação, a
de continuação e a de Reparo. O Ticket inteiro, com os comentários que fazem parte dele, vem da
ferramenta `read_ticket`, só de leitura e em páginas: ela serve o texto que o controlador leu do
GitHub ou do Jira na primeira Execução do Trabalho, gravado nos Records protegidos, e nenhuma
credencial do tracker chega ao guest por ela. O prompt do Builder não tem limite de tamanho
próprio: cada parte dele mantém o limite que tem (a pergunta, o contexto da pergunta, a resposta, o
resumo do estado do Work, o contexto de revisão preservado e o resumo do Ticket), e o pedido vai
sempre completo, sem versões reduzidas. O controlador lê até 64.000 caracteres do corpo ou da
descrição do Ticket e 128.000 bytes de comentários, e o que passar disso fica cortado, com aviso. No
GitHub, o Builder também pode ler a issue e os comentários com `gh`, pelo token da instalação
(`issues: read`), inclusive em repositório privado. Os Revisores não recebem token do GitHub.

Um PR que não é da fábrica só impede a admissão de um Ticket do GitHub com a label quando **reivindica** o Ticket: o fecha
por uma palavra de fechamento no título ou no corpo, ou o vincula em Development, e não foi abandonado (fechado sem
merge; reaberto, volta a contar). Um PR que só cita o Ticket (`#123` no corpo) não segura nada, aberto, fechado ou
mergeado, porque a citação fica na timeline do Ticket para sempre. Um PR mergeado que reivindica o Ticket continua
segurando: o Ticket deveria ter fechado com ele, e o que fazer é decisão de uma pessoa. Essa recusa é dita no Ticket por
um Aviso, uma vez por motivo, com o motivo, os PRs com link e o ato que destrava; se o motivo some antes de o Aviso ser
enviado, ele nunca é enviado, e o que já foi enviado fica no Ticket. A pausa, a suspensão pela Triagem e a configuração
da fonte seguem sem Aviso: são da instalação. `./factory status --json` lista, em `polling.repositories[].refusals`, os
Tickets recusados por um PR, com o código (`FOREIGN_PULL_REQUEST`), o próximo passo e o estado do Aviso de cada um
(`total` conta todos; a lista mostra até 20 no conjunto das fontes). Uma leitura incompleta das associações não admite
nada e não vira Aviso.

## Triagem

A Triagem é ligada por fonte, com o bloco `triage`. O upgrade nunca edita o `config.yaml` nem o `factory.yaml`.

```yaml
ticketSources:
  - tracker: github
    repository: organizacao/projeto
    discover: true
    triage: {} # opt-in por fonte; nomes padrão de docs/agents/triage-labels.md
mcpServers:
  - { id: observabilidade, url: https://mcp.example.org/observabilidade, tokenFile: credentials/observabilidade-token }
mcpProfiles:
  - { id: investigar-erros, server: observabilidade, tools: [buscar_erros, consultar_trace] } # ou tools: all
triager:
  capacity: 1
  investigationMinutes: 15
  attempts: 2
  environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 }
  mcpProfiles: [investigar-erros]
```

- `triage` na fonte aceita `needsTriage`, `needsInfo`, `readyForHuman` e `wontfix`. O papel
  `ready-for-agent` não é configurado ali: é sempre a label de admissão do destino (`repositories[].label`
  no GitHub, `label` da fonte no Jira). Dois papéis da mesma fonte com a mesma label são recusados.
- `triager` vale para a instalação inteira; os valores acima são os padrões.
- `mcpServers` aceita só URL http(s) de servidor já em execução (Streamable HTTP); `stdio`, comando
  para iniciar servidor e SSE legado são erro de configuração. Cadastrar servidor ou perfil não ativa
  nada: só os perfis nomeados em `triager.mcpProfiles` ficam ativos.
- A Triagem só liga em Host Linux com `bwrap`, namespaces sem privilégio, systemd de usuário, `git` e
  `rg`. Faltando qualquer um, a configuração continua válida, os Works seguem como sem o bloco, e
  `doctor` traz o check `triage:prerequisites` bloqueado com o nome do que falta.

### Perfis de tracker: o Triador lê outros Tickets

Um Perfil de tracker é um Perfil MCP cujas ferramentas leem issues do GitHub ou Cards do Jira. Sem Perfil de tracker ativo, o
Triador lê só o próprio Ticket e as referências das Dependências abertas que a Factory entrega. Com um Perfil de tracker em
`triager.mcpProfiles`, ele lê pelo MCP os Tickets que o Ticket cita e o conteúdo das Dependências abertas, pode procurar duplicatas, e o Parecer diz o que não conseguiu ler. O próprio Ticket ele não relê pelo Perfil. O Parecer
leva de outro Ticket só a referência e um resumo próprio; o que vier de fonte mais restrita que o Ticket não aparece nele. Ativar é
escolha do operador: a Factory não tem ferramenta própria para ler outros Tickets.

- **O escopo da conta é a barreira real; a lista `tools` é a segunda.** O MCP devolve tudo o que a conta vê, inclusive comentários
  restritos, notas internas do JSM e repositórios privados, sem o filtro que o Host aplica ao próprio Ticket. Emita uma conta ou um
  token só de leitura e com o menor escopo que cobre os Tickets das Ticket sources.
- **Nunca `tools: all`.** O Host não sabe quais ferramentas escrevem; liste só as de leitura abaixo.
- O token fica em `credentials/`, arquivo regular `0600` de uma linha, e vai como `Authorization: Bearer`. O cliente MCP da Factory
  não envia outros cabeçalhos: o que o servidor só aceita por cabeçalho fica de fora.
- Os mesmos Perfis podem ser ativados para o Builder (`repositories[].mcpProfiles`, abaixo), com o risco descrito ali. Este guia só
  os recomenda para a Triagem.

**Jira.** Servidor MCP remoto da Atlassian com a API key de uma service account só de leitura. A autenticação por API token no
servidor MCP precisa ser habilitada pelo admin da organização. Dê à service account acesso só aos projetos das Ticket sources e
deixe-a fora dos grupos e papéis que veem comentários restritos, níveis de segurança e notas internas do JSM.

```yaml
mcpServers:
  - { id: atlassian, url: https://mcp.atlassian.com/v2/mcp?tools=all, tokenFile: credentials/atlassian-mcp-token }
mcpProfiles:
  - id: jira-leitura
    server: atlassian
    tools:
      - getAccessibleAtlassianResources
      - listJiraProjects
      - getJiraIssue
      - searchJiraIssuesUsingJql
      - listJiraIssueRemoteIssueLinks
triager:
  mcpProfiles: [jira-leitura]
```

`?tools=all` só faz o servidor listar todas as ferramentas pelo nome; a seleção do Perfil continua valendo.

**GitHub.** Servidor MCP remoto do GitHub na URL só de leitura (toolsets padrão, que incluem `issues` e `repos`), com um PAT
fine-grained só de leitura (`Issues: read`, `Metadata: read`) restrito aos repositórios cujo conteúdo pode aparecer nos Tickets das
Ticket sources. Um PAT que alcança um repositório privado leva o conteúdo dele à sessão do Triador.

```yaml
mcpServers:
  - { id: github, url: https://api.githubcopilot.com/mcp/readonly, tokenFile: credentials/github-mcp-token }
mcpProfiles:
  - { id: github-leitura, server: github, tools: [issue_read, search_issues, list_issues, search_repositories] }
triager:
  mcpProfiles: [github-leitura]
```

- Não foi verificado se o servidor remoto aceita PAT sem plano Copilot. Se não aceitar, rode o `github-mcp-server` em modo HTTP,
  operado por Ops, com `--read-only`, e cadastre a URL dele no lugar; o Perfil é o mesmo.
- **Lockdown mode**, desligado por padrão. Ele esconde, em repositórios públicos, o que foi escrito por quem não tem push no
  repositório, inclusive relatos de bug de usuários externos, e o GitHub o descreve como filtro de melhor esforço, não fronteira de
  autorização. No servidor remoto ele só liga pelo cabeçalho `X-MCP-Lockdown`, que a Factory não envia; para ligá-lo, use o
  `github-mcp-server` operado por Ops com `--lockdown-mode`.

Confira com `./factory doctor --json`: `configuration.valid` fica `true` com o Perfil em `triager.mcpProfiles`, e um id de
Perfil não cadastrado ali dá `CONFIGURATION_INVALID`. O `doctor` não chama o servidor: a primeira Triagem é que mostra se a
credencial e os nomes das ferramentas valem.

## Retro

A Retro é ligada na Definição da fábrica, com o bloco `retro:` ao lado do `triager:`. Sem o bloco, nada muda: nenhuma Retro é
registrada, nem pela agenda nem por comando. O upgrade nunca edita o `config.yaml` nem o `factory.yaml`.

```yaml
modelProfiles:
  # ... os outros Perfis
  retro: { provider: provedor-explicito, model: modelo-retro }
models:
  # ... os outros papéis
  retro: retro # o Perfil do Retrospector; obrigatório só com o bloco retro:
retro:
  everyDays: 7 # período, em dias inteiros: pelo menos 1 e menor que retentionDays
  repository: true # saída para o repositório atendido
  factory: true # saída para a fábrica
  environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 } # limites do Ambiente de Investigação, como triager.environment
  investigatedWorks: 5 # teto de Works investigados por Retro
  tickets: 3 # teto de Tickets criados por Retro
  investigationMinutes: 60 # relógio da investigação da Retro inteira, em minutos
  attempts: 2 # número de tentativas da Retro
```

- `retro` vale para a instalação inteira; os valores acima são os padrões, e um campo desconhecido invalida a configuração
  (`CONFIGURATION_INVALID` no caminho `retro`).
- `models.retro` cita um Perfil como os outros papéis (com os campos `provider`, `model`, `thinkingLevel` e `harness` dele) e é
  obrigatório só quando o bloco existe: uma Definição que não tem o bloco continua válida sem ele (`CONFIGURATION_INVALID` no caminho
  `models.retro` quando falta). No Pi, o papel usa o perfil da release; no Claude Code, `models.retro` aceita
  `harness: claude-code` com as mesmas regras de provedor, modelo e credencial dos outros papéis.
- `retro.environment` tem a forma e os padrões de `triager.environment` (`memoryGiB`, `processes`, `commandSeconds`) e limita o
  Ambiente de Investigação do Retrospector.
- `everyDays` precisa ser pelo menos 1 e menor que o `retentionDays` do `config.yaml`. Com um período igual ou maior, a
  configuração é recusada com `RETRO_EVERY_DAYS_ABOVE_RETENTION` no caminho `retro.everyDays`, para a Retro nunca perder
  Works que a retenção já limpou.
- A Retro de um repositório vence quando passaram `everyDays` desde o início da última Retro dele, concluída ou não, e existe
  ao menos um Work elegível; sem Retro anterior, ela vence assim que existe um Work elegível. Vencido o período sem Work
  elegível, nenhuma Retro é registrada: ela roda quando um Work elegível aparece. O controlador parado no vencimento não perde
  a Retro: ela roda uma vez na volta, não uma por período perdido.
- As Retros vencidas e as pedidas por comando entram numa fila da Instalação e rodam uma por vez; uma Retro não ocupa Slot nem
  Capacidade de Triagem. `factory pause` segura a fila: nenhuma Retro começa, e ao retomar ela anda. A retenção não espera a
  Retro: um Work cujos detalhes foram limpos deixa de ser elegível e não é entregue a nenhuma Retro.
- Quando a fila dá a vez a uma Retro com pelo menos um Work difícil, ela registra a investigação e lança o Retrospector no
  Ambiente de Investigação, com o índice de cada Work entregue, as sessões preservadas do Builder e dos Revisores de cada Execution
  dele, a memória das Retros anteriores do repositório e o clone do repositório na ponta da `base`, só para leitura, sem rede e sem
  credencial de tracker. As sessões vêm das cópias preservadas na área de registros do Work ou, sem cópia, das que a árvore de
  runtime do host ainda guarda. O índice aponta cada sessão pelo papel, pela Execution, pelo formato em que o Harness a gravou (Pi ou
  Claude Code) e pelo caminho que os comandos veem; uma sessão que não passa na leitura confinada ou que já não existe não é montada,
  e o índice diz que está indisponível, com o código. Nada mais da árvore de runtime entra no ambiente, e as sessões de Triagem não
  entram. A **memória** são os 50 Tickets de retro mais recentes da Ticket source do repositório (no GitHub, as issues com a label
  de retro; no Jira, os Cards do projeto com a label de retro), abertos e fechados, de cada um o título, o estado, o motivo do
  fechamento (no Jira, a resolução) e o texto do Parecer quando a fábrica ainda o guarda; o último Relatório da Retro do
  repositório; e as sobras dele, os Candidatos que o último relatório deixou não publicados, com o código, o motivo e os Works e
  momentos que já citavam. A fábrica lê o tracker com a credencial só de leitura dela; o Retrospector continua sem tracker e sem rede, e o
  pedido de ativação marca a memória como dado não confiável. Sem Retro anterior, a memória vem vazia (os arquivos dizem que não há
  nada) e a Retro roda. A fábrica confere o resultado inteiro: um resultado fora do formato, um Work entregue
  sem estado ou um estado para Work que não foi entregue, mais Works `investigated` que `retro.investigatedWorks`, um `addressed`
  cuja referência não é um commit do clone nem uma issue da memória (`#<número>` ou o endereço dela), ou categoria fora da lista
  fixa e `audience` fora da regra do destino gera um Pedido de reenvio na mesma sessão, com o mesmo limite de 2 dos Revisores.
  Esgotado o limite de reenvios, a tentativa falha com o código da validação e a Retro termina como falha com esse código, sem outra
  tentativa; o fim da sessão sem resultado é uma falha passageira (ver `retro.attempts`) e os Works continuam elegíveis; um tracker
  que não consegue listar as issues da memória falha a Retro com `RETRO_MEMORY_UNAVAILABLE` e os Works continuam elegíveis. Um
  Candidato inválido (evidência que cita um Work que não foi entregue nem é citado por uma sobra da memória, segredo conhecido,
  caracteres de controle ou tamanho acima dos limites da Nota do Builder) cai sozinho e fica registrado com o motivo, sem mostrar o
  segredo. Um Work `investigated` ou `addressed` passa e não volta na Retro seguinte; um `not-reached` continua elegível. As sobras
  de uma Retro podem ser propostas de novo na seguinte com a evidência original; sem Work difícil, nenhum Retrospector é lançado por
  causa delas — elas esperam —, a Retro conclui sem investigação e os Works elegíveis passam.
- `retro.investigationMinutes` (padrão 60) é o relógio da investigação da Retro inteira, com o sentido de
  `triager.investigationMinutes`: só o tempo das tentativas é gasto, esperar na fila não custa nada e um reinício do controlador
  não devolve o tempo já registrado. Cada pedido de ativação diz ao Retrospector quanto tempo resta; quando o tempo acaba, a
  fábrica para a tentativa (o agente e os comandos dele, no Ambiente de Investigação) e a Retro termina como falha com
  `RETRO_INVESTIGATION_TIME_EXHAUSTED`.
- `retro.attempts` (padrão 2) é o número de tentativas da Retro, com o sentido de `triager.attempts`: uma tentativa que falha
  por um motivo passageiro (sessão encerrada sem resultado, falha do provedor, ambiente ou clone indisponível, tentativa
  interrompida) dá lugar à seguinte, com o tempo que restou. Esgotadas as tentativas, a Retro termina como falha com
  `RETRO_ATTEMPTS_EXHAUSTED`. Um resultado fora do formato esgota os reenvios na mesma sessão (o limite de 2 dos Revisores);
  esgotado o limite, a tentativa falha com o código da validação (por exemplo `RETRO_RESULT_WORK_MISSING`) e a Retro termina
  como falha com esse código, sem outra tentativa. O fim de cada tentativa guarda o próprio código (`RETRO_RESULT_NOT_RECORDED`
  quando a sessão termina sem resultado, `RETRO_SESSION_FAILED`, `RETRO_ENVIRONMENT_UNAVAILABLE`, `RETRO_CLONE_UNAVAILABLE`,
  `RETRO_ATTEMPT_INTERRUPTED`, `CONTROLLER_STOPPED`).
- Só uma tentativa de Retro roda por vez; a fila só dá a vez à Retro seguinte depois disso. A tentativa seguinte, da mesma Retro
  ou da seguinte, só começa depois de o ambiente confirmar a parada da anterior. Depois de um reinício do controlador, uma
  tentativa em curso é reconciliada como a de uma Triagem: o ambiente é parado, a tentativa termina com `RETRO_ATTEMPT_INTERRUPTED`
  e a Retro segue para a tentativa seguinte ou falha com o código do limite que acabou.
- `factory retro cancel <id>` encerra uma Retro que ainda não terminou, em fila ou em curso, como falha com o código
  `CANCELLED_BY_OPERATOR`; se houver uma tentativa em curso, ela é parada e a capacidade só é liberada quando o ambiente confirma
  a parada. Cancelar uma Retro já terminada é recusado com `RETRO_ALREADY_ENDED` no motivo. Uma Retro em `publishing` já
  terminou a investigação e registrou o resultado, e as issues dela podem já existir: o cancelamento é recusado com
  `RETRO_PUBLISHING` no motivo, e a publicação termina sozinha, dentro do teto de tentativas.
- Uma Retro que esgota as tentativas, passa do tempo ou é cancelada termina como falha: não publica nada, não cria issue, não
  deixa relatório, não vira Bloqueio de nenhum Work e aparece em `factory retros` e `factory retro <id>` com o código. Os
  Works dela continuam elegíveis para a Retro seguinte. `factory usage` soma o custo de todas as tentativas medidas da Retro.
- `factory retro run <owner/repo>` põe uma Retro na fila agora, ignorando só o período; `factory retro cancel <id>` encerra uma
  que não terminou; `factory retros` lista as Retros, em ordem de chegada, e `factory retro <id>` mostra o estado de uma: o repositório, o estado (`queued`, `investigating`,
  `publishing`, `completed` ou `failed`), o início e o código da falha, o custo somado das tentativas, o estado de cada Work entregue, de
  cada Candidato o título, o destino, a categoria, os Works citados e a publicação: o link da issue de cada Candidato
  publicado, `pending` enquanto a issue não sai, ou `not-published` com o código e o motivo (o teto de Tickets, por exemplo), e
  cada Candidato que caiu com o motivo, sem mostrar o segredo. Nenhum mostra conteúdo de sessão. `status` mostra, por
  repositório atendido, a última Retro com o resultado dela (inclusive o código de uma falha) e quando vence a próxima, também
  em `--json`.
- Uma Retro que lançou o Retrospector e concluiu deixa um **Relatório da Retro** em Markdown, um arquivo por Retro em
  `data/retro-reports/<id>.md` nos dados da Instalação, que `factory retro <id>` mostra no campo `report` (`factory retros` não
  o traz). O arquivo é gravado logo depois da conclusão, fora da transação que a registra; se a gravação falhar, a Retro
  continua `completed`, o código da falha (`RETRO_REPORT_WRITE_FAILED`, por exemplo) aparece em `reportCode` no
  `factory retro <id>` e na última Retro do repositório em `status`, e a passada seguinte tenta de novo. Um relatório que não
  cabe numa resposta vem em páginas: `reportPage` diz onde a página começa, o tamanho do relatório e onde começa a próxima, e
  `nextStep` dá o comando `factory retro <id> --offset <n>` que a lê; o texto de cada Candidato registrado fica só no relatório, e
  quando os Candidatos de uma Retro não cabem na resposta, `omitted` conta os que ficaram de fora dela (o relatório traz
  todos). Uma Retro concluída sem investigação e uma que falhou não têm relatório. As vistas `retros` e `retro <id>` dizem em
  `leavesReport` se a Retro deixa relatório — a mesma regra que decide guardá-lo; quando o arquivo já foi removido pela
  retenção, `report` é `null` e `leavesReport` continua `true`. Em `candidateCounts` as vistas dizem quantos Candidatos
  foram publicados (`published`) e quantos não (`unpublished`), pela mesma regra que separa as seções do relatório: os
  Candidatos de `repository` com issue publicada; os demais de `repository` e os rejeitados são não publicados; um
  Candidato da fábrica não entra na conta. O relatório traz a Retro, o repositório, a data e a Release
  em uso; o estado de cada Work da Retro, com a referência dos já tratados; os Candidatos publicados, com o link da issue; os
  não publicados, com o motivo (o teto de Tickets, um item inválido); e os Candidatos da fábrica, separados por `audience`
  (`operator` ou `maintainer`), cada um com as datas dos Works que cita. Nunca leva caminho do host. A fábrica nunca envia o
  relatório — não há webhook nem alerta: o Operador o lê na Instalação e, se quiser, encaminha à mão ao mantenedor do produto
  os Candidatos de `audience: maintainer`. Os relatórios seguem a retenção dos detalhes de Work (`retentionDays`), menos o
  último de cada repositório, que fica como memória e a limpeza de retenção preserva.
- Com `retro.repository: false` ou `retro.factory: false`, a fábrica descarta os Candidatos daquele destino: eles não
  aparecem no relatório, e os de destino `repository` não viram issue. Um repositório com as duas saídas desligadas ou
  indisponíveis não tem Retro, e `factory retro run` é recusado com `RETRO_NOT_ENABLED`.
- A saída de repositório depende de `retro.repository` e de uma Ticket source com Triagem ligada para o repositório: no GitHub,
  uma fonte GitHub; no Jira, uma fonte Jira cujas rotas contêm o repositório e com `retro.issueTypeId` (com mais de uma fonte
  disponível para o mesmo repositório, vale a primeira na ordem de `ticketSources`). Sem ela, a saída se comporta como desligada e
  os Candidatos de destino `repository` são descartados; uma fonte Jira sem Triagem ou sem `issueTypeId` não deixa a saída
  disponível. Ligada, cada Candidato de destino `repository` vira uma issue no repositório da fonte GitHub ou um Card no projeto
  da fonte Jira, na ordem do resultado, até `retro.tickets`; os que passam do teto ficam registrados como não publicados por teto e
  esperam a Retro seguinte, na memória dela como sobra. A Retro fica `publishing` até a publicação ficar resolvida; a parada da
  publicação aparece em `factory retro <id>` e no `status`.
- A issue tem o título do Candidato; no corpo, o marcador do Candidato na primeira linha, o cabeçalho fixo
  "Candidato de Retro, gerado por IA" com a Retro, o texto do Candidato e a evidência como links para os Tickets e os PRs dos
  Works citados — nunca um caminho do host. As labels são a label de retro da fonte e a label do Pedido de Triagem
  (`triage.needsTriage`), e a label de retro é criada no repositório se ainda não existir. A issue é criada sob um grant de
  escrita em issues de uso único, só daquele repositório, revogado em seguida; antes de criar, a fábrica procura o marcador no
  repositório, então um reinício ou uma resposta perdida não cria a mesma issue duas vezes. Uma falha passageira do GitHub é
  tentada de novo com espaçamento crescente entre as tentativas, até um teto; esgotado o teto, os Candidatos ainda pendentes
  ficam não publicados com um código próprio e a Retro conclui. Um rate limit do GitHub não gasta tentativa do teto: a próxima
  espera a janela inteira que o GitHub informa. Daí em diante a issue não tem
  tratamento especial: ela vira um Pedido de Triagem como o de um desenvolvedor, e um Parecer "pronto para agente" leva a um
  Work.
- O Card do Jira nasce no projeto da fonte com o tipo de `retro.issueTypeId`, o componente da rota do repositório, o resumo
  igual ao título do Candidato, a descrição com o marcador na primeira linha, o cabeçalho fixo da fábrica, o texto do Candidato e
  a evidência como links para os Cards e os PRs dos Works — nunca um caminho do host — e as labels `retro.label` e
  `triage.needsTriage`. A descrição passa pela conversão de Markdown do adaptador do Jira, com o marcador como primeira linha
  literal. Antes de criar, a fábrica procura o marcador no projeto, então um reinício ou uma resposta perdida não cria o mesmo
  Card duas vezes. Uma recusa definitiva do Jira (um campo obrigatório do projeto, por exemplo) deixa o Candidato no relatório
  como não publicado, com o código, sem nova tentativa na mesma Retro, e ele volta como sobra na Retro seguinte; a fábrica não
  preenche campo customizado. Uma falha passageira é tentada de novo nas passadas seguintes. Daí em diante o Card não tem
  tratamento especial: ele vira um Pedido de Triagem como o de um desenvolvedor, e um Parecer "pronto para agente" leva a um Work
  no repositório da rota, sem ajuste manual do componente.
- Cada Ticket source aceita um bloco `retro:` com `label` (padrão `factory:retro`), a label de retro das issues ou Cards que a
  fábrica cria a partir dos Candidatos; na fonte Jira o bloco tem também `issueTypeId`, sem padrão, o tipo de Card que ela cria.
  Declarar o bloco não liga nada: os campos valem quando a publicação dos Candidatos acontece.
- Um repositório que não está entre os `repositories` é recusado com `RETRO_REPOSITORY_NOT_SERVED`; sem o bloco, com
  `RETRO_NOT_ENABLED`. Com as duas saídas desligadas, nenhum repositório tem Retro.
- **O `doctor` e a Retro.** Sem o bloco `retro:`, o `doctor` não traz nenhum check de Retro. Com o bloco, ele traz:
  - `retro:prerequisites`, com os mesmos pré-requisitos do Ambiente de Investigação da Triagem (Linux, `bwrap`, namespaces sem
    privilégio, systemd de usuário, `git` e `rg`). Faltando algum, a configuração continua válida, nenhuma Retro é lançada (a agenda
    não registra e `factory retro run` é recusado com `RETRO_NOT_ENABLED`) e os Works e as Triagens seguem como antes; o check sai
    `blocked` com o nome do que falta. Com todos presentes, sai `ok`.
  - `retro:repository:<repositório>`, para cada repositório atendido: `ok` quando a saída de repositório está disponível (e diz se
    publica issue no GitHub ou Card no Jira, com o projeto, o tipo e o componente); `unverified` quando está indisponível, com o motivo:
    nenhuma Ticket source do repositório com Triagem ligada, ou fonte Jira sem `retro.issueTypeId`. Quando as duas saídas estão
    desligadas ou indisponíveis, o check diz que o repositório não tem Retro (`No Retro: ...`). Faltando um pré-requisito do host,
    os checks de repositório com ao menos uma saída ligada também ficam bloqueados e dizem que nenhuma Retro é lançada (com as duas
    saídas desligadas, continuam dizendo que o repositório não tem Retro). Saída de repositório indisponível com o host pronto é
    aviso (`unverified`) e não bloqueia a partida; só o pré-requisito do host bloqueia.
  - Numa instalação com fonte Jira e o bloco `retro:`, `factory doctor --authenticated` confere a permissão de criar issue no projeto e
    lista os tipos de Card do projeto com os IDs, para preencher o `issueTypeId`; veja o
    [guia do Jira](jira-installation.md#3-conferir-o-acesso).
- Um Work é **elegível** quando está Entregue ou Cancelado, os detalhes dele ainda existem e nenhuma Retro concluída já o
  passou. Ele é **difícil** quando tem ao menos um sinal: Correção, Perda, Recovery, Pergunta, orçamento esgotado, recusa do
  Gate de preservação ou do Gate de descrição, commit humano incorporado, ou Cancelado. A fábrica escolhe sem agente: ordena
  por número de sinais e, no empate, por custo, e entrega os 20 primeiros; os demais continuam elegíveis, e um Work elegível
  que não é difícil passa na primeira Retro concluída depois do encerramento dele.

## Fontes externas do Builder (Perfis MCP)

O Builder de um repositório usa as ferramentas dos Perfis MCP ativados para aquele repositório, em toda
Execução (implementar, retomar e Reparo). O cadastro é o mesmo da Triagem (`mcpServers`, `mcpProfiles`):

```yaml
repositories:
  - repository: organizacao/projeto
    base: main
    installationId: 123
    workflows: false
    mcpProfiles: [investigar-erros]
```

- **Risco aceito: o que o Builder consulta pode aparecer no PR e pode vazar.** O conteúdo lido entra na
  sessão, em arquivos e comandos do Sandbox, que executa código do repositório com saída de rede aberta.
  Ative para um repositório só as fontes cujo conteúdo pode ser visto por quem vê aquele repositório.
- O campo é opcional e vazio por padrão: sem ele, o Builder fica exatamente como antes. Um id não
  cadastrado ou repetido é erro de configuração. Os Perfis ativos somam: por servidor vale a união das
  seleções, e `all` prevalece.
- `triager.mcpProfiles` e `repositories[].mcpProfiles` são independentes: ativar um Perfil para a Triagem
  não o ativa para nenhum Builder, e o contrário.
- O cliente MCP roda no processo do Builder no Host, que lê o token do arquivo em `credentials/`. O token
  não entra no Sandbox nem chega ao modelo; um resultado ou erro que o contenha é retido. A sessão não
  herda MCP do diretório pessoal de agente. A ativação de publicação e os Revisores não têm ferramenta MCP.
- Cada ferramenta selecionada é uma ferramenta da sessão; a seleção é conferida a cada chamada. A Factory
  não certifica que uma ferramenta só lê: a credencial somente leitura na origem e a seleção do Perfil
  são responsabilidade de quem opera o servidor.
- Valem os limites da Triagem: 60 s por chamada, 10 s para o servidor responder na abertura da sessão e
  4 MiB por resposta, sem retentativa. Cada chamada conta no orçamento de chamadas de ferramenta da
  Execução. Um servidor fora do ar não derruba a Execução: a chamada falha com código fechado.
- A Factory grava o texto inteiro do resultado de cada chamada num arquivo próprio sob `/artifacts` do
  Sandbox, e o modelo recebe o começo do texto, o caminho e o tamanho. Se a cópia não puder ser gravada,
  a chamada falha. Esses arquivos não são evidência exportada; o texto de cada resultado passa pelos
  Records do Host e fica retido pelo prazo de `retentionDays`. O pior caso de disco é o orçamento de
  chamadas da Execução vezes 4 MiB.
- Uma Fonte obrigatória lida por MCP é copiada pelo Builder, a partir desse arquivo, para a versão
  preservada do pedido, com a origem `mcp:<servidor>/<ferramenta>`. Essa cópia, inclusive de fonte
  privada, fica retida no Host pelo prazo de `retentionDays`, como a demais evidência do Trabalho.
- Só há servidor MCP em URL (Streamable HTTP) com token estático opcional. Uma fonte que exige OAuth
  entra por um gateway MCP operado por Ops.
- `factory show <work>` mostra, em `chain.executions[].mcp`, os Perfis ativos de cada Execução
  (`active`, `null` quando não havia Perfil) e as chamadas por servidor (`calls`). Um Perfil ativo cujo
  servidor não aparece em `calls` não foi usado. O registro guarda só nomes e contagens, nunca argumentos
  nem resultados.
- **Antes de voltar para uma release anterior**, tire `repositories[].mcpProfiles` da configuração: uma
  release que não conhece o campo recusa a configuração inteira.

## O que doctor prova (e o que não prova)

Read-only, sem banco operacional: informa a versão do Node, a release, paths canônicos,
permissões/ownership/tipos de diretórios e arquivos referenciados, limite de socket Linux
(107 bytes UTF-8, excluindo NUL), os pré-requisitos da Triagem e da Retro, os checks de saída de
repositório da Retro e os checks do adapter `lambda`
([instalação Lambda](lambda-installation.md#4-factory-doctor)). Não usa `gh auth`, perfis pessoais
nem Docker do host.

Cada check tem `id`, `status` (`ok`, `blocked`, `unverified`), motivo e `nextStep`.
Diagnósticos não imprimem valores rejeitados nem mensagens cruas do parser YAML.
Config incompleta, pré-requisito ausente e runtime não qualificado são distintos:

| Resultado                               | Exit | Semântica                                                                                                                      |
| --------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------ |
| `SETUP_PREPARED`                        | 0    | Setup criou/preservou recursos próprios; ler diagnostics, não inicia operação.                                                 |
| `INVALID_CONFIGURATION`                 | 2    | Doctor encontrou YAML/campos requeridos inválidos; nenhum effective.                                                           |
| `PREREQUISITES_MISSING`                 | 3    | Config válida, mas ao menos um pré-requisito está bloqueado.                                                                   |
| `RUNTIME_UNQUALIFIED`                   | 0    | Diagnóstico executado sem bloqueio estático; checks não comprovados permanecem `unverified`. **Não significa runtime pronto.** |
| `INVALID_ARGUMENTS` / `LOCAL_IO_FAILED` | 2    | Uso inválido ou falha local; sem reparo automático.                                                                            |

Não se faz boot de MicroVM, teste Docker/TLS, criação de units, alteração de permissões ou reparo.
O que só uma execução real prova permanece explicitamente `unverified` e exige integração real
autorizada antes da operação.

## Release

A instalação parte do artefato publicado na GitHub Release da versão: o `.tar`, o `.tar.sha256` e o `build-report.json`. Quem constrói
e publica a Release é o mantenedor, com o [guia de publicação](release-publication.md); nenhum passo daqui compila o código.

Pré-requisito do host: Linux **x64**. A Release leva o binário nativo do Claude Code da plataforma em que foi publicada, e linux-x64 é
a única plataforma suportada como host: arm64 e macOS não são. O Node é o do host, **>= 24.21.0 e < 25** no `PATH` (a faixa que o
campo `node` do manifesto declara). A release não traz Node ([ADR 0015](adr/0015-release-runs-on-the-host-node.md)): o launcher
executa o `node` do `PATH`, sem `NODE_OPTIONS`, `NODE_PATH` e `NODE_COMPILE_CACHE`. Fora da faixa, todo comando termina com
`RELEASE_NODE_UNSUPPORTED` (exit 3), a versão encontrada e a faixa exigida. Duas exceções rodam assim mesmo, porque as duas relatam o
estado da instalação: o `doctor`, que mostra `release:node: blocked`, e o `alert` da unidade de alerta, que publica o motivo no
webhook (ver [o alerta](#controlador-parado) e o [ADR 0024](adr/0024-the-alert-runs-outside-the-release-node-range.md)).

Baixar os três artefatos da Release, conferir o archive contra o checksum publicado e extraí-lo em uma raiz canônica **nova**; a
Factory não confere o conteúdo da release depois da extração
([ADR 0014](adr/0014-factory-does-not-check-installed-release-content.md)):

```sh
sha256sum -c software-factory-<id>.tar.sha256   # no diretório do archive; só extrair com "OK"
tar -xpkf software-factory-<id>.tar -C <raiz>
<raiz>/factory setup --json            # repetível; cria só os paths próprios
<raiz>/factory setup --service --json  # opcional e explícito: grava a unit de usuário, NÃO inicia/habilita
# A unit grava Environment=PATH= com o diretório do Node que rodou o setup; trocar o Node de lugar pede o setup de novo.
# A unit do controlador reinicia depois de uma queda, não numa recusa de partida, e o systemd a vigia: o WatchdogSec
# sai do pollingSeconds do config.yaml (três intervalos, mínimo de 5 min). O OnFailure= dela liga a unit de alerta, que
# roda `factory alert <unit>` e publica o motivo no webhook de alerts.webhookFile.
# A unit vai para ~/.config/systemd/user da conta (home do passwd; HOME/XDG_CONFIG_HOME são ignorados),
# ou para um diretório absoluto canônico explícito: setup --service --service-directory <dir>
<raiz>/factory doctor --json
<raiz>/factory run                     # mesmo controlador/lock do serviço
```

O archive traz o launcher `factory` e a release em `releases/<id>`. O `build-report.json` publicado traz o `archiveSha256` do `.tar`
e o `manifestSha256` do manifesto, o mesmo que o `doctor` mostra em `release:manifest`.

O checksum do archive prova que ele é o que o build produziu, **não autenticidade** (não há assinatura) e **não** qualificação
funcional: ele não substitui as provas separadas, feitas numa qualificação autorizada sobre a composição final. Host operador não
precisa de TypeScript, ESLint, dependency-cruiser nem `npm`.

`doctor` mostra o id da release e o SHA-256 do manifesto dela (`release:manifest`), para comparar com o `manifestSha256` do
`build-report.json` publicado, e confere a localização (`releases/<id>` desta raiz), a seleção explícita pelo `factory` desta raiz (sha
do launcher), se o Node em execução atende à faixa da release (`release:node`) e o diretório privado `releases/`.
`release:qualification` sai `unverified`: o manifesto declara a identidade e a composição exata do que é distribuído e não afirma
cobertura funcional, então boot de MicroVM, Docker/TLS, GitHub e modelos reais continuam provas separadas, feitas numa qualificação
autorizada sobre a composição final. Para o Operador, `unverified` não é `blocked`: nada pede ação e o `run` parte com esse check; com
os outros checks `ok`, o `doctor` sai com `RUNTIME_UNQUALIFIED` (exit 0), que diz que o diagnóstico não é runtime qualificado, e só um
check `blocked` recusa a partida. Nenhuma linha afirma que os arquivos da release foram conferidos: um arquivo alterado depois da
extração não bloqueia nada. No `doctor`, uma release bloqueada é o código de topo `RELEASE_INVALID` (exit 3); uma release sem
manifesto legível é `RELEASE_MANIFEST_MISSING` e nunca é tratada como checkout de desenvolvimento (só o marcador versionado
`development-checkout.json`, fora de `releases/<id>`, identifica um checkout). O controlador faz as mesmas verificações antes de abrir
o storage. Uma release executa somente a própria raiz (`RELEASE_ROOT_MISMATCH`); não há descoberta, troca implícita de release nem
relocação por cópia.

A partida compõe a Execution e, onde a Triagem está ligada, também a Triagem, a partir da configuração: uma composição recusada recusa
a partida inteira, antes de abrir o storage, sem fallback. A recusa é `CONFIGURATION_UNSUPPORTED`, com o motivo em `reason` e os papéis
recusados em `roles`: `WORKER_PROFILE_UNSUPPORTED` quando um papel pede um `provider`/`model` que a release não distribui (os papéis da
Execution — `builder`, `standards`, `spec` — ou o papel `triager` da Triagem), `SANDBOX_CONFIGURATION_INVALID` quando a lista
`sandboxes` não elege um adapter que esta release componha, os dois com `roles` vazio. A `message` da recusa diz que o storage não
foi aberto e, quando o motivo é o perfil, nomeia o que a release aceita.

### Upgrade entre Releases

A partir da `v0.1.0`, uma Release nova atualiza a instalação da anterior com `upgrade`, sem reinstalar e sem perder dados. O artefato
novo é extraído ao lado do anterior, nunca sobre ele, e o upgrade roda com a release nova e o `node` do host:

```sh
<raiz>/factory pause                   # com a release atual; depois pare o controlador e confirme a saída limpa
tar -xpkf software-factory-<id novo>.tar -C <raiz> releases/<id novo>
node <raiz>/releases/<id novo>/dist/src/entrypoints/cli.js upgrade check
node <raiz>/releases/<id novo>/dist/src/entrypoints/cli.js upgrade apply [--migrate <id>]
<raiz>/factory run                     # a instalação continua pausada; confira o estado e faça `factory unpause`
```

O `upgrade check` é read-only e lista as checagens de compatibilidade antes de mudar qualquer coisa, entre elas `upgrade:storage`, que
aceita o formato de armazenamento da release anterior quando o manifesto da nova o declara em `migratesFrom`; o `apply` só executa uma
migração pedida explicitamente com `--migrate <id>`, cujo id o próprio check nomeia. O upgrade nunca edita o `config.yaml`, o
`factory.yaml`, a cópia aplicada nem a branch dela: `upgrade:definition` e `upgrade:configuration` decidem com eles antes de trocar a
seleção. Toda interrupção fica no journal: o controlador não parte até `upgrade resume` completar o upgrade ou `upgrade rollback`
reselecionar a release anterior, o que só é possível enquanto o armazenamento estiver num formato que a anterior opere.

A promessa começa na `v0.1.0`: uma instalação anterior a ela não é atualizada. Uma release daquelas trazia o próprio Node, e o
`upgrade check` bloqueia em `upgrade:previous` porque nenhum upgrade atravessa essa mudança; o caminho é instalar a Release publicada
numa raiz nova, uma vez, como o primeiro externo.

## Painel (`factory web`)

O [Painel](../GLOSSARY.md) é a interface web só de leitura do estado da fábrica e dos seus Trabalhos: as mesmas
leituras de `status`, `list`, `show`, `history`, `logs`, `usage` e `retros`/`retro`, em HTML renderizado no servidor e sem JavaScript
([ADR 0004](adr/0004-dashboard-server-rendered-without-javascript.md)). Roda em processo próprio, cliente do mesmo
`run/control.sock` da CLI, e não escreve nada: não responde Perguntas, não pausa, não cancela.

A navegação leva às Retros em `/retros`, da mais recente para a mais antiga: repositório, quando rodou, estado, código da
falha quando houver, e quantos Candidatos foram publicados e não publicados, cada linha ligada à página da Retro. Em
`/retros/<retro>` aparecem o estado, o código e o Relatório da Retro inteiro como texto (lido em páginas e escapado, sem
interpretar a marcação); uma Retro concluída sem investigação ou que falhou mostra só o estado e o código, e um Relatório
que a Retro deixa mas não está guardado (a retenção o remove depois do prazo) aparece como não disponível. Nenhuma ação
sobre a Retro existe no Painel.

### Configuração

O bloco `dashboard` do `config.yaml` é opcional em qualquer `schemaVersion` e não muda a versão. Ausente, vale o padrão:

```yaml
dashboard:
  listen: { host: 127.0.0.1, port: 8420 } # padrão; port 0 pede uma porta livre ao sistema
  auth: # ausente = sem autenticação
    username: operador # um único usuário, sem ':'
    passwordFile: credentials/dashboard-password
```

- `host` aceita só IP literal (IPv4 ou IPv6), nunca nome: se a escuta é loopback (`127.0.0.0/8` ou `::1`) não depende de DNS.
- `passwordFile` é um arquivo regular sob `credentials/`, modo exatamente `0600`, com a senha em claro de 16 caracteres ou
  mais; a quebra de linha final é ignorada. Não há hash nem comando para definir a senha. Gere uma senha nova, usada só
  aqui, e grave-a com:

  ```sh
  (umask 077 && head -c 18 /dev/urandom | base64 > <raiz>/credentials/dashboard-password)
  ```

- **Rotação:** editar o arquivo e reiniciar o `factory web`. O `config.yaml` e a senha são lidos uma vez, na partida.
- Fora do loopback sem `auth`, o `factory web` recusa iniciar. No loopback sem `auth`, sobe aberto e sem aviso.
- Uma release anterior ao Painel recusa um `config.yaml` com o bloco: só importa num rollback.

O `doctor` valida só o estático e nunca imprime a senha. Bloco inválido é `INVALID_CONFIGURATION` (exit 2), como qualquer
campo. Com o bloco válido, dois checks:

| Check                                     | Bloqueado quando                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `dashboard:listen`                        | `listen.host` fora do loopback sem `auth`. `ok` não prova que o Painel roda nem que a porta está livre. |
| `dashboard:password-file` (só com `auth`) | O arquivo falta, não é regular, não tem modo `0600` ou tem menos de 16 caracteres.                      |

Um check bloqueado dá `PREREQUISITES_MISSING` (exit 3).

### Partida, parada e logs

```sh
<raiz>/factory web [--root <raiz>]
```

Em primeiro plano, sem outra flag (`--json` é `INVALID_ARGUMENTS`). Sobe e fica de pé com ou sem controlador, em qualquer
ordem. Só recusa iniciar por erro próprio, com exit 2 e uma linha JSON `{code, message}` em stderr:

| Código                           | Causa                                                                      |
| -------------------------------- | -------------------------------------------------------------------------- |
| `CONFIGURATION_UNREADABLE`       | `config.yaml` ausente, não regular ou YAML inválido.                       |
| `CONFIGURATION_INVALID`          | Bloco `dashboard` inválido; a mensagem nomeia os campos, nunca os valores. |
| `DASHBOARD_EXPOSED_WITHOUT_AUTH` | Escuta fora do loopback sem `auth`.                                        |
| `DASHBOARD_PASSWORD_INVALID`     | Arquivo de senha ausente, sem modo `0600` ou curto; rodar `doctor`.        |
| `DASHBOARD_PORT_IN_USE`          | Porta ocupada. Não há lock: é isso que impede uma segunda instância.       |
| `DASHBOARD_LISTEN_FAILED`        | Outra falha ao escutar no endereço.                                        |
| `DASHBOARD_START_FAILED`         | A raiz da instalação não pode ser lida.                                    |

SIGTERM ou Ctrl+C param de aceitar conexões, esperam as respostas em curso por até 5 s e saem com 0.

Os logs vão só para stderr, uma linha JSON por evento, sem arquivo nem retenção própria:

- partida: `{"event":"started","address","release","auth"}` (`release` é `development` num checkout);
- escuta fora do loopback com `auth`: `{"event":"warning"}` com "serve só HTTP; senha trafega em claro sem TLS externo ou
  rede cifrada" (o `doctor` não alerta para isso);
- cada requisição: `{"event":"request","method","path","status","ms"}`, com o caminho sem query string;
- cada falha de autenticação: `{"event":"authentication-failed","at","peer"}`;
- troca de release: `{"code":"RELEASE_REPLACED","message":"release trocada; inicie de novo"}`.

Nunca saem corpo, cabeçalhos `Authorization`/`Cookie`, o usuário tentado nem conteúdo do controlador.

O servidor atende só `GET` e `HEAD` (outro método é `405`; rota desconhecida, `404`), até 16 conexões. Com `auth`, toda
rota, inclusive `/style.css`, exige HTTP Basic e responde `401` antes de consultar o controlador. Não há login, cookie nem
logout: para sair, feche o navegador. Não há endpoint de saúde; um proxy que sonde o Painel trata o `401` como sinal de vida.

### Estados do controlador

Cada carga de página consulta o controlador na hora, sem cache, com prazo de 5 s por consulta. A faixa do topo distingue:

| Estado         | Quando                                                                                                         | O que a tela mostra                                                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Disponível     | O controlador respondeu.                                                                                       | O conteúdo, com o instante da observação.                                                                                                |
| Indisponível   | Socket ausente, conexão recusada ou prazo estourado.                                                           | "Controlador indisponível desde <instante>". A tela principal mostra a última observação boa, esmaecida e datada; as outras, só a faixa. |
| Reiniciado     | O controlador mudou de execução no meio do ciclo, ou responde com um run id diferente do da última observação. | No meio do ciclo, refaz o ciclo uma vez. Avisa "controlador reiniciado às <instante>" só na carga que detectou o reinício.               |
| Incompatível   | O canal fechou sem resposta.                                                                                   | Pede para reiniciar o `factory web` da release atual.                                                                                    |
| Sem observação | Nenhuma resposta boa desde que o Painel subiu.                                                                 | Aviso próprio, sem conteúdo.                                                                                                             |

Uma linha de log no stderr por transição, nunca uma por ciclo: `{"event":"controller","state":"<estado>","at":"<instante ISO>"}`,
com `state` `available`, `unavailable`, `incompatible` ou `restarted`. Indisponível nunca é lista vazia.

### Unidade de serviço e upgrade

`setup --service` grava três unidades, todas com o mesmo hash da raiz, sem iniciar nem habilitar nenhuma e com as mesmas
regras de não sobrescrever (`SERVICE_UNIT_CONFLICT`; texto igual é `preserved`): a do controlador, a de alerta
(`software-factory-alert-<hash>.service`, ver [o alerta](#controlador-parado)) e `software-factory-web-<hash>.service`. Na
saída JSON, a de alerta aparece em `service.alert` e a do Painel em `service.dashboard`; a do controlador, no próprio
`service`. A do Painel roda `<raiz>/factory web` com `Restart=on-failure`, `RestartSec=5`,
`StartLimitIntervalSec=0`, `UMask=0077` e `NoNewPrivileges=yes`, sem `Requires`/`After` para o controlador:

```sh
systemctl --user daemon-reload
systemctl --user start software-factory-web-<hash>.service   # independente da unidade do controlador
```

Na partida, o Painel guarda o SHA-256 de `<raiz>/factory` e o confere a cada carga de página e, sem nenhuma aba aberta, a
cada 10 s. Quando o `upgrade` troca o
lançador (ou ele some), o Painel registra `RELEASE_REPLACED` e sai com exit 75; a unidade o reinicia 5 s depois pela
release nova. O upgrade não ganha passo. Em primeiro plano, inicie o `factory web` de novo.

### Acesso remoto e TLS

A fábrica serve só HTTP; não tem TLS próprio nem lê `X-Forwarded-*`. Para acessar de outra máquina, escolha um arranjo:

1. **Túnel SSH para o loopback (recomendado).** Mantenha `listen.host: 127.0.0.1`; na máquina do navegador,
   `ssh -N -L 8420:127.0.0.1:8420 <conta>@<host>` e abra `http://127.0.0.1:8420/`. O túnel autentica e cifra; sem `auth`, qualquer conta do host alcança o loopback.
2. **Proxy reverso com TLS na mesma máquina.** Escuta em loopback e `auth` ligada; o proxy termina o TLS e encaminha para
   `127.0.0.1:8420`.
3. **VPN.** `listen.host` é o IP da interface da VPN, com `auth` ligada (obrigatória fora do loopback); a cifra é a da rede.

Loopback atrás de um proxy é exposição externa que a fábrica não enxerga: ela vê só conexões de `127.0.0.1`, então não
recusa a partida, não imprime o aviso e o `doctor` não reporta. Ligar `auth` nesse arranjo é responsabilidade do Operador.

### Roteiro de aceite numa instalação real

1. `<raiz>/factory setup --service --json`: `service.dashboard.state` é `created`. Com o controlador parado, iniciar a
   unidade do Painel (ou `<raiz>/factory web`) e abrir `/`: aparece "sem observação".
2. Com o controlador de pé, percorrer as telas de um Trabalho real: principal (`/`), detalhe (`/works/<work>`),
   histórico (`/works/<work>/history`), logs (`/works/<work>/logs`), leitura de uma captura (`/works/<work>/logs/<captura>`),
   Uso do Trabalho (`/works/<work>/usage`), Uso da instalação (`/usage`) e, com Retro registrada, as Retros (`/retros`) e
   o Relatório da Retro (`/retros/<retro>`).
3. Parar o controlador: a tela principal fica esmaecida com o instante do dado; as outras mostram só a faixa. Subir de novo:
   aparece "controlador reiniciado" e depois o conteúdo.
4. Com `auth`: `curl -i http://127.0.0.1:8420/` recebe `401`; `curl -i -u operador http://127.0.0.1:8420/` entra. Com
   `listen.host` fora do loopback e sem `auth`: `factory web` sai com `DASHBOARD_EXPOSED_WITHOUT_AUTH` e o `doctor` bloqueia
   `dashboard:listen`.
5. Com a unidade de pé, mesmo sem nenhuma aba aberta, fazer `upgrade` para outra release: em até 10 s o Painel registra
   `RELEASE_REPLACED`, e
   `journalctl --user -u software-factory-web-<hash>.service` mostra o reinício pela release nova.
6. Com o webhook declarado e as unidades registradas, derrubar o controlador até as quedas esgotarem
   (`StartLimitBurst=5`): a unidade fica `failed` e o canal do webhook mostra a linha com a unidade, o `code` e a `message`
   da última linha JSON do journal. Sem webhook declarado, o mesmo caso deixa a linha JSON do motivo no journal da
   unidade de alerta (`journalctl --user -u software-factory-alert-<hash>.service`).

## Avisos e alertas: quem fica sabendo do quê

A fábrica fala com as pessoas pelo Ticket, e quem acompanha o tracker é notificado por ele: o time é o próprio
Operador ou fala com ele. O único canal próprio da fábrica é o webhook que a instalação declara em
[`alerts.webhookFile`](#webhook-de-alerta), e ele existe para um caso só: o controlador parado, que não publica nada no
Ticket porque quem publica nele é o próprio controlador.

### O que chega pelo Ticket

- **Perguntas.** Um Trabalho que espera uma decisão (inclusive um Tempo limite alcançado ou um orçamento esgotado)
  publica uma Pergunta no Ticket.
- **Avisos.** Um Trabalho que para à espera de uma pessoa, sem nada a responder, publica um Aviso que diz o que aconteceu,
  quem resolve e qual é o ato. Isso inclui todo Bloqueio cujo dono é o Operador: uma recuperação bloqueada por falha da
  instalação (configuração, credencial ou login; `RECOVERY_BLOCKED`) vira um Aviso que diz "the operator of the Software
  Factory installation" e "The operator fixes the installation"; e o Bloqueio `RECOVERY_CESSATION_UNCONFIRMED`, em que o
  host não confirmou que os processos de uma Execução cessaram, vira um Aviso com o mesmo dono e com o ato que o
  destrava: inspecionar o ambiente (`factory show`) e parar o que ainda roda no host; depois reiniciar o controlador
  (`factory run`, ou o serviço), cujo boot observa a cessação de novo e libera o Slot. Sai um Aviso por motivo; na
  cessação não confirmada, o motivo é a evidência que o host deu.
- **O que não vira Aviso.** A Pausa global, que é um ato do próprio Operador, aparece só em `factory status`, `factory
show` e no Painel. O mesmo vale para o que a fábrica resolve sozinha.

### Controlador parado

O controlador parado ou recusando partir **não gera Aviso**: sem ele, nenhum Trabalho avança e ninguém publica nada no
Ticket. O Painel mostra "Controlador indisponível" (ver [Estados do controlador](#estados-do-controlador)) só para quem
abre a página. Por isso o alerta sobre o controlador sai por um canal fora do Ticket: o webhook que a instalação declara,
chamado pelo systemd quando a unidade do controlador fica `failed`.

A unidade do controlador que o `setup --service` grava (`software-factory-<hash>.service`) **reinicia sozinha** depois de
uma queda: `Restart=on-failure` com `RestartSec=5`. Ela também é vigiada: `Type=notify` com `NotifyAccess=all`, o
controlador avisa `READY=1` quando a partida termina e `WATCHDOG=1` ao fim de cada ciclo de polling, e passado
`WatchdogSec` sem um ciclo completo o systemd **mata e reinicia** o controlador. É assim que um controlador vivo que parou
de avançar vira reinício, e não silêncio.

`WatchdogSec` é derivado do intervalo de polling do `config.yaml`: três intervalos, nunca menos de 5 min (o padrão de
60 s dá 5 min). O valor é fixado quando o `setup --service` grava a unidade, e o `setup` nunca sobrescreve uma unidade
existente: mudou o `pollingSeconds`, apague a unidade e rode o `setup --service` de novo, ou ajuste `WatchdogSec` na mão
(`systemctl --user daemon-reload` depois). `TimeoutStartSec` tem o mesmo valor do watchdog, para uma partida lenta (a que
lê o GitHub) não ser morta pelo prazo padrão de 90 s do systemd.

**O que não reinicia.** Uma recusa de partida sai com 2 ou 3, e um segundo controlador sobre a mesma raiz sai com 73:
`RestartPreventExitStatus=2 3 73` manda a unidade direto para **`failed`**, sem laço, e o motivo fica no journal uma vez
só. Uma queda depois da partida sai com 1 e reinicia; com `StartLimitIntervalSec=600` e `StartLimitBurst=5`, cinco
quedas em 10 min terminam em **`failed`** em vez de um laço. A de alerta (`software-factory-alert-<hash>.service`) é
`Type=oneshot`, sem `Restart=` e sem watchdog: roda uma vez por falha e termina. A do Painel
(`software-factory-web-<hash>.service`) tem `Restart=on-failure` com `RestartSec=5` e `StartLimitIntervalSec=0`, sem
laço limitado e sem watchdog.

Quando a unidade entra em **`failed`** — recusa de partida ou reinícios esgotados — o processo saiu com código diferente
de 0:

- recusa de partida: exit 2 (por exemplo `CONFIGURATION_INVALID`, `RELEASE_INVALID`, `STORAGE_MIGRATION_REQUIRED`,
  `CONFIGURATION_UNSUPPORTED`) ou exit 3 (`CONTROLLER_START_FAILED`, `RELEASE_NODE_UNSUPPORTED`); um segundo controlador
  sobre a mesma raiz sai com 73 e `CONTROLLER_ALREADY_RUNNING`;
- queda depois da partida (por exemplo uma falha da autoridade durável): exit 1.

Cada recusa escreve em stderr **uma linha JSON** com pelo menos `code` e `message` (algumas trazem mais campos, como
`checks` ou `errors`). Sob o systemd, stderr vai para o journal:

```sh
systemctl --user status software-factory-<hash>.service   # Active: failed (Result: exit-code)
journalctl --user -u software-factory-<hash>.service -n 20 -o cat
# {"code":"CONFIGURATION_INVALID","errors":[...],"message":"Complete the explicit configuration before starting the controller; storage was not opened."}
```

**O alerta.** Quando a unidade entra em **`failed`**, o `OnFailure=` dela inicia a unidade de alerta
`software-factory-alert-<hash>.service`, que o `setup --service` grava ao lado e que roda
`factory alert software-factory-<hash>.service`. O comando lê do `config.yaml` só `alerts.webhookFile`, de forma
tolerante: o resto do documento pode estar inválido, inclusive ser a causa da recusa. Ele pega do journal da unidade a
última linha JSON com `code` e faz um POST JSON com `text`, `unit`, `code` e `message` no webhook declarado, com timeout
curto; o `text` é a linha que o canal mostra. A linha escolhida é a última com `code`, que é a que encerrou a unidade:
nem toda linha com `code` é recusa (`RUNTIME_INVENTORY_UNKNOWN` avisa que um adapter não pôde ser listado), mas na unidade
que ficou `failed` a última é a que diz o motivo. Sem webhook declarado, com o arquivo ilegível ou com um POST que não
completa, o comando escreve no stderr dele uma linha JSON com o motivo e sai com 0: a unidade de alerta não falha, porque
uma falha ali esconderia a falha que ela relata. A URL do webhook nunca aparece em stdout, em stderr nem no journal.

O webhook é declarado no [`config.yaml`](#webhook-de-alerta), e a unidade de alerta nasce com o `setup --service`, que
também liga o `OnFailure=` na unidade do controlador:

```sh
<raiz>/factory setup --service --json   # grava as unidades; nada é iniciado nem habilitado
systemctl --user daemon-reload
systemctl --user start software-factory-<hash>.service
```

Uma unidade existente nunca é sobrescrita (`SERVICE_UNIT_CONFLICT`); por isso a mudança do webhook não pede um `setup`
novo: o arquivo de credencial é lido a cada alerta. O `factory alert <unidade>` também roda à mão, para conferir o
caminho sem esperar uma falha. Uma instalação que já tinha a unidade do controlador, de uma release anterior a este
`OnFailure=`, só ganha a ligação depois de apagar essa unidade e rodar o `setup --service` de novo: a unidade preservada
fica como estava, e o `setup` nunca a reescreve.

**A recusa do próprio Node.** O alerta vale também quando o motivo é o Node: fora da faixa que a release declara nenhum
comando dela roda, mas o `factory alert` é a segunda exceção do portão, ao lado do `doctor`, e publica no webhook a linha
que a unidade deixou no journal (`RELEASE_NODE_UNSUPPORTED`, com a versão encontrada e a faixa exigida). Sem um webhook
legível, o motivo da falha não sai da instalação: o `factory alert` escreve no journal da unidade de alerta, em uma linha
JSON, por que não alertou.

A receita manual que a unidade de alerta substitui é a do `OnFailure=` escrito à mão. Uma ferramenta de observabilidade
que o Operador já use continua valendo, e não é preciso abandoná-la: ler o estado `failed` da unidade
(`systemctl --user is-failed software-factory-<hash>.service`) ou procurar as linhas JSON com `code` no journal
(`journalctl --user -u software-factory-<hash>.service -n 20 -o cat`) chega ao mesmo motivo por um canal que não depende
desta release.

**O que não é falha.** `systemctl --user stop` manda `SIGTERM` (`KillSignal=SIGTERM`, `KillMode=mixed`) ao
`factory run`, que repassa a parada ao controlador. A parada administrativa espera a cessação confirmada de tudo o que
ele começou; confirmada, o controlador sai com 0, `Restart=on-failure` não reinicia um exit 0 e a unidade fica
**`inactive`**, sem disparar `OnFailure=` e sem o watchdog no meio. A unidade fica `failed` numa parada intencional só
quando a cessação não se confirma (exit 1) ou quando a parada passa de `TimeoutStopSec=120` e o systemd mata o resto
com `SIGKILL`; nenhum dos dois reinicia, porque o `systemctl stop` é uma parada pedida e `Restart=` não vale para ela.
Nesses casos o alerta é legítimo, e o próximo boot reconcilia o que ficou.

### Execução longa

O [Tempo limite](../GLOSSARY.md) vale **4 h (14400 s) por Execução** quando o repositório não declara outro valor:
`repositories[].timeoutSeconds` é opcional, e sem ele a Execução roda sob esse padrão (ver
[`config.yaml`](#configyaml)). Uma Execução que se arrasta deixa de ocupar um Slot em silêncio, e o valor efetivo
aparece na configuração da Execução (`factory show`). Um repositório pode declarar outro valor de propósito:

```yaml
repositories:
  - repository: dono/repo
    timeoutSeconds: 7200 # 2 h por Execução
```

Uma Execução que passa do Tempo limite é interrompida e ganha o Bloqueio `EXECUTION_TIMEOUT`, do desenvolvedor; a
fábrica pergunta no Ticket se tenta de novo numa Execução nova, com relógio novo (`continue`), ou encerra o Trabalho
(`end`). O time fica sabendo pelo tracker. Nada é repetido sozinho.

## Diagnóstico autenticado pelo proprietário

Com o controlador disponível, `factory doctor --authenticated --root <raiz>
--json` verifica acesso operacional pela App configurada. A CLI não lê a chave,
abre SQLite ou usa identidade pessoal; sem proprietário retorna
`CONTROLLER_UNAVAILABLE` (exit 3). Saída `access` contém resultados separados de
tracker/repositório com origem, instante, identidade, completude, limitações,
metadados de concessão sem segredo, causa/ação e espera de rate limit quando
pertinente. Resultado bloqueado retorna exit 3; observações bem-sucedidas retornam
0, **sem qualificar escrita não exercida, runtime ou barreiras de merge/CI**.
Com fontes Jira, `jiraResults` traz o diagnóstico da conta Jira de cada fonte
(ver [Jira Cloud como origem de Tickets](jira-installation.md#3-conferir-o-acesso)); resultado Jira
bloqueado também retorna exit 3.
Num repositório com `stackedPullRequests: true`, o diagnóstico consulta a API de stacks do GitHub; se ela
responde 404 (GitHub Enterprise Server, ou stacks não oferecidas), o resultado do repositório traz em
`warnings` que nada vai empilhar ali e que os Trabalhos esperam o merge como antes. O aviso não muda o exit.
Com stacks oferecidas, um Trabalho cuja Dependência pendente é um Trabalho da fábrica no mesmo repositório,
com PR Pronto para revisão humana, começa sobre a branch desse PR e abre o seu PR com base nela; a fábrica junta
os dois PRs numa stack nativa (o App usa `pull_requests: write`, que já tem). Empilhar não satisfaz a Dependência: ela só é satisfeita quando está Done e o ciclo dela terminou ([ADR 0011](adr/0011-dependency-satisfied-when-done.md)).
Com várias Dependências pendentes na mesma pilha, ele começa sobre a mais alta, que precisa estar Pronta; em pilhas
diferentes ou fora de pilha, ele espera. Irmãos sobre a mesma Dependência começam em paralelo e entram na stack pelo
topo, na ordem de publicação: quando o topo é PR de outro Trabalho da fábrica, ela troca a base do PR para a branch do
topo (um PATCH do PR), rebaseia o Trabalho sobre o head do topo com o Reparo abaixo e então o junta à stack. A Base
registrada, e mostrada no Painel, passa a ser esse Trabalho logo abaixo. Um rebase limpo, com o mesmo patch
(`git patch-id --stable` da captura), não gera nova rodada dos Revisores.
Depois do merge da Base, o GitHub troca a base do PR empilhado para o tronco e o rebaseia. A fábrica adota esse
novo head sem nova rodada dos Revisores quando confirma o evento `automatic_base_change_succeeded` antes do push,
o novo head sobre o commit de merge da Base e o mesmo patch; faltando um sinal, a mudança segue tratada como de uma pessoa.
**De onde vem o commit de merge.** A versão da API REST que a fábrica usa (`2026-03-10`) não traz mais `merge_commit_sha`
na resposta do PR mergeado. Quando o PR está mergeado e a resposta não traz o campo, a fábrica lê os eventos da issue do PR
(`GET /repos/{repo}/issues/{n}/events`, que a permissão de leitura da entrega já cobre) e grava o `commit_id` do último evento
`merged`, registrando a origem junto ao commit (o PR, o evento `merged` ou não lido, com o motivo). Uma entrega em que o
commit não pôde ser lido continua registrada como Entregue, com o motivo.
**O merge da pilha inteira.** O GitHub leva os commits ao tronco e deixa cada PR na base que ele tinha, então a base
sozinha não prova que o conteúdo chegou ao tronco. Para um PR empilhado mergeado cuja base é a branch da Base, a fábrica
compara o tronco com o commit de merge (`compare`, leitura de conteúdo, na mesma leitura da entrega) e só o entrega
quando o tronco alcança esse commit. Um merge que não chega ao tronco continua não sendo entrega, e uma comparação que
não conclui não entrega nem recusa: o Work fica em `merge-unconfirmed`, sem Cancelamento pelo Ticket fechado e sem
aparecer como Pronto para revisão humana, e a leitura seguinte decide.
**Enquanto o commit de uma Base entregue não é conhecido**, a fábrica não pede publicação nem ativação contra a branch dessa
Base: ela espera com o código `BASE_MERGE_COMMIT_UNREAD` no `status` do Trabalho empilhado, com o próximo passo, sem
Pergunta, sem Aviso e sem `PUBLICATION_BLOCKED`, e lê de novo a entrega a cada passagem. A entrega é completada sob demanda,
quando um Trabalho empilhado aberto depende dela: se a leitura trouxer o commit, ele é gravado na entrega da Base, com a
origem, e o evento `delivery-merge-completed` no histórico dela. A espera termina sozinha na leitura que traz o commit, e aí
seguem as regras de hoje — Reparo `BASE_MERGED`, `publication-base-delivered`, retarget e adoção do rebase. Uma entrega
antiga da qual nenhum Trabalho empilhado aberto depende não é relida, e o contrato do CodeRepository não ganhou operação nova.
Quando um conflito com o tronco impede o rebase, o GitHub só troca a base do PR para o tronco e o head não muda. Com a Base
entregue, o commit de merge da Base, o PR aberto com base no tronco, `automatic_base_change_succeeded` sem
`base_ref_changed` depois dele e o head igual ao registrado, o Trabalho sai da pilha: a publicação passa a apontar para o
tronco (`CHECKS_BASE_NOT_WORK_BASE` deixa de valer) e a fábrica abre o Reparo `BASE_MERGED` descrito abaixo, com
`git rebase --onto <commit de merge da Base> <head da Base no merge>`. O Builder resolve o conflito e a publicação atualiza
o mesmo PR, que termina sem conflito contra o tronco, sem intervenção do operador. Um `REPAIR_EVENT_ALREADY_TREATED` de um
conflito antigo contra a branch da Base não segura esse Reparo, porque o alvo mudou. Com `base_ref_changed` depois do evento
automático, a mudança segue tratada como de uma pessoa.
Uma Execução do Trabalho empilhado em curso durante o merge da Base não é interrompida e pode fazer push no PR sobre a
branch antiga da Base, antes ou depois da troca de base do GitHub. Com a Base entregue, o commit de merge da Base, o PR aberto
com base no tronco, `automatic_base_change_succeeded` sem `base_ref_changed` depois dele, o head reconhecido como da fábrica
pela regra da Descoberta e o head mergeado da Base contido nele, esse push também é adotado, e o Reparo `BASE_MERGED` leva os
commits do Trabalho para o commit de merge, como no retarget sem rebase. Um head da fábrica sem o head mergeado da Base é
recusado com `NEW_HEAD_WITHOUT_BASE_HEAD`. Toda adoção recusada grava o evento `publication-base-merge-refused` no history do
Trabalho, com os códigos dos motivos, só quando eles mudam desde a última recusa. Um Trabalho já parado em
`BASE_TARGET_CHANGED` assim é relido a cada ciclo e sai sozinho quando a adoção passa, sem migração.
Os Trabalhos acima seguem pelo Reparo de atualização sobre o head da Base, descrito mais abaixo, quando este volta a ficar Pronto.
Depois do merge da Base, o Trabalho empilhado não espera o Done dela, com ou sem PR: a entrega da Base o libera sem
satisfazer a Dependência ([ADR 0020](adr/0020-base-delivery-releases-stacked-work-without-satisfying-dependency.md)).
Ela continua pendente em `status` e no Painel, com o próximo passo de mover o Ticket para Done, mas não segura mais os
Reparos dele. Uma Dependência pendente fora da pilha continua segurando, e um Trabalho que ainda não começou espera o Done.
Se a Base é mergeada antes de o PR do Trabalho empilhado existir, o Trabalho sai da pilha e é publicado sobre o tronco,
sem Pergunta, sem Aviso e sem `PUBLICATION_BLOCKED`. Uma Execução em curso sobre a branch da Base termina normalmente,
mas a fábrica não pede PR contra essa branch. Se o Trabalho já tem commits, ela abre um Reparo `BASE_MERGED`: o Builder
rebaseia com `git rebase --onto <commit de merge da Base> <base revisada>`, sempre por rebase, qualquer que seja `repairUpdate`.
Só os commits do próprio Trabalho são reaplicados, inclusive os humanos, seja qual for o método de merge da Base
(rebase-merge, squash ou merge commit). Esse Reparo não gasta o orçamento de correções. Com o mesmo patch
(`git patch-id --stable`), ele não gera nova rodada dos Revisores; se um conflito mudou o patch, a rodada é normal.
Depois o PR é aberto contra o tronco por uma publicação normal. Se o Trabalho só tem trabalho preservado na sua branch
(WIP ou checkpoint de uma Execução que falhou ou perguntou, sem publicação verificada), a própria Recuperação ou retomada
leva o mesmo rebase: o Builder recebe o `git rebase --onto` sobre o commit de merge da Base, que passa a ser a base de
revisão, e uma branch que já está sobre ele fica como está. Isso conta só como a Recuperação que já é, nunca no orçamento
de correções, e fica no histórico (`trunk-move`). Sem commit nenhum, não há Reparo: a próxima Execução,
uma Recuperação inclusive, parte do tronco. O histórico do Trabalho registra a troca (`stack-left`), e o Painel deixa de
mostrá-lo sobre a Base.
Se o merge da Base acontece durante a ativação de publicação, pedida antes de a fábrica saber dele, e a tentativa termina
sem PR porque a branch da Base já foi apagada, o Trabalho não fica em `PUBLICATION_BLOCKED`: segue para o mesmo Reparo
`BASE_MERGED`, e a tentativa fica no histórico (`publication-base-delivered`). Isso só vale com a Base entregue, a branch
do Trabalho no head verificado ou ausente e nenhuma outra ref alterada além do tronco no commit de merge da Base e da
branch da Base apagada; qualquer outro sinal mantém o bloqueio. Um PR já criado contra a branch da Base antes do merge
segue pela adoção do rebase do GitHub.
O merge do PR de cima pela stack entrega de uma vez todos os Trabalhos abaixo dele.
Quando a Base volta a ficar Pronta com um head que não é ascendente do Trabalho empilhado (o GitHub recusa o merge
com "Stack needs to be rebased" e não sinaliza isso no PR), a fábrica compara os dois heads (`compare`, leitura de
conteúdo) e abre um Reparo que atualiza a branch sobre o head da Base, por rebase, qualquer que seja `repairUpdate` (por merge quando a branch tem um commit humano). Esse Reparo
não gasta o orçamento de correções. Commits da Base enquanto ela não está Pronta não disparam nada; numa pilha alta o
rebase sobe um nível de cada vez.
Numa stack nativa, o GitHub calcula o conflito do PR de cima contra o tronco: quando o tronco anda, o PR do Trabalho
empilhado fica `CONFLICTING` mesmo que a branch dele já contenha o head da Base. Se o PR conflita e o head dele contém o
head atual da Base aberta (a mesma leitura `compare`, feita também com a Base fora de Pronta), o conflito é só com o
tronco e é classificado pelo fato da Base no head atual dela: a avaliação de checks mais recente da Base, no head do PR
dela, com conflito `none` (limpa) ou `conflict` (em conflito); qualquer outro caso é desconhecido. Em nenhum dos três
casos a fábrica abre Reparo `MERGE_CONFLICT` no Trabalho de cima contra a branch da Base. Não é um Bloqueio: um Reparo de
check ou de review continua admitido, sem o conflito.
Herdado o conflito, porque a Base está em conflito no head atual dela, inclusive quando ela própria está em
`STACK_TRUNK_CONFLICT`: a fábrica não gasta correção e espera o merge da Base. O `show` (`stack.trunkConflict`) e o
Painel mostram o estado `STACK_TRUNK_CONFLICT`, com a explicação de que a fábrica resolve o conflito depois do merge da
Base. Um Aviso no PR do Trabalho (também para Cards do Jira) explica o mesmo a quem revisa, uma vez por Base; se o
estado some antes do envio, o Aviso é retirado.
Próprio o conflito, porque a avaliação da Base no head atual confirma que ela não tem conflito: o `show` e o Painel
mostram o estado `STACK_OWN_TRUNK_CONFLICT`, com o `nextStep`, e um Aviso sai no PR do Trabalho, uma vez por head do PR,
sem ato de ninguém. O conflito conta como `MERGE_CONFLICT` na Prontidão: o Trabalho não fica Pronto e o PR não sai de
rascunho por isso. O `nextStep` e o Aviso nomeiam a branch do fundo e dizem que a fábrica a atualiza com o tronco e repara
em cascata; se a Base for mergeada antes, o Reparo `BASE_MERGED` resolve o conflito como hoje.
Com o conflito próprio, a fábrica abre no fundo da pilha, o Trabalho cujo PR aponta para o tronco, o Reparo
`STACK_TRUNK_UPDATE_REQUIRED`, isento do orçamento de correções como os outros movimentos da pilha: ele rebaseia o fundo
sobre a ponta do tronco lida nos checks do fundo, e a cascata `BASE_UPDATE_REQUIRED` leva o tronco nível por nível até o
Trabalho de cima, cujo rebase resolve o conflito. O Reparo só dispara quando o Trabalho de cima está em
`STACK_OWN_TRUNK_CONFLICT`, todos os Trabalhos abaixo dele até o fundo estão Prontos e assentados (sem correção, sem
entrada pendente na fila, sem Execução ativa), o head do fundo não contém a ponta do tronco e esse head do Trabalho de
cima ainda não disparou uma atualização; o fundo atualizado sobre o tronco dispara o `BASE_UPDATE_REQUIRED` no Trabalho
logo acima, e assim por diante.
Desconhecida a mesclabilidade da Base no head atual, a Prontidão do Trabalho de cima fica `MERGEABILITY_UNKNOWN` e
nenhum Reparo começa.
Um conflito que não é só com o tronco abre o Reparo `MERGE_CONFLICT` contra a Base: as regras e os checks obrigatórios
continuam lidos do tronco, mas a ponta gravada no Reparo é a da branch da Base. O Builder rebaseia sobre ela e os Revisores
revisam contra ela, sem ver os commits da pilha como se fossem do Ticket. Um Reparo de conflito ou de regra strict retomado
depois de uma Pergunta respondida relê o PR e vai para a ponta atual da base, com os conflitos adiados enquanto a Pergunta
esperava: só ela precisa seguir ancestral da base buscada, só ela aparece na evidência mostrada ao Builder, e a revisão usa essa
mesma ponta. Se o PR não puder ser lido, a retomada espera o ciclo seguinte.
O conflito herdado não conta na Prontidão: com o resto atendido, o Trabalho fica Pronto para revisão humana, e o próprio
GitHub continua barrando o merge do PR enquanto o conflito existir. Assim, ele serve de Base para quem empilha acima, e
quando fica Pronto num head que o Trabalho de cima não contém, este recebe o Reparo `BASE_UPDATE_REQUIRED` de sempre.
Um Trabalho que tinha parado em `REPAIR_EVENT_ALREADY_TREATED` por esse conflito é reclassificado na avaliação seguinte,
e um Trabalho hoje Pronto em `STACK_TRUNK_CONFLICT` com a Base limpa passa a `STACK_OWN_TRUNK_CONFLICT` na próxima
avaliação, sem migração.
O estado do conflito some quando o PR deixa de conflitar, quando o head da Base muda ou quando a Base é entregue. Sem a
leitura da ancestralidade, ou com a Base num head que o Trabalho não contém, o conflito segue para o Reparo
`MERGE_CONFLICT` de sempre. Se a própria Base conflita com o tronco, ela recebe o seu `MERGE_CONFLICT`, e o Trabalho de
cima segue pelo rebase sobre o novo head dela, acima.
Cards do Jira seguem as mesmas regras: um Card ligado por "is blocked by" e fora de Done é Dependência, e conta como
Trabalho da fábrica quando tem um Trabalho dela no mesmo repositório de destino. Um Card cujas Dependências pendentes são
todas assim, com a Base Pronta, é admitido já empilhado; nos demais casos ele espera, sem Trabalho, como antes. O Painel nomeia a Base pela chave
do Card.
Um PR da pilha fechado sem merge, ou um Trabalho dela cancelado, para todos os Trabalhos acima dele, inclusive os que só
estavam acima pela linearização: cada um recebe o Bloqueio `STACK_STOPPED` do desenvolvedor e um Aviso no Ticket, e
nenhuma Execução nova começa. Reabrir o PR retoma a pilha inteira; um novo ciclo do Trabalho cancelado não a religa.
A cada passada, a fábrica lê a stack de cada Trabalho que já entrou nela (um GET da API de stacks): fora dela, porque
uma pessoa a desfez, o Trabalho para do mesmo jeito até alguém refazer a stack no GitHub; a fábrica nunca a refaz. O
join recusado por uma stack arrumada por uma pessoa (topo com PR de pessoa, Base fora da stack, PR em outra stack)
também para o Trabalho até a stack ser arrumada. Em todas essas paradas, tirar a label de admissão cancela o Trabalho.
Um Trabalho de Card do Jira para do mesmo jeito: o Aviso sai como comentário no Card, e tirar a label do Card o cancela.
Quando a branch da Base de um Trabalho empilhado some de `origin`, a fábrica lê o PR da Base antes da Execução. Com o
PR mergeado no GitHub (merge, squash ou rebase), a entrega da Base tira o Trabalho da pilha e ele começa sobre o tronco.
Sem merge, a Execução é solta sem consumir orçamento e o Trabalho recebe o Bloqueio `ORIGIN_BASE_ABSENT` do
desenvolvedor, com um Aviso no Ticket que nomeia a branch e as saídas: trocar a Dependency para outra Base, removê-la ou
fechar o Ticket da Base como concluído (o Trabalho começa sobre o tronco), tirar a label de admissão ou recriar a
branch. A cada passada a fábrica relê a branch: o Bloqueio sai quando ela volta ou quando o Trabalho passa a começar
sobre outra branch. Uma leitura de `origin` ou do PR da Base que não conclui só solta a Execução, sem Bloqueio.
Sem `--authenticated`, o doctor conserva o comportamento offline acima.

Esse caminho lê a chave protegida e emite concessões somente no controlador;
usá-lo com recursos reais requer autorização e configuração explícitas.
A implementação foi validada apenas com fronteira gh/GitHub substituída por
fixture local e segredos sintéticos; o aceite real permanece bloqueado.
