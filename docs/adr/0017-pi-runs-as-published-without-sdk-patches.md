# 0017. O Pi roda como é publicado, sem patches da Factory no SDK

Status: aceita (spec #544, 2026-12-06). Implementada em parte: desde #545 o `bash` dos Workers, nos dois Harnesses, usa só o callback
de saída síncrono da API publicada do Pi e repassa a ele no máximo um teto de bytes por comando; os três patches, o staging do SDK
patchado e a cadeia de hashes saem nos tickets seguintes da spec.

**Contexto.** A Factory aplicava três patches sobre o pacote do Pi: `read` sem tocar o disco do host, a fila de mutação de
`edit`/`write` sem o `realpath` do host e um bash com callback de saída assíncrono, que esperava o disco do host antes de aceitar mais
saída (contrapressão). O perfil do SDK fixava o hash do pacote, de cada patch e de cada arquivo antes e depois. Cada upgrade do Pi
custava de 1 a 3 dias: a 1.8.0 reescreveu a área do bash, e o patch maior teria de ser refeito. O custo atingia os dois Harnesses,
porque as sessões do Claude Code chamam por MCP as mesmas ferramentas do Pi ([ADR 0008](0008-claude-code-harness-loop-on-host-tools-by-mcp.md)).

**Decisão.**

- Os três patches do SDK do Pi saem. As ferramentas `read`, `edit`, `write` e `bash` são as nativas do Pi com `operations` remotas
  sobre o Sandbox, sem opção fora da API publicada.
- **`read`:** o Pi sonda no host se o caminho do guest existe. Nenhum conteúdo do host é lido nem escrito; o conteúdo vem do Sandbox.
- **Fila de `edit`/`write`:** usa o `realpath` do host; sem o caminho no host, a chave é o caminho resolvido. Nenhum conteúdo do host é
  lido nem escrito.
- **`bash`:** um teto no lugar da contrapressão. Os Workers repassam ao Pi no máximo 64 MB da saída de cada comando
  (`bashOutputCapBytes`). Passado o teto, param de repassar, o comando segue até o fim e o resultado diz ao modelo que a saída foi
  cortada no teto. Os registros do Sandbox continuam recebendo a saída completa, com a contrapressão que já têm, e a cópia da saída
  truncada para o guest continua sendo a saída completa dos registros.

**Razão.** O mantenedor usa todo dia o mesmo ponto de extensão do Pi (`operations` remotas sobre as ferramentas nativas) sem patch
nenhum, na extensão `pi-sandboxed`. Os patches eram endurecimento que a Factory escolheu, não uma condição para as ferramentas
funcionarem no Sandbox, e o custo de mantê-los a cada upgrade travava os dois Harnesses. Um upgrade do Pi volta a ser trocar a versão e
rodar os testes.

**Consequências.**

- A memória do worker com o disco do host travado não é mais constante por comando: cresce até o teto. O teste da garantia de memória
  prova que ela não passa dele.
- O modelo vê só o fim dos primeiros 64 MB de um comando que passa do teto; com a cópia para o guest, a saída completa continua
  alcançável pelo caminho que o resultado traz.
- As sondagens de existência e o `realpath` no host revelam ao Pi se um caminho do guest existe também no host. Isso é aceito: não há
  leitura nem escrita de conteúdo do host.
- Reintroduzir um patch no SDK do Pi exige rever esta decisão e o custo de upgrade que ela removeu.
