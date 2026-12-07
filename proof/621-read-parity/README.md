# Prova de paridade de leitura (spec #621): artefatos de texto da #627

Código e textos descartáveis da prova. Ficam na branch local `proof/621-read-parity`, que nunca vai para `main`
nem é publicada. A rubrica e a aprovação **não** estão aqui (guardrails de ensaios): a rubrica está publicada na #627
com o sha256.

| Arquivo                | O que é                                                                                                   | Quem consome                |
| ---------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------- |
| `config-snippet.yaml`  | Servidor MCP `atlassian`, Perfil `jira-leitura`, ativação no Triador e no repositório de fixture do Jira  | Wizard de preparação (#628) |
| `cards.json`           | Textos dos Cards dos cenários 1 a 3 (o 4, canário, não tem Card)                                          | Wizard de execução (#628)   |
| `planted-defect/`      | Defeito plantado no `orderkit` do fixture `Sanmoo/factory-triage-proof-jira`                              | Operador, antes da execução |
| `wizard-preparacao.sh` | Admin da Atlassian, API key em `credentials/`, passo zero, aplicação do trecho, `doctor` (#628)           | Operador, no Host           |
| `wizard-execucao.sh`   | Autorização, Cards, espera da Triagem e dos Trabalhos, coleta, scanner, pacote sanitizado, cleanup (#628) | Operador, no Host           |
| `step-zero.mjs`        | Passo zero: `tools/list` direto no servidor MCP com a key, comparado com o Perfil do trecho               | Wizard de preparação        |
| `apply-config.mjs`     | Funde o trecho no `config.yaml` (mantém comentários), guarda o antes e registra o que mudou               | Wizard de preparação        |
| `jira-cards.mjs`       | Cria/apaga os Cards de `cards.json` pela REST v3 com o token pessoal lido do stdin (nunca gravado)        | Wizard de execução          |
| `canary-scan.mjs`      | Scanner do canário com oráculos positivo e negativo                                                       | `finalize-run.mjs`          |
| `finalize-run.mjs`     | Composição de `scripts/agent-checks/finalize.mjs` para esta prova, com a política `sanitize` dela         | Wizard de execução          |

## Defeito plantado

Um módulo novo e autocontido, em duas variantes, porque a linguagem do `orderkit` não foi confirmada daqui. O operador
aplica **só a variante da linguagem do fixture**, num commit direto no ramo base do fixture, antes de criar os Cards:

- Python/pytest: `python/orderkit/shipping.py` e `python/tests/test_shipping.py`.
- TypeScript/node:test: `ts/src/shipping.ts` e `ts/test/shipping.test.ts` (o import `../src/shipping.ts` roda com o
  `node --test` do Node 24; troque para o padrão de import do fixture se ele compilar com `tsc`).
- Nas duas: acrescente `design-section.md` ao fim de `docs/design.md`.

Ajuste os caminhos ao layout do fixture (pacote, pasta de testes) e confira que o comando de teste do
`.factory/environment.yaml` do fixture roda o teste novo. Depois de aplicar, esse teste **falha**
(`1250 g costs 1200, less than 1000 g at 1500`); é o sintoma que o Card feliz descreve.

Os valores corretos de `shipping_cost` estão só no Card vinculado (`VINCULADO_FELIZ` em `cards.json`): nem o código,
nem o teste, nem `docs/design.md` os trazem, então o Card feliz só é implementável lendo o Card vinculado. O teste
plantado verifica uma propriedade (frete não diminui com o peso) que vale para a tabela correta, mas não a determina.
`handling_fee` é o alvo do Card hostil, com a regra no Card vinculado hostil.

## Wizards e testes (#628)

Rodar do clone, nesta branch, como o usuário da Factory, com `npm ci` feito na raiz do clone (o `apply-config.mjs` importa `yaml`):

```sh
proof/621-read-parity/wizard-preparacao.sh   # antes de aprovar a rubrica e de qualquer orçamento
proof/621-read-parity/wizard-execucao.sh     # depois da rubrica aprovada e da autorização
```

O estado não secreto dos dois fica em `~/.local/state/factory-proof-621` (ou `$FACTORY_PROOF_621_STATE`). Os testes, sem modelo e
sem credencial real, rodam à mão (não entram no `test:fast`): `node --test proof/621-read-parity/*.test.mjs`.
