# 0015. A Release roda sobre o Node do host

Status: aceita (spec #250, 2026-12-06); a isenção do `factory alert` é o [ADR 0024](0024-the-alert-runs-outside-the-release-node-range.md).

**Contexto.** A spec do MVP (seção 11) e o ticket 32 fizeram a Release trazer um Node privado, fixado por SHA-256, para que ela não dependesse do host nem de um gerenciador de versão pessoal. Esse Node era 120 MB de cerca de 300 MB de uma Release sem assets de guest, e obrigava o build a copiar, fixar e licenciar um runtime que o host do operador já tem.

**Decisão.**

- A Release não traz Node. O launcher `<raiz>/factory` executa o `node` do `PATH`, sem `NODE_OPTIONS`, `NODE_PATH` e `NODE_COMPILE_CACHE`, com `NODE_DISABLE_COMPILE_CACHE=1`.
- O manifesto declara a faixa aceita no campo `node`: o major do Node do build e, como piso, a versão exata dele (hoje `>= 24.21.0 < 25`). O major garante a ABI dos addons nativos (`ssh2`, `cpu-features`); o piso, o SQLite embutido com a correção de WAL-reset. O manifesto deixa de declarar a versão do SQLite; o armazenamento em execução registra a real.
- A CLI recusa rodar fora da faixa, antes de qualquer comando, com `RELEASE_NODE_UNSUPPORTED`, a versão encontrada e a faixa exigida. O `factory doctor` é o único comando isento: ele roda e mostra `release:node` `ok` ou `blocked` pela mesma regra (o `factory alert` é a segunda isenção, pelo [ADR 0024](0024-the-alert-runs-outside-the-release-node-range.md)).
- `factory setup --service` grava nas definições de serviço `Environment=PATH=` com o diretório do Node que rodou o setup, seguido do `PATH` de sistema.
- Nenhuma compatibilidade com Releases que trazem Node: o upgrade bloqueia em `upgrade:previous` e manda instalar de novo numa raiz nova.

**Razão.** Tamanho do artefato e simplicidade do build. O que se perde é o runtime idêntico em toda Installation: a versão de patch do Node e a do SQLite embutido passam a variar por host, dentro da faixa. Um gerenciador de versão pessoal no `PATH` passa a valer; a verificação da faixa é o que limita o efeito.

**Alternativas descartadas.**

- Exigir a versão exata do build: obrigaria o operador a manter um Node travado à mão e a esperar uma Release nova para cada correção do Node.
- Verificar a versão no script do launcher: duplicaria a regra em shell, e o serviço e a chamada direta do upgrade não passam por ele.

**Consequência.** O operador instala o Node antes de extrair a Release. Trocar o Node de lugar exige rodar `factory setup --service` de novo. Um Node muito antigo pode falhar com erro de sintaxe ao carregar a CLI, antes da mensagem `RELEASE_NODE_UNSUPPORTED`.
