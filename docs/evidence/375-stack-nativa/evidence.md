# Prova #375: stack nativa do GitHub

Rubrica: [rubric.json](rubric.json), aprovada em [approval.json](approval.json) antes da execução. Execução em 2026-12-04.

## Perfil

- Repositório descartável privado `Sanmoo/stack-proof-375` (apagado ao fim), conta `Sanmoo`. API REST `X-GitHub-Api-Version: 2022-11-28`, github.com.
- Token de usuário (`gh`, conta `Sanmoo`) para os critérios 2, 3 e 4. Para o critério 1, token de instalação do GitHub App `app-factory-test` (a instalação local das provas), com as permissões `actions:read`, `administration:read`, `checks:read`, `contents:write`, `issues:write`, `metadata:read`, `pull_requests:write`, `statuses:read`. Não foi verificado que é igual ao App de produção de uma instalação.
- Merges pelo endpoint `PUT /pulls/{n}/merge-async` com `merge_method: rebase`, o único método permitido no repositório.

## Desvios da rubrica

- Sem ruleset em `main`: repositório privado em conta gratuita não aceita (HTTP 403, "Upgrade to GitHub Pro"). Ficou só a configuração do repositório de aceitar apenas rebase-merge.
- Sem captura de webhooks; os eventos vêm da timeline da issue. Os campos de `automatic_base_change_succeeded` e do push foram lidos pela API, não pelo payload de webhook.
- Stacks de dois PRs, sem conflito.

## Resultado por critério

| Critério | Resultado |
| --- | --- |
| `app-permission` | aprovado |
| `auto-rebase-push` | aprovado (observação feita) |
| `lower-merge-nonlinear` | aprovado (observação feita) |
| `lifecycle-extras` | aprovado (observação feita) |

### `app-permission`

Com o token de instalação do App, nas permissões acima: `POST /stacks` com dois PRs abertos pelo próprio App respondeu **201**; `GET /stacks` respondeu **200**; `GET /stacks?pull_request=n` devolveu a stack; o objeto `stack` apareceu no PR (`position`, `size`, `number`, `base.ref`, `base.sha`); `POST /stacks/{n}/unstack` respondeu **204**.

Não foi isolada a permissão mínima: o App tem `contents:write` e `pull_requests:write` juntos. Fica sem prova se um App só com `pull_requests:write` cria stacks.

**Efeito em #273:** a spec se mantém; a fábrica não precisa de permissão nova.

### `auto-rebase-push`

PR de cima de uma stack de dois PRs, depois do merge do de baixo (`merge_method: rebase`):

- timeline do PR de cima, em ordem: `automatic_base_change_succeeded`, `head_ref_force_pushed`. O `actor` dos dois é **a conta que pediu o merge**, não um bot do GitHub.
- `base.ref` do PR de cima passou de `x-a` para `main`; o objeto `stack` ficou com `size: 2`, `position: 2` e `base.sha` igual ao commit novo de `main`.
- commits do PR de cima: o **author** é preservado; o **committer** passou a ser a conta que pediu o merge, a data mudou e `verification.verified` ficou `false`. O novo head tem como **pai** o último commit rebaseado da Base em `main`.
- a stack continuou `open: true`, com o PR de baixo `closed` e `merged_at` preenchido.

Para a fábrica: o push do GitHub não se distingue do de um desenvolvedor pelo ator nem pelo committer. Os sinais que o distinguem são o evento `automatic_base_change_succeeded` antes do `head_ref_force_pushed`, o PR da Base com merge confirmado, o pai do novo head ser o commit de merge da Base e o conteúdo (patch) igual ao anterior.

**Efeito em #273:** a decisão se mantém, mas o reconhecimento do push como esperado não pode olhar o autor do push. Precisa olhar os sinais acima. Ficam dois pontos para a sub-issue que implementar isso: a regra `unexpectedRefChanges` e a estratégia de atualização de base (`updateStrategy`, que escolhe rebase só quando todos os commits são da fábrica) precisam decidir pelo **author**, já que o committer passa a ser o desenvolvedor.

### `lower-merge-nonlinear`

PR de baixo com um commit novo depois de a stack ser criada:

- o PR de baixo **teve merge sozinho** (`merge-async` → `merged`).
- na stack de outro par, o merge do PR **de cima** falhou: `Stack needs to be rebased: PR #5's branch is not a linear descendant of PR #4's branch.`
- `mergeable`, `mergeable_state` e `rebaseable` dos PRs ficaram `null`/`unknown` ou `true`/`clean`; o objeto da stack não tem campo sobre isso. A API só revela o problema na hora do merge.
- depois de `git rebase` do PR de cima sobre a Base e `push --force-with-lease`, o merge do de cima **levou os dois PRs** numa operação (`stack.open: false`; commits na ordem Base e depois o de cima). Não foi encontrado endpoint de API para rebasear a stack.
- `PUT /pulls/{n}/merge` (síncrono) é recusado para PR de stack (403, "Merging stacked PRs via this endpoint is not supported"). Só `merge-async` serve.

**Efeito em #273:** a decisão do Reparo de rebase se mantém e ganha motivo: sem o rebase da fábrica, o merge do PR de cima falha. Como a API não sinaliza, a fábrica precisa detectar sozinha que o head da Base mudou e o PR de cima deixou de ser descendente linear dela. O dublê do GitHub da suíte precisa expor só `merge-async`.

### `lifecycle-extras`

- PR de baixo fechado sem merge: a stack continua `open: true`, o PR fechado mantém `position: 1` e o de cima segue aberto, com `base.ref` na branch da Base. O merge do de cima falha com "Pull request must be open and not in draft mode in order to be merged."
- PR de baixo reaberto: tudo volta ao que era, sem ação extra.
- `POST /stacks/{n}/unstack`: **204**; `GET /stacks/{n}` passa a **404**; os dois PRs seguem abertos com `stack: null` e `base.ref` inalterada. A timeline do PR de cima registra `removed_from_stack`.

**Efeito em #273:** a parada por Base fechada e a retomada por reabertura funcionam como a spec diz. O sinal de stack desfeita é `stack: null` no PR (ou o evento `removed_from_stack`).

## Recursos e limpeza

Criados: repositório `Sanmoo/stack-proof-375` (privado), 8 PRs e 4 stacks nele, adicionado à instalação do App `app-factory-test`; diretório local `/var/tmp/stack375/` com as respostas brutas da API, um clone e um arquivo com o token de instalação (expira em uma hora).

Removidos ao fim: o repositório (o que o tira da instalação) e o diretório local. As respostas brutas não foram arquivadas; o que ficou é a síntese acima, sem tokens.
