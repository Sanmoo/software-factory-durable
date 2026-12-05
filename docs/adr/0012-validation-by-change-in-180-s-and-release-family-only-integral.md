# 0012. A validação por mudança cabe em 180 s pela estimativa noturna, e a família de release roda só na validação integral

Status: aceita (spec #408, 2026-12-05).

**Contexto.** Em 2026-12-04, uma linha alterada num arquivo de Workers levou 5 min 48 s de `npm run test:ci`, contra a meta de 3 min. A sentinela das mudanças canônicas já estimava 206 s em 2026-12-02 e só informava. Parte do tempo vinha da família de release (os testes que constroem ou instalam a release real e os cenários `@release`, de 120 a 220 s por arquivo), que a validação por mudança rodava quando a mudança tocava o empacotamento ou alargava a validação.

**Decisão.**

- A meta da validação por mudança é de 180 s para cada mudança canônica de código (uma linha numa regra de Control, num arquivo de Workers e no entrypoint da CLI). Ela é julgada pela estimativa noturna da sentinela, sem a espera pelo lock da máquina, e não pelo relógio de cada execução: acima da meta, a validação integral fica vermelha e o relatório vira ticket; uma validação por mudança nunca reprova pelo próprio relógio.
- A família de release roda só na validação integral. A validação por mudança nunca a roda, nem pelo fecho das raízes da família, nem pelos arquivos da própria família, nem por alargamento. O check da família aparece no plano como periódico, com o último resultado integral, e uma falha integral continua bloqueando a mudança que alcança a família. As raízes da família (`familyRoots`) servem só para esse bloqueio e para deixar a família fora do teto por arquivo.

**Razão.** O relógio de uma execução depende da carga momentânea da máquina e reprovaria uma mudança correta; a estimativa noturna usa os tempos de uma árvore preparada e dá um número comparável de uma noite para outra. A família de release prova empacotamento e instalação, que mudam raramente, e custa minutos por execução: pagá-la numa mudança comum estoura a meta sozinha.

**Consequência.** Risco residual aceito: uma mudança de empacotamento ou de dependência (`package.json`, `package-lock.json`, o fecho de `release-build` ou `release`) que quebre a release passa na validação por mudança e só aparece na validação integral da noite seguinte. Daí em diante, a falha integral bloqueia toda mudança que alcança a família até ser tratada.
