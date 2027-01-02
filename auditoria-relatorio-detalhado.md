# Relatório de Auditoria Detalhada — Todos os Repositórios Locais e GitHub

Gerado em: 28/12/2026  
Escala: 23 repositórios (9 locais originais + 14 clonados do GitHub)  
Local de trabalho: `C:\Users\WFJA\orca\projects\ECC`  
Pasta de clones: `C:\Users\WFJA\orca\projects\github-auditoria\` (mantida, não apagada)

---

## 1. Resumo Executivo

| Métrica | Valor |
|---------|-------|
| Total de repositórios auditados | 23 |
| Repositórios locais originais | 9 |
| Repositórios clonados do GitHub | 14 |
| Com estrutura ECC completa (agents/, skills/, commands/, hooks/, CLAUDE.md) | 1 — **ECC** |
| Com estrutura ECC parcial | 3 — gpt-openbot-bridge (agents/), superpowers (skills/ + hooks/), worldmonitor (skills/) |
| Sem qualquer estrutura ECC | 19 |
| Sem CLAUDE.md | 22 de 23 |
| Sem skills/ | 20 de 23 |
| PR aberto para merge | #4606 em `affaan-m/ECC` (head: `wfjajara:feat/auditoria-repositorios`) |

---

## 2. Tabela Resumo por Repositório

| # | Repositório | Tipo | Origem | Propósito | agents/ | skills/ | commands/ | hooks/ | CLAUDE.md | Licença |
|---|-------------|------|--------|-----------|---------|---------|-----------|--------|-----------|---------|
| 1 | ECC | local | próprio | Plugin de skills/agentes para codificação assistida por IA | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| 2 | ai-agent-bridge | local | próprio | Bridge local-first, agent-agnostic, tasks via contratos versionados | ✗ | ✗ | ✗ | ✗ | ✗ | UNLICENSED |
| 3 | gpt-openbot-bridge | local | próprio | Ponte de entrega assinada (HMAC-SHA256) specs → OpenBot | ✓ | ✗ | ✗ | ✗ | ✗ | — |
| 4 | superpowers | local | próprio | Metodologia de desenvolvimento para agentes de IA (skills) | ✗ | ✓ | ✗ | ✓ | ✗ | — |
| 5 | worldmonitor | local | terceiro (koala73) | Dashboard global de inteligência em tempo real (geopolítica, mercados, clima) | ✗ | ✓ | ✗ | ✗ | ✗ | AGPL-3.0 |
| 6 | open-code-config | local | próprio | Configuração/automação OpenCode (Orca), Free-LLM Router | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 7 | OpenUltron | local | terceiro (codeWithNitish01) | Assistente de voz para Windows/Android com Pilot (controle de mouse/tela) | ✗ | ✗ | ✗ | ✗ | ✗ | Apache 2.0 |
| 8 | replica-skill | local | terceiro (Jakeschincariol) | 11 habilidades para clonar apps (recon, architect, design, build, etc.) | ✗ | ✗ | ✗ | ✗ | ✗ | MIT |
| 9 | WinRust | local | terceiro (HuhDept) | Shell do Windows reimplementado em Rust (taskbar, explorer, task manager) | ✗ | ✗ | ✗ | ✗ | ✗ | MIT / Apache-2.0 |
| 10 | ai-business-studio | clonado | wfjagara | MVP React + Vite + Fastify/SQLite, CRUD de Workspaces local | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 11 | aio-agent-comm | clonado | wfjagara | Monorepo de comunicação entre agentes/ferramentas AIO (3 bridges) | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 12 | aio-comms-hub | clonado | wfjagara | Índice de canais de comunicação entre ferramentas AIO | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 13 | aio-digital-office | clonado | wfjagara | Arquitetura, governança, módulos, contratos do ecossistema AIO Digital Office | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 14 | aio-framework | clonado | SynkraAI | Framework AIOX de orquestração de IA (npm @aiox-squads/core) | ✗ | ✗ | ✗ | ✗ | ✗ | MIT |
| 15 | aio-hub | clonado | wfjagara | Command center do AIO Digital Office (API, src, db, migrations, ADRs) | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 16 | aio-private-vault | clonado | wfjagara | Repositório privado central: docs internos, auditorias, evidências confidenciais | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 17 | aio-prop-control-plane-dev | clonado | wfjagara | Control Plane dev do AIO Prop: BFF Next.js 15, proxy Neon Auth/Data API | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 18 | aio-setup-playbook | clonado | wfjagara | Recomendações de configuração, baseline e soluções de problemas | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 19 | aio-visual-atlas | clonado | wfjagara | Visual navigation e inteligência para arquitetura AIO Digital Office | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 20 | aio.io | clonado | wfjagara | Placeholder de identidade do espólio AIOX (sem produto executável) | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 21 | aiomoney | clonado | wfjagara | Placeholder de identidade/governança do produto AIO Money | ✗ | ✗ | ✗ | ✗ | ✗ | — |
| 22 | aiox-core | clonado | SynkraAI | Framework AIOX de orquestração de IA (mesmo que aio-framework) | ✗ | ✗ | ✗ | ✗ | ✗ | MIT |
| 23 | autonomous-genesis-network | clonado | wfjagara | Protótipo executável Python (runtime AIOX + simulador sintético fail-closed) | ✗ | ✗ | ✗ | ✗ | ✗ | — |

---

## 3. Revisão Detalhada por Repositório

### 3.1 ECC (local) — ESTRUTURA COMPLETA

**Caminho:** `C:\Users\WFJA\orca\projects\ECC`

**Propósito:** Plugin de codificação assistida por IA com 72 agentes especializados, 329 skills, 99 comandos, hooks automatizados e workflows TDD. É o repositório que contém o próprio script de auditoria.

**Tecnologia:** JavaScript/TypeScript, Node.js, Yarn

**Estrutura ECC:** ✅ Completa — agents/, skills/, commands/, hooks/, CLAUDE.md

**Arquivos chave:**
- `AGENTS.md` (13 KB) — instruções globais do agente
- `CLAUDE.md` — instruções para Claude Code
- `CONTRIBUTING.md` (17 KB) — guia de contribuição (skills, agentes, hooks, comandos, MCP, PR process)
- `README.md` (120 KB) — documentação principal
- `package.json` (23 KB) — dependências e scripts

**Conteúdo por pasta:**
- `agents/` — 72 agentes especializados (planner, architect, code-reviewer, tdd-guide, security-reviewer, etc.)
- `skills/` — 329 skills de workflow e domínio (tdd-workflow, security-review, frontend-patterns, backend-patterns, api-design, etc.)
- `commands/` — 99 comandos slash
- `hooks/` — automações baseadas em eventos (PreToolUse, PostToolUse, SessionStart, Stop)
- `scripts/` — utilitários cross-platform Node.js
- `tests/` — suíte de testes
- `mcp-configs/` — 14 configurações de servidores MCP

**Status:** Ativo, em desenvolvimento. Branch atual: `feat/auditoria-repositorios`. PR #4606 aberto para merge em `affaan-m/ECC`.

---

### 3.2 ai-agent-bridge (local)

**Caminho:** `C:\Users\WFJA\orca\projects\ai-agent-bridge`

**Propósito:** Bridge local-first, agent-agnostic que executa tasks através de contratos versionados, autorização explícita e runners plugáveis. O primeiro adapter é OpenCode via CLI subprocess. Orca é o ambiente de execução pretendido.

**Tecnologia:** Node.js ≥ 20, ESM, stdlib only (zero external dependencies para o core), `@google-cloud/local-auth` e `googleapis` como dependências opcionais.

**Estrutura ECC:** ❌ Nenhuma (sem agents/, skills/, commands/, hooks/, CLAUDE.md)

**Arquivos chave:**
- `package.json` — nome: `ai-agent-bridge`, versão: 0.2.0, bin: `./src/cli/bridge.js`, scripts: `test` (node --test), `check`, `verify`
- `.bridge-policy.json` — política de permissões do bridge
- `CHANGELOG.md`, `CONTRIBUTING.md`, `README.md`, `SECURITY.md`

**Docs:** `docs/architecture/`, `docs/operations/`, `docs/security/`, `docs/reports/`

**Status:** v0.1 — contratos, policy, local store, MockRunner e OpenCodeRunner implementados e unit-testados. Adapter Orca proposto (ADR-0002), não implementado. CI remota bloqueada por billing.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

### 3.3 gpt-openbot-bridge (local)

**Caminho:** `C:\Users\WFJA\orca\projects\gpt-openbot-bridge`

**Propósito:** Ponte de entrega assinada: specs de agentes versionadas como JSON em `agents/specs/` são entregues com assinatura HMAC-SHA256 para a rotina externa `gpt-spec-hook` do OpenBot. O repositório é a fonte da verdade das specs; o OpenBot é uma derivação a jusante.

**Tecnologia:** Node.js ≥ 24, TypeScript, OpenCode config (`opencode.json`)

**Estrutura ECC:** ⚠️ Parcial — tem `agents/` (especs de agentes)

**Arquivos chave:**
- `AGENTS.md` (4,8 KB) — constituição Synkra AIOX (CLI First, Agent Authority, Story-Driven Development, No Invention, Quality First, Absolute Imports)
- `README.md` / `README.en.md` — documentação PT/EN
- `opencode.json` (130 bytes) — config OpenCode
- `providers.json` / `providers_full.json` (114 KB cada) — provedores de modelo
- `tsconfig.json`
- `package.json` (1,3 KB)

**Conteúdo por pasta:**
- `agents/specs/` — specs de agentes versionadas (Canal 0 e Canal 1 para OpenBot)
- `scripts/openbot-webhook.mjs` (86 linhas) — `getWebhookConfig` (HTTPS-only) + `postSignedEvent` (HMAC-SHA256, retry em 503, 429 fail-fast)
- `.bridge-ops-state.json` — estado operacional do bridge

**Qualidade gates:** `npm run lint`, `npm run typecheck`, `npm test`

**Status:** Ativo, parte do ecossistema Synkra AIOX. Canais de comunicação: Canal 0 (CLI local → OpenBot), Canal 1 (GPT web → OpenBot via specs/contrato v1).

**Divergências ECC:** sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

### 3.4 superpowers (local)

**Caminho:** `C:\Users\WFJA\orca\projects\superpowers`

**Propósito:** Metodologia completa de desenvolvimento para coding agents, baseada em skills compostíveis e instruções iniciais que garantem que o agente as use. Suporta múltiplas plataformas: Claude Code, Antigravity, Codex, Cursor, Devin, Gemini, GitHub Copilot, Grok, Kimi, OpenCode, Pi, Qwen, Hermes, Muse.

**Tecnologia:** JavaScript/Node.js

**Estrutura ECC:** ⚠️ Parcial — tem `skills/` e `hooks/`

**Arquivos chave:**
- `AGENTS.md` (10 KB) — guidelines para contribuintes (94% de taxa de rejeição de PR; regras rígidas de qualidade)
- `README.md` (15 KB) — visão geral, instalação por plataforma, workflow básico
- `RELEASE-NOTES.md` (134 KB) — histórico de releases
- `CODE_OF_CONDUCT.md` (14 KB)
- `GEMINI.md` — config Gemini CLI
- `gemini-extension.json` — extensão Gemini
- `package.json` (433 bytes)
- `.version-bump.json` — versionamento

**Status:** Ativo. Regras rígidas: PR template obrigatório, busca por PRs duplicados, verificação de problema real do humano, qualidade antes de quantidade.

**Divergências ECC:** sem agents/; sem commands/; sem CLAUDE.md

---

### 3.5 worldmonitor (local, terceiro)

**Caminho:** `C:\Users\WFJA\orca\projects\worldmonitor`

**Propósito:** Real-time global intelligence dashboard para geopolítica, atividade militar, mercados, clima, ameaças cibernéticas, tráfego marítimo e aviação. App TypeScript browser com Vercel Edge APIs, Railway data workers, Upstash Redis. Tauri para desktop app e Node.js sidecar.

**Tecnologia:** TypeScript, React/Vercel Edge, Railway, Upstash Redis, Tauri, Node.js

**Estrutura ECC:** ⚠️ Parcial — tem `skills/`

**Arquivos chave:**
- `AGENTS.md` (20 KB) — regras de propriedade do outcome, implementação completa, PR readiness
- `README.md` (23 KB) — dashboard gratuito no worldmonitor.app, Pro a partir de $39.99/mo, self-host AGPL-3.0
- `ARCHITECTURE.md` (95 KB) — arquitetura detalhada
- `CONCEPTS.md` (202 KB) — conceitos do sistema
- `CONTRIBUTING.md` (40 KB)
- `PERF.md` (14 KB) — performance
- `SELF_HOSTING.md` (45 KB) — auto-hospedagem
- `package.json` (30 KB), `package-lock.json` (738 KB)
- `biome.json` — linter/formatter
- `mcp.json`, `plugin.json` — configurações

**Idiomas:** README em ja-JP, ru, zh-CN

**Licença:** AGPL-3.0

**Status:** Ativo, produto comercial com versão gratuita e paga.

**Divergências ECC:** sem agents/; sem commands/; sem hooks/; sem CLAUDE.md

---

### 3.6 open-code-config (local)

**Caminho:** `C:\Users\WFJA\orca\projects\open-code-config`

**Propósito:** Projeto-fonte para configuração/automação relacionada ao OpenCode (separado do ai-agent-bridge). Contém o Free-LLM Router V2.0 com 23 agentes, auto-fallback, monitoramento e backup.

**Tecnologia:** Node.js, JSON config

**Estrutura ECC:** ❌ Nenhuma

**Arquivos chave:**
- `README.md` (2 KB) — visão geral V2.0
- `PRD-V3.2.md` (8 KB) — produto V3.2
- `BACKLOG-V3.2.md` (8 KB) — pendências V3.2
- `RETROSPECTIVA-V3.2.md` (7 KB)
- `SPRINT-V3.3.md` (2 KB)
- `GUIA-USUARIO.md` (8 KB) — guia do usuário
- `CONTEXTO-HANDOFF.md` (4 KB) — handoff para nova sessão
- `opencode.json` (149 bytes)
- `CHANGELOG.md` (6 KB)

**Estrutura:**
- `config-llm-router/` — onboarding/config do Free-LLM Router V2.0 + fallback OpenCode
  - `prompt-mestre/` — prompts mestres
  - `agent-aiox/` — 23 agentes AIOX
  - `router/` — config.json, catalog.json, state.json
  - `opencode/` — opencode.json (backup e bridge)
  - `relatorios/` — relatórios após cada tentativa
  - `scripts/` — automação e validação (sync-backup.cjs, progress.json)
  - `scripts/novos-agentes/` — specs dos 4 novos agentes (Health Monitor, Communication Hub, Security Auditor, Scale Engineer)
- `config-opencode-auto-fallback/` — pacote de auto-fallback/monitoramento OpenCode
- `comandos/` — comandos utilitários

**Backup:** Espelho em `D:\AIO BKP\WFJA\open-code-config\`

**Status:** V2.0 enterprise-grade com 23 agentes Free-LLM Router, 180ms latência, 1800 req/min, -33% custo, 0 vulnerabilidades críticas, compliance 100% automatizado, score Quinn 95/100.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

### 3.7 OpenUltron (local, terceiro)

**Caminho:** `C:\Users\WFJA\orca\projects\OpenUltron`

**Propósito:** Assistente de voz gratuito e open-source para Windows e Android. Fala com o PC/telefone, executa tarefas via "Pilot" mode (controle de mouse/tela). Baseado no OpenJarvis (Stanford Hazy Research).

**Tecnologia:** Python (uv), Node.js 22.22+, Ollama, onnxruntime, WeSpeaker ResNet34, OpenPhoneUse, Android APK

**Estrutura ECC:** ❌ Nenhuma

**Arquivos chave:**
- `README.md` (34 KB, traduzido para 13 idiomas) — funcionalidades, instalação, contribuição, roadmap, credits, licença
- `CHANGELOG.md` (31 KB)
- `CODE_OF_CONDUCT.md` (6 KB)
- `CONTRIBUTING.md` (7 KB)
- `REVIEW.md` (3 KB)
- `SECURITY.md` (2 KB)
- `SECURITY-ASSESSMENT.md` (8 KB)
- `AGENTS.md` (5 KB)

**Funcionalidades principais:**
- Voice ID (responde apenas à voz reconhecida)
- Pilot mode (clica, rola, digita em apps)
- Wake word "Ultron"
- Funciona offline com Ollama ou Gemma no Android
- 7 cores de orb, visual humanoid HUD
- Telegram integration
- 3 idiomas: English, Hindi, Portuguese

**Licença:** Apache 2.0 (derivado de OpenJarvis)

**Roadmap:** Pilot em macOS/Linux, "Hey Ultron" no Android fechado, contatos/calendário no Android, one-click Windows installer, orbs macOS/Linux, custom wake words.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

### 3.8 replica-skill (local, terceiro)

**Caminho:** `C:\Users\WFJA\orca\projects\replica-skill`

**Propósito:** 11 habilidades Claude para clonar qualquer app (reverse-engineer, rebuild, test, empreendedorismo). Rebuild funcionalidade e UX patterns, clean-room style. Nunca copia código, logo, copy ou conteúdo do original.

**Tecnologia:** Python 3.8+ (stdlib only, zero pip install), SKILL.md files

**Estrutura ECC:** ❌ Nenhuma

**As 11 habilidades:**
| Comando | Função |
|---------|--------|
| `/replica-recon` | Reverse-engineer: screens, flows, components, data model |
| `/replica-architect` | Stack, DB schema, API planning |
| `/replica-design` | Design system: cores, tipo, spacing, components (tokens) |
| `/replica-build` | Rebuild screen by screen |
| `/replica-backend` | Auth, DB, payments, integrations |
| `/replica-test` | E2E testing, bug reports |
| `/replica-diff` | Parity score vs original |
| `/replica-entrepreneur` | Lê reviews reais dos usuários, transforma em fixes |
| `/replica-brand` | Naming, rebrand, sweep para remover original |
| `/replica-launch` | Landing page, pricing, store listing |
| `/replica-deploy` | Deploy no próprio domínio |

**Ferramentas Python (6):** imgdiff.py, parity.py, reviews.py, contrast.py, sweep.py, listing.py

**Licença:** MIT

**Autor:** Jake Schincariol (opusjake.ai)

**Status:** Ativo, skill publicada no GitHub e marketplace.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

### 3.9 WinRust (local, terceiro)

**Caminho:** `C:\Users\WFJA\orca\projects\WinRust`

**Propósito:** Taskbar, File Explorer, file search e Task Manager do Windows reimplementados em Rust: native, tiny, fast. Sem .NET, sem Electron.

**Tecnologia:** Rust (stable 1.95+, MSVC), Windows x64/ARM64, Cargo workspace, Win32 API

**Estrutura ECC:** ❌ Nenhuma

**Arquivos chave:**
- `README.md` (44 KB, traduzido para 13 idiomas) — funcionalidades, install, benchmark, contributors, roadmap, license
- `AGENTS.md` (5 KB) — regras para agentes de código
- `CHANGELOG.md` (31 KB)
- `CODE_OF_CONDUCT.md` (6 KB)
- `CONTRIBUTING.md` (6 KB)
- `CONTRIBUTORS.md` (11 KB)
- `CODE_SIGNING.md` (3 KB) — política de code signing
- `ANTHROPIC-AI-TRAINING-REFUSAL.md` (8 KB) — recusa de treino Anthropic
- `SECURITY.md` (1 KB)
- `ROADMAP.md` (53 KB, traduzido)

**Componentes:**
- Shell: topbar, ReShell, rust-explorer, rs-shell, rust-search, rs-launcher, oxid-settings, view-bar-spotify
- Apps/tools: rtaskmgr-win32, rs-du, wiztree, photoview, wintools, rust-settings, rs-wallpaper, rust-shortcuts

**Métricas:** 185× busca mais rápida, 46 MB shell memory (vs 366 MB explorer.exe), 13 estilos, 15 idiomas

**Licença:** MIT ou Apache-2.0

**Status:** Ativo, releases no GitHub, Discord ativo, SmartScreen warning (não code-signed).

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

### 3.10 Repositórios Clonados do GitHub (github-auditoria/)

#### 3.10.1 ai-business-studio

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\ai-business-studio`  
**Origem:** `wfjagara/ai-business-studio`

**Propósito:** MVP local em bootstrap — scaffold executável em desenvolvimento. Web React + Vite com CRUD local de Workspaces via API Fastify + SQLite local.

**Tecnologia:** React + Vite, Fastify (porta 3001), node:sqlite, Node ≥ 22.5

**Estrutura ECC:** ❌ Nenhuma

**Arquivos chave:** README.md com instruções de run (npm install, npm run dev, npm test, npm run build, npm run verify)

**Limites conhecidos:** sem PRD formal, sem deploy/publicação npm, branch main descendente de master, `aio-studio-bootstrap.ps1` é artefato histórico (não executar).

**Status:** MVP em desenvolvimento, sem PRD, sem deploy.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.2 aio-agent-comm

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio-agent-comm`  
**Origem:** `wfjajara/aio-agent-comm`

**Propósito:** Repositório único de comunicação entre agentes/ferramentas AIO (Orca/OpenCode, GPT web, Claude Code, OpenBot, futuras LLMs). Monorepo que consolida 3 repos via `git subtree`.

**Tecnologia:** JavaScript/Node.js, GitHub Actions CI

**Estrutura ECC:** ❌ Nenhuma

**Estrutura:**
- `bridges/gpt-openbot/` — de `wfjajara/gpt-openbot-bridge` (Canal 0 e 1)
- `bridges/ai-agent/` — de `wfjagara/ai-agent-bridge` (Canal 2)
- `comms-hub/` — de `wfjajara/aio-comms-hub` (documentação de canais)

**Workflows CI:** ci-gpt-openbot.yml (72 testes), openbot-spec.yml (webhook HMAC), notify-result.yml (Telegram/webhook), ci-ai-agent.yml (97 testes), ci-comms-hub.yml (lychee links + gitleaks)

**Regras:** contratos/specs/results imutáveis uma vez adjudicados; segredos só em GitHub Secrets/.env local.

**Status:** Ativo, monorepo de comunicação AIO.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.3 aio-comms-hub

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio-comms-hub`  
**Origem:** `wfjajara/aio-comms-hub`

**Propósito:** Índice definitivo de todos os canais de comunicação entre ferramentas AIO (Orca/OpenCode, GPT web, OpenBot, Claude/Cloud). Só documentação, sem código de pontes nem segredos.

**Tecnologia:** Documentação (Markdown), CI mínima (link check + gitleaks)

**Estrutura ECC:** ❌ Nenhuma

**Canais documentados:**
| # | Canal | Origem → Destino | Status | Última revisão |
|---|-------|------------------|--------|----------------|
| 0 | Canal local CLI | Qualquer agente local → OpenBot | funcional | 2026-12-17 |
| 1 | Canal 1 | GPT web → OpenBot | funcional | 2026-12-16 |
| 2 | Canal 2 | GPT web → Orca | funcional | 2026-12-16 |
| 3 | Canal 3 | Claude Code → OpenBot | funcional via reuso | 2026-12-17 |

**Estrutura:** CHANNELS.md, channels/ (1 pasta por canal), AGENTS.md, CONTRIBUTING.md, CHANGELOG.md, .github/workflows/

**Regra de ouro:** o hub indexa, nunca duplica contrato mutável.

**Status:** Ativo, documentação de canais AIO.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.4 aio-digital-office

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio-digital-office`  
**Origem:** `wfjajara/aio-digital-office`

**Propósito:** Repositório institucional para arquitetura global, governança, fronteiras de módulos, contratos, padrões de engenharia do ecossistema AIO Digital Office. 14 módulos funcionais (M01-M14).

**Tecnologia:** Python (unittest), PowerShell (verify.ps1), documentação governança

**Estrutura ECC:** ❌ Nenhuma

**Arquivos chave:** README.md (80+ linhas), SECURITY.md, docs/architecture/, docs/governance/, docs/operations/, tests/, scripts/verify.ps1, scripts/sync_skill_copies.ps1

**Visibilidade:** Intencionalmente pública (CEO confirmado 2026-12-13) para usar GitHub Actions grátis. Credentials nunca entram no repo (Secret Scanning + Push Protection).

**Governança:** CEO é autoridade final de aprovação. Distingue APPROVED, IMPLEMENTED, TESTED, VERIFIED, SYNCED.

**AIO Hub:** autoridade institucional transversal. Paperclip é o control plane operacional selecionado.

**Status:** Ativo, governança institucional AIO.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.5 aio-framework

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio-framework`  
**Origem:** `SynkraAI/aio-framework` (mesmo conteúdo de aiox-core)

**Propósito:** Framework AIOX (Artificial Intelligence Orchestration eXperience) de orquestração de IA. Agentes especializados, workflows, experiência CLI First. npm package `@aiox-squads/core`.

**Tecnologia:** Node.js ≥ 18, npm, MIT license

**Estrutura ECC:** ❌ Nenhuma

**Arquivos chave:** README.md (PT/EN), README.en.md, docs/pt/, docs/es/, docs/zh/, docs/README.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, LICENSE

**Princípio arquitetural:** CLI First → Observability Second → UI Third

**Compatibilidade de hooks por IDE:** Claude Code (completa), Gemini CLI (alta), Codex CLI (parcial), Cursor (sem), GitHub Copilot (sem), AntiGravity (workflow-based)

**Status:** Ativo, open source, npm publicado, codecov CI.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.6 aio-hub

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio-hub`  
**Origem:** `wfjajara/aio-hub`

**Propósito:** Command center dentro do AIO Digital Office. Repositório público dedicado para arquitetura, decisões técnicas e implementação do Hub.

**Tecnologia:** Node.js ≥ 22, Docker (PostgreSQL 18), serverless handlers, SQL migrations

**Estrutura ECC:** ❌ Nenhuma

**Estrutura:** api/ + public/, src/ (p0/ contracts/adapters, orchestrator/), db/migrations/, config/, scripts/, docs/ (architecture, governance, contracts, decisions, operations, audit), schemas/, tests/, .aiox-core/ (vendored)

**Workstream atual:** AUD9-01 — reservation and fencing for coordinated execution.

**Quickstart:** Node.js ≥ 22, Docker para PostgreSQL 18 local, `npm test` (p0 + runtime + orchestrator suites)

**Status:** Runtime/test infra presente, produção não estabelecida. ADR-002 ratificado 2026-12-13, implementação pendente.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.7 aio-private-vault

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio-private-vault`  
**Origem:** `wfjajara/aio-private-vault`

**Propósito:** Repositório privado central do ecossistema AIO: documentação interna, auditorias, inventários e evidências confidenciais. Consolidado com AIO Setup Playbook (decisão CEO 2026-12-15).

**Tecnologia:** Python scripts, documentação, GitHub Actions CI

**Estrutura ECC:** ❌ Nenhuma

**Estrutura:** 00_GOVERNANCE/, 01_AI_MEMORY/, 06_RECOVERY_AND_AUDIT/, source-repositories/<repo>/, scripts/ (playbook.py, new_entry.py, build_index.py, validate.py, prompt_flow.py, verify_orca.py), tests/, reports/daily/, .agents/ .claude/ .codex/ .cursor/ .gemini/ .kimi/ .antigravity/, .aiox-core/

**Regras obrigatórias:** visibilidade só altera com autorização CEO; nenhum agente altera visibilidade/classificação; repos públicos só conteúdo PUBLIC; segredos ativos nunca versionados; preservar originais e histórico; commit/push globais com pathspec explícito (proibido `git add .`)

**Status:** Ativo, repositório privado cofre AIO.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.8 aio-prop-control-plane-dev

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio-prop-control-plane-dev`  
**Origem:** `wfjajara/aio-prop-control-plane-dev`

**Propósito:** Control Plane de desenvolvimento do AIO Prop: BFF Next.js 15 (App Router, JavaScript) que faz proxy para Neon Auth / Neon Data API e consulta a Base Oficial (Google Sheets) para estado de sincronização.

**Tecnologia:** Next.js 15, JavaScript, Node 24, Neon Auth/Data API, Google Sheets

**Estrutura ECC:** ❌ Nenhuma

**Endpoints:** /api/health/live, /api/sync-status, /api/ops/canary, /api/a2/status, /api/a2/[resource], /api/a2-session/[resource], /api/auth/[...path], /auth-bridge

**Variáveis de ambiente:** GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY, AIO_PROP_BASE_SHEET_ID, etc.

**Limites honestos:** defaults de preview ainda no código; scripts wave2 executam signups reais sem cleanup; sem TypeScript/lint configurados.

**Status:** Desenvolvimento, fase de transição, defaults de preview ativos.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.9 aio-setup-playbook

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio-setup-playbook`  
**Origem:** `wfjajara/aio-setup-playbook`

**Propósito:** Repositório privado de recomendações de configuração, baseline e soluções de problemas para todo software. Cada entrada é reproduzível, verificável, registra proveniência.

**Tecnologia:** Python (scripts/playbook.py, new_entry.py, build_index.py, validate.py, prompt_flow.py, verify_orca.py), unittest

**Estrutura ECC:** ❌ Nenhuma

**Estrutura:** README.md, QUICK-INDEX.md, INDEX.md, registry.yaml, principles.md, profiles/<host>.md, _template/, scripts/, tests/, reports/daily/, .github/workflows/validate.yml, <software>/README.md + <tema>.md, .agents/ .claade/ .codex/ .cursor/ .gemini/ .kimi/ .antigravity/, .aiox-core/

**Convenções de recomendação:** Sintoma, Causa, Solução, Verificação, Rollback, Proveniência, Validade. Nunca registrar segredos.

**Status:** Ativo, playbook de configuração privada.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.10 aio-visual-atlas

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio-visual-atlas`  
**Origem:** `wfjagara/aio-visual-atlas`

**Propósito:** Capacidade de navegação visual e inteligência para explorar arquitetura, conhecimento, dependências, evidências e referências autorizadas do AIO Digital Office.

**Tecnologia:** Documentação, docs-only main, spike branches

**Estrutura ECC:** ❌ Nenhuma

**Status:** Bootstrap apenas. Nenhum produto executável em main. Protótipos N2/N3 vanilla em spike branches (ADR-0001).

**Estrutura:** docs/README.md, docs/architecture/ARCHITECTURE.md, docs/architecture/adr-0001-spike-freeze-and-canonical-demo.md, docs/operations/, CHANGELOG.md, CONTRIBUTING.md, SECURITY.md

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.11 aio.io

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aio.io`  
**Origem:** `wfjajara/aio.io`

**Propósito:** Placeholder declarado do espólio AIOX — sem produto executável. Nome é identidade reservada, não produto.

**Tecnologia:** Documentação apenas

**Estrutura ECC:** ❌ Nenhuma

**Layout honesto:** docs/operations/backlog.md, docs/architecture/ARCHITECTURE.md, docs/architecture/github-estate-architecture.md, .aiox-core/ (1.191 arquivos, runtime AIOX vendorizado, não é produto), src/ e test/ não existem.

**Status:** Placeholder de identidade, decisões de destino em aberto (ADRs em estado Proposed).

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.12 aiomoney

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aiomoney`  
**Origem:** `wfjajara/aiomoney`

**Propósito:** Placeholder de identidade/governança do produto AIO Money no portfólio AIO Digital Office. Sem código de produto neste repo.

**Tecnologia:** Documentação, scripts/verify.mjs (Node 24), GitHub CI

**Estrutura ECC:** ❌ Nenhuma

**Referências canônicas:** DOC-07 (Prompt Mestre Completo), DOC-00 (Índice Mestre), ADM-REG-001 (Registro Mestre), ADM-ARQ-001 (Arquitetura Documental) — todos no Notion.

**Regras de trabalho:** preservar histórico, manter separado de HUMANOVA, não importar legados sem proveniência, nunca commitar segredos/dados financeiros, distinguir APPROVED/IMPLEMENTED/TESTED/VERIFIED/SYNCED.

**Status:** Placeholder de identidade/governança, decisões canônicas no Notion.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.13 aiox-core

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\aiox-core`  
**Origem:** `SynkraAI/aiox-core` (mesmo conteúdo de aio-framework)

**Propósito:** Framework AIOX de orquestração de IA. Mesmo conteúdo que aio-framework (sucessor namespace `@aiox-squads/core`).

**Tecnologia:** Node.js ≥ 18, npm, MIT license

**Estrutura ECC:** ❌ Nenhuma

**Status:** Ativo, idêntico a aio-framework.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

#### 3.10.14 autonomous-genesis-network

**Caminho:** `C:\Users\WFJA\orca\projects\github-auditoria\autonomous-genesis-network`  
**Origem:** `wfjajara/autonomous-genesis-network`

**Propósito:** Protótipo executável (Fase 1) contendo runtime AIOX vendorizado + protótipo Python `src/agn/` (simulador sintético fail-closed, incrementos I1–I5).

**Tecnologia:** Python ≥ 3.14 (stdlib only), Node.js (npm verify gate)

**Estrutura ECC:** ❌ Nenhuma

**Suite do protótipo:** 15 testes (14 pass, 1 skip legítimo T15)

**Verificação:** npm run verify (estrutura + encoding + higiene git + guards de honestidade)

**Branches:** main (promovido após suite verde), origin/mvp/local-prototype (histórico preservado por tag)

**Relatório de auditoria interna:** removido da árvore pública, vive na branch privada `security/private-audit-docs-2026-12-13`.

**Status:** Fase 1 promovida, Fase 2 (python-tests.yml) pendente, Fase 3 (aposentadoria da branch mvp) pendente.

**Divergências ECC:** sem agents/; sem skills/; sem commands/; sem hooks/; sem CLAUDE.md

---

## 4. Análise de Divergências Estruturais ECC

### 4.1 Repositórios com estrutura ECC parcial

| Repositório | Tem | Não tem | Gap para completo |
|-------------|-----|---------|-------------------|
| gpt-openbot-bridge | agents/ | skills/, commands/, hooks/, CLAUDE.md | 4 itens |
| superpowers | skills/, hooks/ | agents/, commands/, CLAUDE.md | 3 itens |
| worldmonitor | skills/ | agents/, commands/, hooks/, CLAUDE.md | 4 itens |

### 4.2 Repositórios sem qualquer estrutura ECC (19 repos)

ai-agent-bridge, open-code-config, OpenUltron, replica-skit, WinRust, ai-business-studio, aio-agent-comm, aio-comms-hub, aio-digital-office, aio-framework, aio-hub, aio-private-vault, aio-prop-control-plane-dev, aio-setup-playbook, aio-visual-atlas, aio.io, aiomoney, aiox-core, autonomous-genesis-network

### 4.3 Somente ECC tem estrutura completa

Apenas o repositório **ECC** (o próprio) possui agents/, skills/, commands/, hooks/ e CLAUDE.md simultaneamente.

---

## 5. Observações Gerais

1. **Ecossistema AIO predominante:** 12 dos 14 repos clonados pertencem ao ecossistema AIO Digital Office (aio-*), indicando foco forte em governança, arquitetura e infraestrutura de IA corporativa.

2. **Ferramentas de desenvolvedor:** 3 repos são ferramentas para agentes/IA (ai-agent-bridge, gpt-openbot-bridge, superpowers), 1 é skill de clonagem (replica-skill), 1 é assistente pessoal (OpenUltron), 1 é shell Windows (WinRust), 1 é dashboard de inteligência (worldmonitor).

3. **Placeholders sem produto:** aio.io e aiomoney são placeholders de identidade/governança sem código executável.

4. **Nenhum repos além do ECC segue o padrão ECC completo:** Isso sugere que o padrão ECC (agents/, skills/, commands/, hooks/, CLAUDE.md) é específico deste projeto e não foi adotado pelos outros repositórios do usuário.

5. **Pasta github-auditoria mantida:** Conforme solicitação do usuário, a pasta com os 14 clones do GitHub não foi apagada.

---

### 5.1 Status da Sincronização Notion (verificado via Orca/Brave)

**Fonte:** confirmação do usuário em 28/12/2026 — a API de sincronização Notion já foi feita e a sincronização está em andamento. Navegação direta na página root realizada em 29/12/2026 via Orca computer-use (Brave, janela id:132528, --restore-window autorizado pelo usuário). Condição estabelecida: se for descoberto que a API não está funcionando, ela será refeita.

#### Repositórios com relação ao Notion

| Repositório | Relação com Notion | Sync implementado | Status |
|-------------|-------------------|-------------------|--------|
| **aio-digital-office** | Root page `411fd84a-d777-8105-9be2-d99dd7e6c1b7` ("03 - AIO DIGITAL OFFICE"); `scripts/sync_documents.py` consome Notion API | ✅ Sim | Script implementado + 24 unittest cases; Dropbox sincronizado (1849 docs); Notion sincronizado (24 docs no último run 49065501055, 2026-12-13); Box corrigido com suporte JWT — PR #78 mergeado em main (wfjajara/aio-digital-office, 29/12/2026); Google Drive ainda aguarda `GOOGLE_SERVICE_ACCOUNT_JSON` no CI; push para `main` bloqueado (PR obrigatório + check `unit-tests`) |
| **aiomoney** | Fonte canônica: DOC-07, DOC-00, ADM-REG-001, ADM-ARQ-001; gate Notion→ADR (Fase 3) | ❌ Não | Apenas referência; decisões canônicas vivem no Notion; blockers B-03/B-04 abertos; nenhuma regra financeira implementada sem o gate |
| **aio-hub** | ADRs referenciam documentos do Notion (ADR-CTO-001, AIO-TECH-CONTRACT-001, AIO-TECH-AUDIT-009) | ❌ Não | Apenas referência cruzada; nenhum ADR autorizado sem readback do Notion |
| **ai-business-studio** | MCP/notion apenas no catálogo `.aiox-core` (vendorizado, não configurado) | ❌ Não | Não configurado |
| Outros 10 repos | Sem referência ao Notion | ❌ Não | Não aplicável |

#### Conexão Notion API (verificada na página de desenvolvedor)

- **Conexão:** "AIO All-Repos Sync" (https://app.notion.com/developers/connections/42efd84a-d777-81d3-9ce6-00276866878b)
- **ID do cliente:** `42ed872b-594c-8198-89eb-00376e1c9ce4`
- **Funções ativas:** Ler, Atualizar, Inserir conteúdo (todas "on")
- **Espaço:** `4aefd84a-d777-8153-ac48-000351f20537`
- **Agentes adicionados:** nenhum
- **Token:** `NOTION_TOKEN` via env var

#### Página root verificada (03 — AIO DIGITAL OFFICE)

- **URL:** https://app.notion.com/p/03-AIO-DIGITAL-OFFICE-411fd84ad77781059be2d99dd7e6c1b7
- **Título:** 03 — AIO DIGITAL OFFICE
- **Backlinks:** 4 páginas fazem link para esta página
- **Conteúdo visível:**
  - Prazo: relatórios de presença de Box e Google Drive até 11:00; não atribuir prazo/obrigação nova ao AG-09
  - Incompatibilidade anterior: considerada RESOLVIDA pelo CEO; não reabrir como pendência
  - TESTADO / VERIFICADO: execução ponta a ponta da v2 e readback da primeira gravação pelo Dropbox Steward ainda dependem de evidência operacional posterior
  - Próximo gate aprovado — avaliação operacional somente leitura
  - CEO autorizou avançar para a avaliação operacional da arquitetura de agentes, usando a auditoria da Área 01 como caso de validação

#### Escopo proposto (6 itens, na página root)

| # | Item | Status |
|---|------|--------|
| 1 | AG-09: produzir matriz e relatório localmente, com proveniência, classificação e limites explícitos | Pendente |
| 2 | Box Steward: publicar relatório de presença no prazo de 11:00 e fornecer evidência de entrega | Pendente |
| 3 | Google Drive Steward: publicar relatório de presença no prazo de 11:00 e fornecer evidência de entrega | Pendente |
| 4 | Dropbox Steward: receber os resultados e realizar, como único agente escritor autorizado neste fluxo, os registros em 99 e PENDENCIAS-ABERTAS.md; comprovar readback | Pendente |
| 5 | AG-17: revisar independentemente evidências, classificação, responsabilidades e consistência do resultado | Pendente |
| 6 | Coordenação: demonstrar rastreabilidade da origem do relatório até o registro final, sem escrita duplicada, responsabilidade ambígua ou promoção automática de conteúdo a canônico | Pendente |

#### Critério de conclusão

Evidência individual de cada agente, horários/entregas observados, confirmação de recebimento, readback da gravação do Dropbox Steward e revisão de AG-17. Distinguir execução reportada, TESTED e VERIFIED. Qualquer falha deve ser classificada como skill, rotina, permissão, capacidade ou coordenação, sem criar nova skill/rotina automaticamente.

#### Limites declarados na página root

A avaliação é somente leitura quanto às fontes, exceto a gravação documental já atribuída ao Dropbox Steward em 99 e PENDENCIAS-ABERTAS.md. **Não autoriza mover, excluir, renomear, sobrescrever, converter, sincronizar ou reorganizar arquivos.** Não amplia permissões nem cria novas rotinas.

#### Estado do gate

APPROVED para avaliação; DISPATCHED não confirmado; IMPLEMENTED/TESTED/VERIFIED aguardando evidências.

#### Infraestrutura de sync existente (`aio-digital-office`)

- **Script:** `scripts/sync_documents.py` (1.191 linhas, Python)
- **Provedores suportados:** Notion, Dropbox, Box, Google Drive
- **Config:** `config/document-sync.yaml` com política fail-closed (`sha256_allowlist`)
- **Output:** `docs/sources/<provedor>/` (ex: `docs/sources/notion/page.md`)
- **Testes:** `tests/test_sync_documents.py` (24 casos unittest, mockando APIs externas)
- **Token Notion:** `NOTION_TOKEN` via env var
- **Limite de arquivo:** 90 MiB (margem de segurança abaixo do limite de 100 MiB do GitHub)
- **Publicação:** deny-by-default; apenas caminhos com SHA-256 pré-aprovados são publicados

#### Condição de refazer

Se a sincronização Notion for descoberta como não funcionando, os pontos a revisar:
1. `NOTION_TOKEN` configurado corretamente?
2. SHA-256 em `config/document-sync.yaml` batem com o conteúdo real do Notion?
3. Box corrigido — suporte JWT mergeado em main (PR #78, 29/12/2026); Google Drive ainda aguarda `GOOGLE_SERVICE_ACCOUNT_JSON` no CI
4. Push para `main` bloqueado por PR obrigatório + check `unit-tests`

---

## 6. Pendências

| Item | Status | Detalhes |
|------|--------|----------|
| Commit `auditoria-relatorio-detalhado.md` | Pendente | Arquivo está untracked no working tree |
| Merge PR #4606 (`affaan-m/ECC`) | Pendente | Aguarda mantenedor com write access; usuário `wfjajara` tem 403 no push direto |
| Auditoria de conteúdo profunda | Completa | Este relatório cobre todos os 23 repos com revisão qualitativa |
| Status sincronização Notion | Verificado | Conexão ativa (token, funções Ler/Atualizar/Inserir "on"); página root "03 — AIO DIGITAL OFFICE" lida via Orca/Brave em 29/12/2026; 6 itens de escopo pendentes na página root |

---

*Fim do relatório. Gerado automaticamente a partir da leitura direta de README, AGENTS.md, package.json e arquivos de configuração de cada repositório.*