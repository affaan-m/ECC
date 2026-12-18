# Información del proyecto — ECC

Ruta: `/Users/isaacromero/Open Code Proyectos/ECC`

## 1. Descripción general

ECC (Everything Claude Code) es un sistema operativo de agentes y una caja de herramientas para asistentes de programación con IA. Permite que un agente planifique antes de construir, verifique cambios con pruebas, revise su propio trabajo desde un contexto nuevo, recuerde lo que importa y convierta victorias repetidas en habilidades y flujos de trabajo reutilizables.

> Optimiza la ventana de contexto. Persiste todo lo demás.

ECC es de código abierto bajo la licencia MIT. Funciona mejor con Claude Code, tiene rutas de plugin nativas para Codex y Qoder, y ofrece adaptadores con capacidad limitada para Cursor, OpenCode, Gemini, Zed, GitHub Copilot, Antigravity, Qwen y otros entornos de trabajo.

- **Versión:** 2.2.3
- **Lanzamiento actual:** 2.2.3 (2026-10-01)
- **Autor:** Affaan Mustafa
- **Licencia:** MIT
- **Repositorio:** `git+https://github.com/affaan-m/ECC.git`
- **Página web:** https://ecc.tools
- **Sitio web del proyecto:** https://github.com/affaan-m/ECC
- **Idiomas del README:** inglés, árabe, portugués (Brasil), chino simplificado, chino tradicional, japonés, coreano, turco, ruso, vietnamita, alemán, español, ucraniano, polaco, bengalí, italiano.

## 2. Componentes incluidos

| Componente | Cantidad | Qué ofrece |
|------------|----------|------------|
| Agentes | 72 | Planificación, revisión, reparación de builds, seguridad, arquitectura y trabajo de dominio |
| Habilidades | 328 | TDD, investigación, seguridad, docs, frontend, datos, ML, operaciones y más |
| Comandos | 99 (shims mantenidos) | Puntos de entrada convenientes mientras ECC se mueve a una superficie basada en habilidades |
| Hooks y memoria | Runtime | Aplicación, resúmenes de sesión, aprendizaje continuo, instintos y controles de contexto |
| Reglas | Selectivas | Estándares siempre cargados que eliges por lenguaje o proyecto |
| AgentShield | Incluido | Escaneo de prompts, hooks, configuración MCP, permisos, secretos y archivos de agentes |

## 3. Estructura del repositorio

```
ECC/
|-- agents/           # 72 subagentes especializados para delegación
|-- skills/           # 328 flujos de trabajo reutilizables cargados bajo demanda
|-- commands/         # 99 shims de comandos slash mantenidos
|-- rules/            # estándares comunes y específicos por lenguaje
|-- hooks/            # automatización en tiempo de ejecución y aplicación
|-- scripts/          # scripts multiplataforma de Node.js
|-- .claude-plugin/   # manifiesto de plugin y marketplace de Claude Code
|-- .codex/           # configuración de referencia y roles de agente de Codex
|-- .opencode/        # plugin, comandos e instrucciones de OpenCode
|-- .cursor/          # reglas de Cursor y adaptador de hooks
|-- docs/             # guías públicas de instalación, arquitectura y operación
|-- mcp-configs/      # configuraciones de servidores MCP
|-- tests/            # suite de pruebas
|-- ecc_dashboard.py  # escritorio GUI (Tkinter)
```

### Estructura anotada de componentes

```
|-- .claude-plugin/   # plugin y manifiestos de marketplace
|   |-- plugin.json         # metadatos del plugin y rutas de componentes
|   |-- marketplace.json    # catálogo de marketplace para /plugin marketplace add
|
|-- agents/           # subagentes especializados para delegación
|   |-- planner.md           # planificación de implementación de características
|   |-- architect.md         # decisiones de diseño de sistema
|   |-- tdd-guide.md         # desarrollo dirigido por pruebas
|   |-- code-reviewer.md     # calidad y revisión de seguridad
|   |-- security-reviewer.md # análisis de vulnerabilidades
|   |-- build-error-resolver.md
|   |-- e2e-runner.md        # pruebas E2E de Playwright
|   |-- refactor-cleaner.md  # limpieza de código muerto
|   |-- doc-updater.md       # sincronización de documentación
|   |-- docs-lookup.md       # búsqueda de documentación/API
|   |-- chief-of-staff.md    # triaje de comunicación y borradores
|   |-- loop-operator.md     # ejecución de bucle autónomo
|   |-- harness-optimizer.md # ajuste de configuración de entorno de trabajo
|   |-- cpp-reviewer.md      # revisión de código C++
|   |-- cpp-build-resolver.md # resolución de errores de build C++
|   |-- fsharp-reviewer.md   # revisión de código F# funcional
|   |-- go-reviewer.md       # revisión de código Go
|   |-- go-build-resolver.md # resolución de errores de build Go
|   |-- kotlin-reviewer.md   # revisión de código Kotlin/Android/KMP
|   |-- kotlin-build-resolver.md # resolución de errores de build Kotlin/Gradle
|   |-- harmonyos-app-resolver.md # desarrollo de apps HarmonyOS/ArkTS
|   |-- ruby-reviewer.md     # revisión de código Ruby/Rails
|   |-- rust-reviewer.md     # revisión de código Rust
|   |-- rust-build-resolver.md # resolución de errores de build Rust
|   |-- pytorch-build-resolver.md # errores de entrenamiento PyTorch/CUDA
|   |-- mle-reviewer.md      # revisión de pipelines de ML en producción
|   |-- typescript-reviewer.md # revisión de código TypeScript/JavaScript
|   |-- java-reviewer.md     # revisión de código Java/Spring Boot
|   |-- java-build-resolver.md # errores de build Java/Maven/Gradle
|   |-- ... (72 agentes en total)
|
|-- skills/           # definiciones de flujos de trabajo y conocimiento de dominio
|   |-- coding-standards/           # mejores prácticas por lenguaje
|   |-- backend-patterns/           # patrones de API, base de datos y caché
|   |-- frontend-patterns/          # patrones de React y Next.js
|   |-- frontend-slides/            # decks de presentación HTML y flujo de trabajo PPTX-to-web
|   |-- article-writing/            # escritura de larga extensión en una voz proporcionada
|   |-- content-engine/             # contenido multiplataforma y flujos de trabajo de reutilización
|   |-- market-research/            # investigación de mercado, competencia e inversores con atribución de fuentes
|   |-- ... (328 habilidades en total)
|
|-- commands/         # entrada de slash mantenida; preferir skills/
|   |-- plan.md             # /plan - Planificación de implementación
|   |-- code-review.md      # /code-review - Revisión de calidad
|   |-- issue-review.md     # /issue-review - Revisión de issue de GitHub
|   |-- build-fix.md        # /build-fix - Corrige errores de build
|   |-- refactor-clean.md   # /refactor-clean - Eliminación de código muerto
|   |-- quality-gate.md     # /quality-gate - Puerta de verificación
|   |-- learn.md            # /learn - Extrae patrones durante la sesión
|   |-- ... (99 comandos en total)
|
|-- legacy-command-shims/ # archivo opt-in para shims retirados como /tdd y /eval
|
|-- rules/            # pautas que siempre se siguen (copiar a ~/.claude/rules/ecc/)
|   |-- README.md            # descripción general de la estructura y guía de instalación
|   |-- common/              # principios independientes del lenguaje
|   |-- typescript/          # TypeScript/JavaScript específico
|   |-- python/              # Python específico
|   |-- golang/              # Go específico
|   |-- swift/               # Swift específico
|   |-- php/                 # PHP específico
|   |-- arkts/               # HarmonyOS / ArkTS específico
|
|-- hooks/            # automatizaciones basadas en desencadenantes
|   |-- README.md                 # documentación de hooks, recetas y guía de personalización
|   |-- hooks.json                # toda la configuración de hooks (PreToolUse, PostToolUse, Stop, etc.)
|   |-- memory-persistence/       # hooks del ciclo de vida de la sesión
|   |-- strategic-compact/        # sugerencias de compactación
|
|-- scripts/          # scripts multiplataforma de Node.js
|   |-- lib/                     # utilidades compartidas
|   |-- hooks/                   # implementaciones de hooks
|   |-- ... (scripts de instalación, reparación, sincronización, orquestación y comprobación)
|
|-- tests/            # suite de pruebas
|   |-- lib/                     # pruebas de librerías
|   |-- hooks/                   # pruebas de hooks
|   |-- run-all.js               # ejecutar todas las pruebas
|
|-- contexts/         # inyección dinámica de contextos del sistema (Longform Guide)
|   |-- dev.md              # contexto de modo de desarrollo
|   |-- review.md           # contexto de modo de revisión de código
|   |-- research.md         # contexto de modo de investigación/exploración
|
|-- examples/         # configuraciones y sesiones de ejemplo
|   |-- CLAUDE.md             # ejemplo de configuración a nivel de proyecto
|   |-- ... (configuraciones reales de SaaS, microservicios Go, Django, Laravel, Rust)
|
|-- mcp-configs/      # configuraciones de servidores MCP
|   |-- mcp-servers.json    # GitHub, Supabase, Vercel, Railway, etc.
```

## 4. Instalación

### Método recomendado: configuración guiada universal

ECC 2.2 incluye configuración guiada de paquetes para Claude Code, Codex y Kimi Code. Requiere Node.js 18 o superior. La configuración del plugin de Claude Code también requiere Git y Claude Code 2.1 o superior en `PATH`.

```bash
npx ecc-universal@2.2.3 setup
```

Opciones por gestor de paquetes:

| Gestor de paquetes | Comando de configuración guiada |
|--------------------|---------------------------------|
| npm / npx | `npx ecc-universal@2.2.3 setup` |
| pnpm | `pnpm dlx ecc-universal@2.2.3 setup` |
| Yarn 2+ | `yarn dlx ecc-universal@2.2.3 setup` |
| Bun | `bunx ecc-universal@2.2.3 setup` |

Para instalar varios entornos de trabajo en un flujo revisado:

```bash
npx ecc-universal@2.2.3 install --guided \
  --harness claude --harness codex --harness kimi \
  --claude-scope local --claude-hooks standard \
  --profile core --yes
```

### Instalación por entorno de trabajo

| Entorno de trabajo | Comando de instalación | Notas |
|--------------------|------------------------|-------|
| Claude Code | `./install.sh --profile minimal --target claude` | Plugin nativo `ecc@ecc` |
| Codex | `codex plugin marketplace add affaan-m/ECC` | Ciclo de vida nativo de plugin de Codex |
| Qoder | `qoder plugins validate . --strict` y `qoder plugins install .` | Reutiliza skills, agentes y comandos canonicos |
| Cursor | `./install.sh --profile minimal --target cursor` | Adaptador local de proyecto `.cursor/` |
| Gemini CLI | `./install.sh --profile minimal --target gemini` | Config local de proyecto `.gemini/` |
| Zed | `./install.sh --profile minimal --target zed` | Adaptador local de proyecto `.zed/` |
| OpenCode | `npm install && npm run build:opencode && ./install.sh --profile full --target opencode --enable-hooks` | Construye payload de plugin antes del install completo |
| Hermès | `./install.sh --profile minimal --target hermes` | Ver guía de configuración de Hermes |
| OpenClaw | `./install.sh --profile minimal --target openclaw` | Install gestionado en directorio home |
| Kimi Code CLI | `./install.sh --profile minimal --target kimi` | Install local de proyecto `.kimi-code/` |
| Mistral Vibe | `./install.sh --target mistral-vibe --skills tdd-workflow` | Install local de proyecto `.vibe/skills/` |
| CodeBuddy | `./install.sh --profile minimal --target codebuddy` | Install local de proyecto `.codebuddy/` |
| JoyCode | `./install.sh --profile minimal --target joycode` | Install local de proyecto `.joycode/` |
| GitHub Copilot | `./install.sh --profile full --target copilot` | Skills en `.github/skills/` y agentes en `.github/agents/` |
| Antigravity (home) | `./install.sh --target antigravity-home --profile core --enable-hooks` | Plugin global experimental |
| Antigravity (proyecto) | `./install.sh --target antigravity --profile minimal` | Adaptador local de proyecto `.agents/` |

> No apiles métodos de instalación en el mismo entorno de trabajo.

### Perfiles de instalación

- **Minimal:** reglas, agentes, comandos, configuración de plataforma y flujos de trabajo principales sin runtime de hooks.
- **Core:** perfil normal con hooks desactivados.
- **Full:** incluye el runtime automático de hooks (`--enable-hooks`).

### Comandos CLI principales de ECC

| Comando | Descripción |
|---------|-------------|
| `ecc setup` | Configuración guiada |
| `ecc install` | Instalación de componentes/perfiles |
| `ecc list-installed` | Lista lo instalado |
| `ecc doctor` | Diagnóstico de salud de la instalación |
| `ecc repair` | Reparación de instalación |
| `ecc uninstall` | Desinstalación |
| `ecc feedback` | Formulario de problema, feedback y función |
| `ecc consult "texto"` | Asesor de componentes que coinciden con tu trabajo |
| `ecc ito find` | Envía una RFQ autenticada a través del CLI de Itô |
| `ecc ito login` / `ecc ito auth` / `ecc ito status` | Gestión de credenciales y estado de Itô |

## 5. Scripts principales del proyecto (`package.json`)

Scripts de Node.js disponibles:

- `welcome` — mensaje de bienvenida tras la instalación
- `lint` — ejecuta ESLint y markdownlint
- `test` — valida agentes, comandos, reglas, habilidades, hooks, manifiestos, catálogo y ejecuta la suite de pruebas
- `test:js` — ejecuta `node tests/run-all.js`
- `test:python` — pruebas de Python con unittest y pytest
- `coverage` — cobertura con c8 (umbral 80 %)
- `build:opencode` — construye el payload del plugin de OpenCode
- `dashboard` — lanza la GUI de escritorio (Tkinter)
- `dashboard:web` — dashboard web
- `control:pane` — panel de control
- `platform:audit` — auditoría de plataforma
- `security:ioc-scan` — escaneo de IOC de cadena de suministro
- `orchestrate:status` / `orchestrate:worker` / `orchestrate:tmux` — orquestación de agentes

## 6. Dependencias principales

**Dependencias de producción (Node.js):**

| Paquete | Versión |
|---------|---------|
| @iarna/toml | 2.2.5 |
| ajv | 8.20.0 |
| js-yaml | 5.5.0 |
| sql.js | 1.16.0 |
| zod | 4.6.7 |

**Dependencias de desarrollo:**

| Paquete | Versión |
|---------|---------|
| @eslint/js | 9.39.2 |
| @opencode-ai/plugin | 1.4.3 |
| @types/node | 26.6.6 |
| @x402/core | 2.31.0 |
| @x402/evm | 2.31.0 |
| @x402/express | 2.31.0 |
| c8 | 11.0.0 |
| eslint | 10.15.0 |
| express | 4.22.3 |
| globals | 17.14.0 |
| jsonc-parser | 3.3.1 |
| markdownlint-cli | 0.50.0 |
| typescript | 6.0.3 |

**Python (`pyproject.toml`) — `llm-abstraction`:**

- Nombre: llm-abstraction, versión 0.1.0
- Descripción: capa de abstracción de LLM agnóstica al proveedor
- Python >= 3.11
- Dependencias: anthropic>=0.120.2, openai>=2.34.0
- Dev: httpx, httpx2, pytest, pytest-asyncio, pytest-cov, pytest-mock, ruff, mypy, pyyaml

**Binarios expuestos:** `ecc`, `ecc-control-pane`, `ecc-install`, `ecc-memory-mcp`, `ecc-plan-canvas`, `ecc-ui-canvas`, `ecc-universal`.

Gestor de paquetes: yarn@4.9.2. Motor Node.js: >=18.

## 7. Cómo empezar a usar ECC

| Qué estás haciendo | Comenzar aquí |
|--------------------|---------------|
| Construir una característica | `/ecc:plan "describir la característica"`, luego `tdd-workflow` |
| Corregir un bug | Reproducirlo con una prueba que falle, luego `tdd-workflow` |
| Revisar código nuevo | `/code-review` para una revisión en contexto nuevo |
| Triar un issue de GitHub | `/ecc:issue-review <numero>` |
| Reparar un build | `/build-fix` |
| Limpiar una base de código | `/refactor-clean` |
| Verificar presión de contexto | `/context-budget` |
| Terminar una sesión larga | `/save-session` o `/learn-eval` |
| Reanudar más tarde | `/resume-session` |
| Auditar configuración de agentes | `/security-scan` o `agentshield scan --path .` |

**Principios fundamentales:**

1. Agent-First — Delegar a subagentes especializados para tareas de dominio
2. Test-Driven — Escribir pruebas antes de la implementación, cobertura 80 %+ requerida
3. Security-First — Nunca comprometer la seguridad; validar todas las entradas
4. Immutability — Siempre crear nuevos objetos, nunca mutar los existentes
5. Plan Before Execute — Planificar características complejas antes de escribir código

**Flujo de desarrollo:** Plan → TDD → Review → Capturar conocimiento → Commit (formato de commits convencionales: `<tipo>: <descripción>`).

## 8. Modelos y endpoints personalizados

ECC funciona a través de la configuración normal de cada entorno de trabajo. Se puede usar un proveedor oficial, un endpoint de API personalizado o un modelo autoalojado sin cambiar los flujos de trabajo de ECC.

Ejemplo de gateway mínimo para Claude Code:

```bash
export ANTHROPIC_BASE_URL=https://tu-gateway.example.com
export ANTHROPIC_AUTH_TOKEN=tu-token
claude
```

## 9. Itô compute (puente CLI)

`ecc ito` delega al CLI de Itô instalado por separado; ECC no mantiene un segundo cliente de API. Operaciones disponibles: `ecc ito login`, `ecc ito auth`, `ecc ito find`, `ecc ito status` y el separado `ecc ito evals` (con restricciones de modo live).

- `find` envía una RFQ autenticada en vivo. No reserva capacidad.
- El paquete `ito-compute-cli` está actualmente no publicado. Construirlo localmente desde el runtime de Itô bajo `cli/ito-compute-cli`, ejecutar `npm ci` y `npm run check`, luego configurar `ECC_ITO_CLI_EXECUTABLE` a la ruta absoluta `dist/bin/ito.js` de esa compilación.
- Los tokens de dispositivo usan macOS Keychain por defecto.

## 10. Conceptos clave

### Agentes
Subagentes que manejan tareas delegadas con alcance limitado. Ejemplos: planner (planificación de implementación), architect (diseño de sistema), tdd-guide (TDD), code-reviewer (calidad y seguridad), security-reviewer (vulnerabilidades), build-error-resolver (errores de build), e2e-runner (pruebas E2E), refactor-cleaner (código muerto), doc-updater (documentación).

### Habilidades
Surface canónico de flujos de trabajo. Cada skill es un archivo markdown con secciones de cuándo usarlo, cómo funciona y ejemplos. Se cargan bajo demanda.

### Hooks
Automatizaciones basadas en desencadenantes (PreToolUse, PostToolUse, Stop, etc.). Incluyen persistencia de memoria de sesión, compactación estratégica y puertas de contexto.

### Reglas
Pautas siempre cargadas que eliges por lenguaje o proyecto. Estructura: `common/` (principios independientes del lenguaje), `typescript/`, `python/`, `golang/`, `swift/`, `php/`, `arkts/`.

### MCP
Configuraciones de servidores MCP en `mcp-configs/mcp-servers.json` (GitHub, Supabase, Vercel, Railway, etc.). Los installs de plugin de Claude no auto-habilitan las definiciones MCP de ECC para evitar nombres de herramientas MCP demasiado largos en gateways estrictos de terceros.

### Comandos
99 shims de entrada de slash mantenidos. La superficie canónica a largo plazo son las skills. Los comandos permanecen como puntos de entrada convenientes y shims de compatibilidad.

### Contexto
Inyección dinámica de contextos del sistema (Longform Guide): `dev.md`, `review.md`, `research.md`.

## 11. Dashboard GUI

Lanzar el escritorio para explorar visualmente los componentes de ECC:

```bash
npm run dashboard
# o
python3 ./ecc_dashboard.py
```

Características: pestañas de Agentes, Habilidades, Comandos, Reglas, Configuración; tema claro/oscuro; personalización de fuente; búsqueda y filtrado de componentes.

## 12. Desinstalación / reparación

```bash
npx ecc-universal@2.2.3 list-installed
npx ecc-universal@2.2.3 doctor
npx ecc-universal@2.2.3 repair
npx ecc-universal@2.2.3 uninstall --dry-run
npx ecc-universal@2.2.3 uninstall
```

Desde un checkout de origen, usar `node scripts/ecc.js <comando>` o `node scripts/uninstall.js`.

## 13. Recursos adicionales

- [CHANGELOG.md](CHANGELOG.md) — historial completo de cambios
- [CONTRIBUTING.md](CONTRIBUTING.md) — guía de contribución (agentes, skills, comandos, hooks)
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — código de conducta
- [SECURITY.md](SECURITY.md) — política de seguridad
- [SOUL.md](SOUL.md) — identidad del proyecto
- [AGENTS.md](AGENTS.md) — instrucciones de agente para Claude Code
- [CLAUDE.md](CLAUDE.md) — guía de Claude Code para este repositorio
- [COMMANDS-QUICK-REF.md](COMMANDS-QUICK-REF.md) — referencia rápida de comandos

---
*Documento generado automáticamente a partir del contenido del repositorio ECC.*

