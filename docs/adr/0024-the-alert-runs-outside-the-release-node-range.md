# 0024. O alerta roda fora da faixa de Node da Release

Status: aceita (ticket #823, 2026-12-11). Muda uma parte do [ADR 0015](0015-release-runs-on-the-host-node.md).

**Contexto.** O [ADR 0015](0015-release-runs-on-the-host-node.md) recusa rodar a Release fora da faixa de Node que o manifesto declara, antes de qualquer comando, com `RELEASE_NODE_UNSUPPORTED`, e isenta só o `factory doctor`, que mostra `release:node` `blocked`. A unidade de alerta que o `setup --service` grava roda `factory alert <unidade>` quando a unidade do controlador entra em `failed`, e uma das recusas de partida que ela existe para relatar é justamente essa: o Node fora da faixa é a recusa que deixa a unidade `failed` sem que nada saia da instalação.

**Decisão.**

- O `factory alert` é o segundo comando isento do portão de Node, ao lado do `doctor`: ele roda e publica no webhook o `RELEASE_NODE_UNSUPPORTED` que a unidade deixou no journal.
- O portão continua valendo para todo o resto: `setup`, `status`, `run`, `upgrade` e os comandos operacionais terminam com `RELEASE_NODE_UNSUPPORTED` antes de qualquer efeito.
- A mensagem da recusa e o guia de instalação nomeiam as duas exceções.

**Razão.** Um alerta que fica mudo exatamente quando a Release não anda esconde a falha que ele existe para relatar. Os dois comandos isentos têm em comum o que a isenção exige: os dois só leem a instalação e relatam o estado dela, sem escrever nada e sem abrir o armazenamento — o `doctor` mostra os checks, o `alert` lê o `config.yaml` de forma tolerante, o journal e faz um POST com timeout curto, e toda falha dele termina em uma linha JSON no stderr e em exit 0. O que se perde é o runtime garantido nesse caminho: um Node antigo pode falhar ao carregar a CLI. O pior caso é o de hoje, um alerta que não sai; o melhor é o operador recebendo o motivo no canal da equipe.

**Alternativas descartadas.**

- Manter a isenção única e documentar a lacuna: o Operador fica sem o motivo no webhook no único caso em que a Release inteira não roda.
- Um launcher ou script de alerta fora da Release: um segundo ponto de entrada para construir, distribuir e verificar, por um comando só.
- Checar a faixa em shell na unidade de alerta, antes do launcher: duplicaria a regra em shell, que o ADR 0015 já descartou para o launcher.
