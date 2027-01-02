# Design: Inventário e Auditoria de Repositórios ECC

**Data:** 2026-12-28  
**Status:** Pendente de aprovação  
**Autor:** Agente de implementação (ECC)

---

## 1. Intent / Por quê

Existir um único relatório consolidado, repositório por repositório, do que está presente em cada repositório (local e GitHub), quais agentes/skills/comandos/hooks cada um tem, o que diverge do padrão ECC e o que está faltando. O usuário lê o relatório e decide manualmente o que corrigir.

---

## 2. Goals

| # | Objetivo |
|---|----------|
| 1 | Descobrir todos os repositórios Git clonados localmente (varredura recursiva em pastas). |
| 2 | Listar todos os repositórios remotos do GitHub de `aio.io` e `wfjajara` (públicos e privados, se houver token). |
| 3 | Clonar automaticamente os remotos que não estão locais (para uma pasta de work). |
| 4 | Auditar cada repositório (leitura apenas): agents/, skills/, commands/, hooks/, rules/, scripts/, mcp-configs/, tests/, package.json, CLAUDE.md, .gitignore, branches, último commit. |
| 5 | Gerar relatório consolidado em Markdown, repositório por repositório, com presente / ausente / divergente. |

---

## 3. Non-goals

- Não editar, criar ou excluir arquivos dentro dos repositórios auditados (apenas ler).
- Não abrir issues ou pull requests.
- Não corrigir nada automaticamente.
- Não invocar 72 agentes por repositório (inviável); a auditoria verifica arquivos e estrutura, não executa agentes.

---

## 4. Anti-goals (falha mesmo que funcione tecnicamente)

- Relatório tão grande que fica ilegível.
- Falhar silenciosamente em repositórios privados por falta de token.

---

## 5. Constraints

- Só lê dentro dos repos (sem escrita neles).
- Clonar remotos é a única operação de "escrita" no disco (cria pastas novas em uma work-dir).
- Precisa de `gh` autenticado ou `GITHUB_TOKEN` para ver repositórios privados do GitHub.
- Rodar no Windows (PowerShell / Node.js).
- Os 72 agentes do ECC são lidos como referência do padrão.

---

## 6. Abordagem escolhida

**Script único em TypeScript/Node.js**: `scripts/auditar-repositorios.ts`

Etapas:

1. **Descobrir locais:** varre `C:\Users\WFJA\orca\projects\` recursivamente procurando pastas com `.git`.
2. **Descobrir remotos:** chama GitHub API para `aio.io` e `wfjajara`, lista todos os repos.
3. **Clonar faltantes:** para cada remoto que não tem correspondente local, `git clone` em `C:\Users\WFJA\orca\projects\github-auditoria\`.
4. **Auditar cada repo:** lê estrutura de pastas e arquivos-chave, compara com o padrão ECC.
5. **Relatório:** escreve `auditoria-relatorio.md` na raiz do ECC.

---

## 7. O que fica para o builder (decisões do usuário)

- [ ] Autorizar `git clone` automático de remotos ausentes? (sim/não)
- [ ] Caminho exato da work-dir para clones (padrão: `github-auditoria\` dentro de `orca\projects\`).
- [ ] Relatório deve incluir apenas repos ECC-like ou todos os repos Git encontrados?

---

## 8. Critérios de aceitação (para aprovação do design)

- O script lista repositórios locais sem erro.
- O script lista repositórios remotos do GitHub (`aio.io`, `wfjajara`).
- O script clona remotos ausentes (se autorizado).
- O relatório contém, por repo: nome, caminho, tipo (local/remoto), agents, skills, commands, hooks, rules, scripts, mcp-configs, tests, package.json, CLAUDE.md, .gitignore, último commit, divergências.
- Nada é escrito dentro dos repositórios auditados.

---

## 9. Próximos passos (após aprovação)

1. Criar branch `feat/auditoria-repositorios`.
2. Escrever testes primeiro (TDD, RED).
3. Implementar script (GREEN).
4. Refatorar e verificar cobertura (80%+).
5. Commitar e gerar relatório.

---

**Você aprova este design?** Responda sim ou indique o que ajustar antes de eu começar a implementar.
