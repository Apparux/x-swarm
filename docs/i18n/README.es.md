<p align="center">
  <img src="../../assets/logo.svg" alt="Logotipo de X-Swarm" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Plugin de orquestación de enjambre multiagente entre proveedores para Antigravity</strong><br/>
  Diseño a ciegas · Auditoría adversarial red-team · Git worktrees aislados · Tablero Sidecar nativo · Espera inactiva con cero tokens
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <a href="README.pt-BR.md">Português (BR)</a> | <a href="README.ru.md">Русский</a> | <strong>Español</strong> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Descripción general

**X-Swarm** (`v0.10.0`) es un plugin de [Antigravity](https://antigravity.google) + interfaz Sidecar nativa (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) que orquesta agentes de programación de distintos proveedores (**Antigravity CLI `agy`**, **Claude Code `claude`** y **Codex CLI `codex`**) sobre un tablero de mensajes append-only compartido en SQLite WAL y un servidor MCP stdio unificado.

Cada rol —**Coordinator**, **Workers** y **Verifiers**— puede asignarse libremente o intercambiarse en caliente entre proveedores, respaldado por autodescubrimiento de capacidades CLI locales, compuertas estrictas de auditoría por primeros principios, Git worktrees aislados y reactivaciones con reanudación de sesión mediante `@mention`.

## Características principales

- **Plantilla intercambiable en caliente entre proveedores (`agy` / `claude` / `codex`)**
  - Despliega dinámicamente workers y verifiers con nombre bajo demanda (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) usando un grupo de rotación entre proveedores, o carga plantillas YAML declarativas (`.x-swarm/roster.yaml`, `roster.yaml` o `presets/full-roster.yaml`).
  - Cambia en vivo el proveedor, el modelo o el nivel de esfuerzo de razonamiento de cualquier miembro inactivo desde MCP o desde la UI de Sidecar (los cambios dentro del mismo proveedor conservan el `session_id`; los cambios entre proveedores reinician limpiamente el estado de sesión y los ajustes de esfuerzo incompatibles).
  - Ejecuta cualquier proveedor (`agy`, `claude` o `codex`) como **Coordinator** mediante el ejecutor CLI independiente (`npm run coordinate`) o directamente desde la pestaña `Members` de Sidecar.
- **Autodescubrimiento de CLI local y ajuste de esfuerzo de razonamiento por modelo**
  - Inspecciona automáticamente las configuraciones locales sin codificar modelos obsoletos ni exponer credenciales:
    - **`agy`**: lee `~/.gemini/antigravity-cli/settings.json` + `agy models` (en caché con actualización en segundo plano single-flight), agrupando variantes con esfuerzo integrado por familia (p. ej., `gemini-4-neon-*`) y deshabilitando controles de esfuerzo para modelos sin niveles (p. ej., variantes de Orchestrator).
    - **`claude`**: extracción estricta por lista blanca desde `~/.claude/settings.json` (`model`, mapeos de alias `ANTHROPIC_DEFAULT_*_MODEL` y `effortLevel` por modelo), estrictamente acotada a los niveles soportados por Claude (`low`–`max`, nunca `none`). Nunca lee ni expone tokens ni URLs base.
    - **`codex`**: lee `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, emparejando exactamente los `supported_reasoning_levels` por modelo (incluidos `ultra` y `persistent` cuando están soportados).
  - Los valores predeterminados integrados dejan el modelo y el esfuerzo sin configurar (`null`), de modo que cada driver hereda de forma transparente tu configuración CLI local salvo que se sobrescriba explícitamente.
- **Diseño a ciegas y control de compuertas con auditoría adversarial**
  - **Aislamiento ciego reforzado por SQL** (`DESIGN_BLIND`): los workers envían borradores mediante `blind_submit` (`blind_locked = 1`), invisibles para sus pares hasta que todos los miembros esperados envían su propuesta y el coordinator dispara un `blind_reveal` atómico.
  - **Verifiers de modo dual**:
    - **`readonly` (V1)**: falsación estática de diffs y por primeros principios —sin escrituras de archivos ni comandos de shell.
    - **`verify` (V2)**: ejecución de pruebas y regresiones sobre el worktree de un worker específico (`target_member_id`) —bloquea ediciones de archivos de negocio en los tres CLIs y toma instantáneas de `HEAD` + `git status` antes y después de la ejecución para detectar contaminación del espacio de trabajo.
  - **Veredictos de cuatro estados y disyuntor de 3 rondas**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` y `APPROVE`. Alcanzar 3 rondas distintas con `ACCEPT_FIX` en una misma etapa pasa automáticamente el enjambre a `HALTED` y bloquea todos los despachos posteriores.
  - **Cumplimiento mediante Stop-Hook**: `hooks/stop-audit-check.mjs` impide la finalización prematura cuando falta `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, la integración limpia de worktrees o `swarm_finish`.
- **Git Worktrees paralelos y aislados**
  - Cada worker en modo `write` opera en su propio checkout `.x-swarm/wt/<swarm_id>/<member_id>` sobre la rama `x-swarm/<swarm_id>/<member_id>`, evitando colisiones de archivos durante la ejecución en paralelo.
  - `swarm_finish` verifica ambas aprobaciones de auditoría, el estado limpio de los worktrees y la integración mediante `git merge` o `git cherry-pick` equivalente antes de eliminar los worktrees y marcar `COMPLETED`.
- **Espera inactiva con cero tokens y reanudación de sesión por `@mention`**
  - Los procesos hijos de los agentes finalizan inmediatamente después de cada turno (0 tokens en espera, sin bucles daemon persistentes).
  - Reanuda conversaciones previas exactas mediante `agy --conversation`, `claude --resume` y `codex exec resume`.
  - Los mensajes públicos del tablero analizan menciones `@member_id` (ignorando correos electrónicos y automenciones) y pueden despertar y reanudar automáticamente a los miembros mencionados desde el editor de Sidecar, `swarm_dispatch(wake_mentions=true)` o `swarm_wake_mentions`, acotados por límites de saltos y protecciones de solo lectura en `PRE_AUDIT`.
- **Transmisión de actividad en vivo y tablero Sidecar nativo**
  - El analizador de streaming en tiempo real (`src/drivers/activity.ts`) extrae acciones de herramientas en vivo (`Reading`, `Editing`, `Running`, `Searching`) y fragmentos de razonamiento de los flujos de `agy`, `claude` y `codex`.
  - UI de Sidecar sin bundler y con estilo nativo, organizada en 6 pestañas: **Overview** (visualización pixelada del enjambre, rastreador de etapas, disyuntor de auditoría), **Board** (búsqueda, filtros, comparación de borradores a ciegas, veredictos, compositor `@mention`), **Members** (edición en vivo de la plantilla, sincronización de catálogo local, ejecución de coordinator), **Graph** (topología + reproducción paso a paso de la línea temporal), **Diff** (commits en vivo por worktree y diffs coloreados por sintaxis) y **Raw** (instantánea SQLite segmentada de solo lectura).

---

## Arquitectura

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Vista general de la arquitectura de X-Swarm" width="100%" />
</p>

## Vista previa del tablero Sidecar

Integrado de forma nativa en el panel lateral auxiliar de Antigravity (`AUX_PANE`) con actualizaciones SSE en vivo, estado del enjambre en abejas pixeladas y 6 vistas interactivas (haz clic en cualquier imagen para ver la resolución completa 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Pestaña Overview" width="100%" /><br/>
      <strong>Overview · Etapas y actividad en vivo</strong><br/>
      <sub>Indicador de fases, telemetría de herramientas en streaming, hilos de trabajo y compuertas de auditoría</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Pestaña Board" width="100%" /><br/>
      <strong>Board · Borradores a ciegas y veredictos</strong><br/>
      <sub>Comparación atómica tras revelación ciega, enrutamiento <code>@mention</code> y dictámenes red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Pestaña Members" width="100%" /><br/>
      <strong>Members · Plantilla multiproveedor</strong><br/>
      <sub>Modos <code>write</code> / <code>readonly</code> / <code>verify</code>, worktrees aislados y sesiones en vivo</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Catálogo local y valores predeterminados por rol" width="100%" /><br/>
      <strong>Catalog · Autodescubrimiento local</strong><br/>
      <sub>Inspección automática de configs de <code>agy</code> / <code>claude</code> / <code>codex</code> con ajuste de esfuerzo por modelo</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Topología del enjambre y reproducción" width="100%" /><br/>
      <strong>Graph · Topología Hive y reproducción</strong><br/>
      <sub>Vistas Hive / Mentions, enlaces de veredictos y selector de línea temporal paso a paso</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Rastreador de Worktree Diff" width="100%" /><br/>
      <strong>Diff · Rastreador de Worktree en vivo</strong><br/>
      <sub>Historial de commits por rama, estadísticas +/- y diffs unificados con resaltado de sintaxis</sub>
    </td>
  </tr>
</table>

---

## Etapas y compuertas del flujo de trabajo

| Etapa | Propósito | Compuerta / Garantía |
|---|---|---|
| **1. `DESIGN_BLIND`** | Propuestas independientes en paralelo de workers de distintos proveedores | Los borradores permanecen con `blind_locked = 1` en SQLite hasta que todos los miembros esperados envían el suyo; un `blind_reveal` atómico desbloquea todos los borradores a la vez. |
| **2. `PRE_AUDIT`** | Revisión adversarial del plan antes de escribir código de negocio | El coordinator registra decisiones individuales de `cast_verdict` (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Los despachos de escritura permanecen bloqueados hasta que el coordinator emite `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | Programación en paralelo en Git worktrees aislados | Un worktree por cada worker `write` (`.x-swarm/wt/<swarm_id>/<member_id>`). Los comentarios del usuario se retransmiten literalmente mediante `swarm_resume_feedback` usando el `session_id` guardado. |
| **4. `FINAL_AUDIT`** | Inspección real del diff (`V1`) + regresión de pruebas en el worktree objetivo (`V2`) | Los verifiers inspeccionan `get_worktree_diff` y/o ejecutan pruebas en modo `verify` (`target_member_id`). Requiere `FINAL_AUDIT APPROVE` del coordinator estrictamente después de `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick a la rama objetivo, ejecución de regresión y limpieza | `swarm_finish` verifica la integración de ramas y los checkouts limpios antes de eliminar worktrees/ramas. Cualquier etapa que alcance 3 rondas distintas con `ACCEPT_FIX` se detiene (`HALTED`) para intervención humana. |

---

## Requisitos previos

- **Node.js 24+** (probado en Node `v25.9.0`; utiliza eliminación nativa de tipos TypeScript y `node:sqlite`)
- **Git** (con soporte para `git worktree`)
- **Antigravity** (aplicación de escritorio y/o `agy` CLI)
- CLIs locales instalados y autenticados para los proveedores que quieras orquestar:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Instalación y desinstalación

### Instalación en una línea (Recomendada, sin dependencias en tiempo de ejecución)

No requiere clonar manualmente ni ejecutar `npm install`: instala directamente mediante el comando oficial de plugins de Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Verifica la instalación:

```bash
agy plugin list
```

> X-Swarm incluye helpers mínimos en ESM puro sin dependencias transitivas (`src/vendor/`, consulta [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), por lo que `/xswarm`, el servidor MCP del Coordinator, el Stop hook y el tablero Sidecar nativo funcionan de inmediato sin configuración adicional.

### Actualizar el plugin

```bash
# Vuelve a ejecutar la instalación para actualizar automáticamente
agy plugin install https://github.com/Apparux/x-swarm

# O haz pull incremental (más rápido)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Instalación desde código fuente local (Para desarrollo)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Instala las dependencias de desarrollo únicamente cuando vayas a ejecutar `npm run typecheck` o `npm test`:

```bash
npm install
```

Otras opciones de montaje local:

```bash
# Instalación con ámbito de espacio de trabajo
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Modo symlink (nota: algunas versiones de agy pueden omitir enlaces simbólicos entre raíces; prefiere el modo sync por defecto)
node scripts/install-plugin.mjs --mode symlink
```

### Desinstalación completa

#### 1. Desinstalar el plugin

```bash
# Si se instaló mediante `agy plugin install`:
agy plugin uninstall x-swarm

# Si se montó desde código fuente local mediante `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Añade `--scope workspace --target /path/to/your-repo` para montajes por espacio de trabajo)
```

> También puedes desactivar o desinstalar **X-Swarm** directamente desde el panel **Plugins / Customizations** en la aplicación de escritorio de Antigravity.

#### 2. (Opcional) Eliminar valores predeterminados locales persistentes y caché de modelos

```bash
# Eliminar valores predeterminados globales de roles (defaults.json) y la caché de descubrimiento de modelos de agy
rm -rf ~/.gemini/config/x-swarm

# Eliminar la skill duplicada heredada si quedó de versiones anteriores
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Opcional) Limpiar el estado del enjambre, worktrees y ramas a nivel de proyecto

> ⚠️ **Advertencia**: Asegúrate de que todos los cambios deseados de las ramas de los workers estén fusionados antes de limpiar.

```bash
cd /path/to/your-git-repo

# Eliminar cualquier worktree restante de x-swarm
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Eliminar ramas restantes x-swarm/* (funciona tanto en macOS como en Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Eliminar la base de datos local del tablero, el plan y el directorio de ejecución
rm -rf .x-swarm
```

#### 4. Verificar la eliminación limpia

```bash
agy plugin list --json   # Confirmar que x-swarm ya no aparece en la lista
```

---

## Uso

### 1. Iniciar un enjambre dentro de Antigravity

En cualquier chat de un repositorio Git dentro de Antigravity, invoca explícitamente:

```text
/xswarm <describe tu tarea y criterios de aceptación>
```

> **Protección de cuota**: X-Swarm nunca se autoinicializa ni lanza CLIs externos durante conversaciones normales. Las herramientas solo se activan cuando ejecutas explícitamente `/xswarm` (o `/x-swarm:xswarm`) o cuando el repositorio ya tiene un enjambre `ACTIVE` en `.x-swarm/board.db`.

### 2. Configurar valores predeterminados o plantillas personalizadas

- **Plantilla dinámica (predeterminada)**: abre el Sidecar de **X-Swarm** → pestaña **Members** para inspeccionar los modelos descubiertos localmente y configurar el Coordinator predeterminado, el grupo de rotación entre proveedores de Workers y la estrategia de Verifiers. La configuración se guarda en `~/.gemini/config/x-swarm/defaults.json`.
- **`roster.yaml` declarativo**: coloca un archivo `.x-swarm/roster.yaml` (o `roster.yaml`) en la raíz de tu repositorio, o pasa `preset_path` (p. ej., `presets/full-roster.yaml`) a `swarm_init`.

Ejemplo ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = hereda el valor predeterminado del CLI local
    effort: null
    mode: verify
  - member_id: worker_a
    role: worker
    driver: agy
    mode: write
  - member_id: worker_b
    role: worker
    driver: claude
    mode: write
  - member_id: worker_c
    role: worker
    driver: codex
    mode: write
  - member_id: v1
    role: verifier
    driver: codex
    mode: readonly
  - member_id: v2
    role: verifier
    driver: claude
    mode: verify
```

### 3. Ejecutar cualquier proveedor como Coordinator vía CLI

Lanza un turno independiente de Coordinator usando `claude`, `codex` o `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Opciones habituales: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Despertar y reanudar agentes con `@mention`

- **Desde el tablero Sidecar**: haz clic en **Post** en la pestaña **Board**, selecciona chips `@member` o escribe `@worker_a ...`, mantén marcada la opción **Auto-wake** y envía el mensaje. Los agentes inactivos mencionados se despiertan de inmediato con su `session_id` guardado y finalizan al terminar.
- **Entre agentes**: pasa `wake_mentions: true` en `swarm_dispatch`, o dispara manualmente `swarm_wake_mentions(event_id)` desde el coordinator.

### 5. Vista previa independiente de Sidecar

También puedes ejecutar la interfaz web de Sidecar fuera de Antigravity para depuración:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Estructura del proyecto

```text
x-swarm/
├── plugin.json                  # Manifiesto del plugin de Antigravity (v0.10.0)
├── mcp_config.json              # Definición del servidor MCP del Coordinator
├── hooks.json                   # Registro del Stop-hook
├── assets/
│   ├── logo.svg                 # Icono del plugin
│   ├── architecture.jpg         # Diagrama general de arquitectura
│   └── screenshots/             # Capturas de los paneles de la UI Sidecar
├── skills/xswarm/SKILL.md       # Instrucciones del flujo de trabajo /xswarm del coordinator
├── rules/gatekeeper.md          # Reglas de auditoría por primeros principios y gatekeeper
├── hooks/stop-audit-check.mjs   # Stop-hook de auditoría y compuerta de finalización de worktrees
├── presets/                     # Presets YAML integrados (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Manifiesto AUX_PANE de Sidecar
├── scripts/
│   ├── install-plugin.mjs       # Instalador seguro sync/symlink global y por workspace
│   └── smoke-test.ts            # Prueba smoke end-to-end en vivo con los 3 proveedores CLI
├── src/
│   ├── db/                      # Esquema SQLite WAL y transacciones del tablero
│   ├── drivers/                 # Drivers agy, claude, codex, descubrimiento de catálogo y parser de actividad en vivo
│   ├── mcp/                     # Servidor MCP stdio unificado de miembros + coordinator y esquemas de herramientas
│   ├── orchestrator/            # Runner, aislamiento de worktrees, valores por defecto de roles, cargador de presets, CLI del coordinator
│   ├── sidecar/                 # Servidor HTTP/SSE, instantáneas de solo lectura, API de diffs y UI web sin compilación
│   └── vendor/                  # Runtime mínimo integrado en ESM puro (zod / yaml) para uso sin instalación previa
├── tests/                       # Suite de pruebas nativa de Node (79 pruebas unitarias y de integración)
└── docs/                        # Especificaciones de hitos y notas de implementación (M1–M3)
```

---

## Desarrollo y verificación

```bash
# Comprobación de tipos con TypeScript
npm run typecheck

# Ejecutar la suite completa de pruebas unitarias y de integración offline (79 pruebas, Git real + SQLite WAL + MCP + instalación sin dependencias + HTTP/SSE)
npm test

# Validar estrictamente el manifiesto del plugin de Antigravity
agy plugin validate . --strict --json

# Opcional: ejecutar prueba smoke en vivo entre proveedores (invoca CLIs reales agy / claude / codex)
npm run smoke
```

## Seguridad y límites de protección

- **Sidecar restringido a loopback**: escucha estrictamente en `127.0.0.1`, valida cabeceras `Host`/`Origin` de loopback, exige `X-Sidecar-Token` en todas las rutas `POST` mutantes, limita el tamaño de las cargas útiles e incluye una CSP estricta sin ningún sink `innerHTML`.
- **Sin fuga de credenciales**: el descubrimiento del catálogo local solo lee campos permitidos de modelo/esfuerzo y nunca extrae ni expone claves API, tokens de autenticación ni URLs base personalizadas.
- **Acceso seguro al sistema de archivos**: lecturas de archivos resistentes a enlaces simbólicos (`O_NOFOLLOW`, `nlink === 1`), contención estricta de rutas de worktree dentro de `.x-swarm/wt/` e inspección SQLite de solo lectura `immutable=1` cuando no existe un WAL activo.
- **Limpieza no destructiva**: `swarm_finish` rechaza eliminar worktrees sucios o sin fusionar; la eliminación de worktrees solo continúa tras verificar la integración mediante merge o cherry-pick equivalente en parche.
