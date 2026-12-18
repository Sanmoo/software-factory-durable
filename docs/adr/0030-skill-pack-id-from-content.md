# 0030. O id do skill pack vem do conteúdo, e o release leva só o pack atual

Status: aceita (#1143, 2026-12-18). Substitui a 0005.

A fonte do skill pack não guarda id, versão nem diretório de guest. O build calcula o id a partir do conteúdo (`factory-skills-<12 hex do sha256 dos arquivos da fonte>`) e escreve com ele o manifesto, os caminhos de guest dos prompts e os hashes. O release leva um único pack, o da fonte do commit em que foi construído, e ele é o pack de produção de todos os papéis.

Até aqui o Work que mudava o pack escolhia o próximo número contra a base da Execution e o registrava com a árvore da versão anterior (0005). Dois Works paralelos escolhiam o mesmo número; as linhas de versão mudavam igual nos dois lados, o git não acusava conflito, e o merge do segundo editava uma versão publicada sem aviso (#1141, #1142, #1160). Com o id derivado do conteúdo, o PR não escolhe nada, e conteúdos diferentes nunca compartilham id.

**Opções consideradas.** Uma regra de prontidão no Control que comparasse a fonte do PR com a `main`: o Control é genérico e não conhece o layout de um repositório. Um check obrigatório com branch atualizada estrita: cada avanço da `main` obrigaria todo PR aberto a ser atualizado. Um check reavaliado a cada push na `main`: mais uma peça de CI para proteger uma regra que pode deixar de existir. Um número derivado do histórico da `main`: depende de novo de saber qual é a base. Um nome fixo sem versão: o disco de guest persistente acusaria `ARTIFACT_SEED_VERSION_CONFLICT` a cada pack novo. Levar todas as versões no release: nenhuma Execution nova usa um pack antigo, porque a sessão de um Work já é substituída quando o pack muda.

**Consequências.** Depois de um upgrade que traz outro pack, um Work em andamento troca de pack na próxima Execution, com a sessão do Builder substituída (`SESSION_INCOMPATIBLE`) e a revisão interrompida refeita, como já acontecia. As pastas de packs antigos no disco de guest ficam paradas. Montar o pack não precisa mais do histórico do git.
