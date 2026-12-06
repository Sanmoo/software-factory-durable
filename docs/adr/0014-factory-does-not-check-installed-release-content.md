# 0014. A Factory não confere o conteúdo da release instalada

Status: aceita (spec #251, 2026-12-06). Emendada pela [ADR 0017](0017-gondolin-removed-lambda-only-adapter.md) (#549, 2026-12-06): a release não traz mais assets guest, e o doctor deixa de conferir eles e o diretório `assets/`.

**Contexto.** O manifesto da release listava cada entrada dela (caminho, tipo, modo, tamanho, SHA-256), e a Factory conferia todas, uma por uma, no `factory doctor`, no `factory setup`, na subida do controlador, no `factory cleanup-images` e no `factory upgrade`: numa release de teste, cerca de 24 mil entradas e 297 MB, quase tudo dependência de terceiros. A mesma varredura recusava entrada de outro dono, gravável por grupo ou outros, hard link, link que sai da árvore e colisão de nomes. O manifesto não é assinado: quem consegue escrever na árvore da release reescreve o manifesto junto. A conferência só pegava acidente.

**Decisão.**

- A Factory não confere o conteúdo da release instalada em nenhum comando. A integridade é a do arquivo `.tar`: o build grava o `.sha256` dele, e o operador o confere com `sha256sum -c` antes de extrair.
- O manifesto fica com a identidade e os pins e perde a lista de arquivos da release e a dos assets guest. O código aceita e ignora essas listas nos manifestos de releases já construídas, para que o upgrade reconheça a release selecionada.
- O doctor mostra o id da release e o SHA-256 do manifesto (`release:manifest`), para o operador comparar com o `build-report.json`. Continuam conferidos: a presença e a forma do manifesto, a localização, a seleção pelo launcher, o Node em execução, os diretórios privados `releases/` e `assets/` e os assets guest, que o Sandbox confere contra o pin no doctor e antes de cada início de máquina virtual.
- O upgrade e o rollback identificam as releases pelo manifesto e pelo launcher; o rollback continua exigindo o SHA-256 do manifesto e o do launcher gravados no diário.

**Razão.** Sem assinatura, a conferência não protege de quem escreve na árvore; `releases/` privado da conta já impede o acesso de outras contas. O custo dela (código de varredura, a lista inteira no manifesto, testes que adulteram cópias da release e o hash de tudo a cada subida) não se pagava pelo acidente que ela pegava.

**Alternativas descartadas.**

- Conferir só no `factory doctor`: manteria quase todo o código e os testes e tiraria só o custo por subida.
- Conferir só o código da Factory (`dist/`): manteria a varredura.

**Consequência.** Perde-se a detecção de edição no lugar e de corrupção depois da extração (um arquivo de `releases/<id>/dist/` editado para depurar deixa de impedir a subida), o nome do arquivo divergente no doctor, a recusa do rollback para uma release anterior parcialmente apagada (ela é reselecionada e falha ao subir) e a recusa de entrada de outro dono, de hard link e de arquivo a mais dentro da release ou do diretório dos assets. A varredura continua no build, que recusa construir uma release com essas entradas.
