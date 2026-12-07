# O que as credenciais de tracker da fábrica alcançam e como leem um Ticket arbitrário

Pesquisa da #623 (mapa #620). Código lido em `main` em 2026-12-07; documentação consultada via HTTP na mesma data.

## Resposta curta

- **GitHub:** o alcance real é *por repositório configurado*, não por instalação. O Host só emite token de instalação
  com `repositories: [<um repositório>]`, e só para repositórios listados em `repositories` (executáveis) ou
  `dependencyRepositories` (só leitura), cada um com o seu `installationId`. A sessão recusa qualquer endpoint fora
  daquele repositório. Hoje não há como ler uma issue de um repositório não configurado, nem público. Um repositório
  privado de outra organização só é alcançável se a App estiver instalada lá (o que exige App pública) e o repositório
  for configurado com aquele `installationId`. Chamadas: `GET /repos/{o}/{r}/issues/{n}` e
  `GET /repos/{o}/{r}/issues/{n}/comments`, ambas com `issues: read`. Limite: 5.000 req/h por instalação (até 12.500,
  ou 15.000 no GHEC), compartilhado com todo o polling daquela instalação.
- **Jira:** o alcance real é *o site inteiro, do jeito que a conta o enxerga*. O token de API age como a conta: lê
  qualquer Card de qualquer projeto do site onde a conta tenha *Browse projects* (e a permissão do nível de segurança,
  quando houver). As leituras do Host (`readTicketContent`, `listComments`) já são filtradas só por `siteId`, não por
  projeto, então já leem um Card de um projeto fora das Ticket sources, desde que se tenha o `issueId`. Outro site
  exige outra conta, e hoje não é alcançável.
- **Visibilidade:** no GitHub a issue não tem visibilidade própria: vale a do repositório (`private`/`visibility`
  de `GET /repos/{o}/{r}`). No Jira há três sinais na resposta: `fields.security` (nível de segurança do Card, se
  pedido), `comment.visibility` (grupo ou papel) e `comment.jsdPublic` (comentário interno do JSM). A audiência do
  projeto (se é aberto a todo o site ou anônimo) **não** aparece na resposta do Card.

## GitHub

### Como o Host emite e limita o token

- Cada propósito tem um teto fixo de permissões; os de leitura de issue são `tracker-read`, `dependency-read` e
  `association-read`, todos `{ metadata: read, issues: read }` (`src/platform/github/index.ts:39-49`).
- Antes de emitir, o Host confere `GET /app`, `GET /app/installations/{id}` e exige que a conta da instalação seja
  o dono do repositório pedido (`installation.data.account.login === owner`), senão `INSTALLATION_IDENTITY_MISMATCH`
  (`src/platform/github/index.ts:677-688`).
- O token é emitido para **um** repositório: `appRequest('issue', { repositories: [name], permissions: required })`
  (`src/platform/github/index.ts:704`).
- A sessão só aceita `/repos/{escopo}`, `/repos/{escopo}/...`, `/repositories/{id}/...` e o usuário bot da App;
  qualquer outro endpoint é `CREDENTIAL_SCOPE_MISMATCH` (`src/platform/github/index.ts:707-716`).
- Os escopos vêm da configuração: `repositories[].installationId` (`src/entrypoints/configuration-schema.ts:111`) e
  `dependencyRepositories[]` com `{ repository, installationId }`, "readable ONLY for native dependency reads"
  (`src/entrypoints/configuration-schema.ts:130-134`). Um repositório é um ou outro, nunca os dois (`:140-144`).

Fonte primária: o token de instalação "cannot be granted access to repositories that the installation was not granted
access to" e, sem `repositories`, vale para todos os repositórios da instalação; expira em 1 hora
([Create an installation access token](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app);
[Authenticating as an installation](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)).

### Alcance, caso a caso

| Repositório da issue citada | Alcance hoje | O que falta |
|---|---|---|
| Ticket source / executável | Sim, `tracker-read` | Nada para ler; só a ferramenta |
| `dependencyRepositories` | Sim, `dependency-read` (já lê a issue inteira, `src/issue-tracker/index.ts:199-204`) | Ler comentários lá: hoje `comments` só usa o escopo executável (`src/issue-tracker/index.ts:267-268, 279-296`) |
| Coberto pela instalação, mas não configurado | Não: `REPOSITORY_NOT_CONFIGURED` / `DEPENDENCY_REPOSITORY_NOT_CONFIGURED` (`src/issue-tracker/index.ts:178-183, 269-277`) | Configurar o repositório (ex.: em `dependencyRepositories`) ou mudar a regra "só lê o que está configurado" |
| Público, fora da instalação | Não: a sessão recusa o endpoint, e não há token para aquele dono | Um caminho novo. A documentação diz que `Get an issue` "can be used without authentication or the aforementioned permissions if only public resources are requested" ([Get an issue](https://docs.github.com/en/rest/issues/issues#get-an-issue)). **Não verificado:** se um token emitido com `repositories: [x]` lê um repositório público de outra conta; a doc não diz. Sem autenticação, o limite é 60 req/h por IP ([rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)) |
| Privado de outra organização | Só se a App estiver instalada naquela organização com o repositório selecionado, e o repositório configurado com aquele `installationId` | App privada "can only be installed on the account that owns the app" ([Making a GitHub App public or private](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private)). Sem App pública, privado de outra conta é inalcançável |

### Chamadas

- Título e corpo: `GET /repos/{owner}/{repo}/issues/{issue_number}`, permissão "Issues" (read). Devolve `301` se a
  issue foi transferida, `404` se não existe **ou** se foi transferida/apagada para onde o token não lê, `410` se foi
  apagada onde ele lê ([Get an issue](https://docs.github.com/en/rest/issues/issues#get-an-issue)). O endpoint também
  devolve pull requests (campo `pull_request`).
- Comentários: `GET /repos/{owner}/{repo}/issues/{issue_number}/comments`, ordem crescente de ID, paginação por
  `Link` ([List issue comments](https://docs.github.com/en/rest/issues/comments#list-issue-comments)). O Host já
  pagina com `per_page=100` e corta em 10 páginas como falha, nunca truncando (`src/issue-tracker/index.ts:56`,
  `:279-296`; `src/platform/github/index.ts:719-750`).
- Leitura atual do próprio Ticket: `readTicketText` (`src/issue-tracker/index.ts:562-578`) e `readTicketComments`
  (`src/issue-tracker/index.ts:346`), compostas em `githubTicket` (`src/control/durable/triage-ticket.ts:48-55`).
  Ambas exigem um `GitHubTicketRef` com `repositoryId` e `issueId` já conhecidos e conferem que a resposta bate
  (`src/issue-tracker/index.ts:566`). Para ler por referência `owner/repo#n`, falta um passo que resolva a
  referência sem esses IDs (como `readTicket` faz em `src/issue-tracker/index.ts:581-596`).

### Limite de taxa

- Instalação: mínimo 5.000 req/h; +50/h por repositório acima de 20 e por usuário acima de 20, teto 12.500; 15.000
  em organização GHEC. Secundários: 100 concorrentes, 900 pontos/min por endpoint REST
  ([rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).
- O limite é **por instalação**, então leituras do Triador dividem a cota com o polling, o Builder e o resto. O Host
  já guarda uma janela por `installationId` e respeita `403/429` com `Retry-After` ou `x-ratelimit-remaining: 0`
  (`src/platform/github/index.ts:331-334`; `src/platform/github/responses.ts:61-65`) e usa `ETag`/`304`, que não
  conta na cota (`src/platform/github/index.ts:341-344`).

### Visibilidade

- Issue não tem visibilidade própria nem comentário restrito: quem lê o repositório lê tudo.
- `GET /repos/{o}/{r}` devolve `private` (boolean) e `visibility` ([Get a repository](https://docs.github.com/en/rest/repos/repos#get-a-repository));
  é um endpoint que a sessão já permite (`/repos/{escopo}`). O objeto `repository` dentro da issue não é obrigatório
  no schema, então a fonte confiável é `GET /repos`.
- Hoje `repositorySchema` não lê `private` nem `visibility` (`src/platform/github/responses.ts:8`).

## Jira

### Como o Host monta a credencial

- Uma conta por site: `url`, `email`, `tokenFile`, e a regra "A siteId names one origin and one account"
  (`src/entrypoints/configuration-schema.ts:175-184, 219-224`). Autenticação básica com o token de API: a conta é a
  identidade, não há escopo de token por projeto.
- `read(siteId, request)` só confere que o site está configurado (`site()` em `src/issue-tracker/jira.ts:311`;
  `read` em `:343-350`). O transporte só aceita caminhos `/rest/api/3/...` do próprio site
  (`src/issue-tracker/jira-http.ts:132-139`). **Não há filtro por projeto** nas leituras.
- O diagnóstico confere *Browse projects*, *Add comments* e *Link issues* **só no projeto configurado**
  (`/rest/api/3/mypermissions?projectId=…`, `src/issue-tracker/jira.ts:240-245, 352-372`), e o guia pede essas
  permissões "no projeto configurado" (`docs/jira-installation.md:14-16`). Nada limita o que a conta lê em outros
  projetos: isso é a configuração do Jira, fora da fábrica.

### Alcance

- `GET /rest/api/3/issue/{issueIdOrKey}` exige *Browse projects* no projeto do Card e, se houver nível de segurança,
  a permissão de vê-lo; sem permissão, `404` igual ao de inexistente
  ([Get issue](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-get)).
  Aceita ID ou chave; uma chave antiga de Card movido é resolvida e a resposta traz a chave atual.
- Consequência: a conta configurada lê **todo projeto do site em que tiver *Browse projects***, dentro ou fora das
  Ticket sources. Para o operador, o alcance de leitura é o da conta no site, não o do projeto. Outro site Atlassian
  só com outra fonte configurada para ele.
- Comentários com visibilidade restrita: `GET .../comment` "Comments are included in the response where the user
  has … [and] if the comment has visibility restrictions, belongs to the group or has the role"
  ([Get comments](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/#api-rest-api-3-issue-issueidorkey-comment-get)).
  A conta não recebe os que não pode ver, sem marcador de ausência; recebe, marcados com `visibility`, os que pode.

### Chamadas

- Resumo e descrição: `GET /rest/api/3/issue/{id}?fields=summary,description` (`readTicketContent`,
  `src/issue-tracker/jira.ts:547-575`). Descrição em ADF, projetada em texto.
- Comentários: `GET /rest/api/3/issue/{id}/comment?startAt&maxResults=100&orderBy=created`, até 50 páginas
  (`listComments`, `src/issue-tracker/jira.ts:148, 644-…`).
- As duas já leem um Card de qualquer projeto do site. O que falta: aceitar a **chave** (`PROJ-123`). Hoje a entrada
  é `JiraTicketRef` com `issueId` e a resposta é recusada se `id !== issueId` (`src/issue-tracker/jira.ts:555`).
  O caminho do transporte aceita chave (`[A-Za-z0-9._~%-]`, `src/issue-tracker/jira-http.ts:134`), e a API resolve
  chave; basta um passo que leia pela chave e adote o `id` devolvido.

### Limite de taxa

- Tráfego por token de API não entra nos novos limites por pontos (desde 2026-03-02, só para apps Forge, Connect e
  OAuth); segue os limites de rajada: GET 100 req/s por endpoint, `429` com `Retry-After`
  ([Rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/)). O transporte já trata `429`
  e `Retry-After` (`src/issue-tracker/jira-http.ts:86, 163-172`).

### Visibilidade

- **Nível de segurança do Card:** pedir `fields=security` devolve `SecurityLevel` (`id`, `name`, `description`) quando
  há um; ausente, o Card segue só a permissão do projeto (schema `SecurityLevel` do
  [OpenAPI v3](https://dac-static.atlassian.com/cloud/jira/platform/swagger-v3.v3.json)). Hoje não é pedido.
- **Comentário restrito:** `visibility: { type: group|role, value, identifier }`. O Host já lê e marca
  `restricted` (`src/issue-tracker/jira.ts:134, 288-297`) e o Triador não recebe o texto deles
  (`src/control/durable/triage-ticket.ts:97-104`).
- **Comentário interno do JSM:** `jsdPublic: false` (read-only no schema `Comment`) indica comentário que o cliente do
  Service Management não vê. **O Host não lê esse campo**: num projeto JSM, uma nota interna chega como comentário
  comum, sem `restricted`. Não verificado ao vivo.
- **Audiência do projeto:** a resposta do Card não diz se o projeto é aberto a todo o site, a um grupo ou anônimo.
  Descobrir isso exige ler o esquema de permissões, o que pede administração. A fábrica sabe "esta conta vê", não
  "quem mais vê".

## Implicações para os tickets seguintes

- **#624 (contrato):** a entrada pode ser `owner/repo#n`/URL no GitHub e chave no Jira; o "fora do alcance" tem
  formas diferentes: no GitHub é decidido **antes** da chamada (repositório não configurado), no Jira só a resposta
  diz (`404` sem distinção entre inexistente e proibido). A saída precisa carregar a visibilidade: `private`/
  `visibility` do repositório; `security`, e por comentário `restricted`/`jsdPublic`, no Jira.
- **#625 (vazamento):** a premissa "repositório fora da fábrica" vale no Jira (projetos fora das fontes já são
  legíveis), mas no GitHub hoje só existe se o operador configurar o repositório. O `jsdPublic` é um caso de
  vazamento não coberto pelo `restricted` atual.
- **Decisão do mapa "tudo o que as credenciais alcançarem":** no GitHub, isso é igual a "o que está configurado"
  enquanto a sessão travar em um repositório por token; ampliar exige mudar `allowed`/emissão ou exigir
  `dependencyRepositories`.

## Não verificado

- Se um token de instalação com `repositories: [x]` lê issues de repositório público de outra conta.
- Se `jsdPublic` vem em toda resposta de `GET .../comment` em projetos JSM.
