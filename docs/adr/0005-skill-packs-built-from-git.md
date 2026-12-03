# 0005. Os skill packs têm uma fonte única, e as versões publicadas vêm do git

Status: aceita (2026-11-30).

**Contexto.** A fábrica entrega aos agentes um skill pack versionado (spec §6.3). A Execução grava o id e o hash do manifesto do pack que usou. O pack é copiado para o disco do guest em `/artifacts/factory/skill-pack/<id>/`, e esse disco persiste entre Execuções e releases. Uma cópia existente só é reaproveitada se for idêntica. Um Work em andamento continua com o id gravado mesmo depois de um upgrade, e o upgrade recusa um pack anterior que o release não conhece. Por isso uma versão publicada nunca muda: alterar um pack cria um id novo, e o release leva todas as versões. Até aqui cada versão era um diretório próprio no repositório, um por id sob assets/skill-pack. Eram 13 cópias quase iguais, e o diff de uma mudança de texto mostrava um pacote inteiro.

**Decisão.** O repositório guarda só a versão atual, em `assets/skill-pack-source/`. Uma mudança nela é um diff comum. Cada versão publicada anterior é uma entrada de `assets/skill-pack-versions.json` com o id e a árvore git daquele diretório. `scripts/skill-pack/materialize.ts` monta `assets/skill-pack/<id>/`, que o git ignora. Ele extrai do git as árvores publicadas e copia a fonte para o id do manifesto dela. O script `build` do package.json e o passo de preparo dos Entry Points rodam essa montagem antes de compilar. Workers, o build do release e os testes continuam lendo `assets/skill-pack/<id>/` como antes, e o release continua levando todas as versões.

Mudar uma skill exige três passos na mesma mudança:

- Acrescentar ao registro o id atual com a árvore dele no `main`, obtida com `git rev-parse main:assets/skill-pack-source`.
- Dar à fonte o id e a versão novos no manifesto, nos caminhos de guest dos prompts e nos hashes dos arquivos.
- Acrescentar o id novo a `factorySkillPackIds`.

`test/workers/skill-pack-versions.test.ts` falha nos casos que quebram a regra: a fonte mudou mantendo o id do `main`, o id substituído não foi publicado com a árvore dele, ou os ids registrados não correspondem às versões publicadas seguidas da fonte.

**Razão.** O pino é a árvore, não um commit nem uma tag. O rebase-merge recria os commits (ADR 0003), mas mantém a árvore idêntica, e o id dela é o hash do conteúdo. Por isso o mesmo id identifica a versão na branch e no `main`, e nenhuma tag precisa ser criada ou protegida. Uma árvore registrada não pode mudar sem mudar o próprio id, o que garante a regra de nunca editar uma versão publicada. Por isso uma versão publicada não precisa de teste de conteúdo próprio: as regras de texto são testadas só na fonte, em `test/workers/skill-pack-source.test.ts`, e uma mudança de skill edita essas regras no lugar. O custo é que montar os packs exige um clone com o histórico que contém essas árvores. Num clone raso, a montagem falha com `SKILL_PACK_TREE_MISSING` em vez de gerar um release incompleto. Os worktrees e as cópias descartáveis dos Gate Proofs compartilham os objetos do repositório e não sofrem esse custo.
