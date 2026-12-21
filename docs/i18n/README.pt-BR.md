<p align="center">
  <img src="../../assets/logo.svg" alt="Logotipo do X-Swarm" width="112" height="112" />
</p>

<h1 align="center">X-Swarm</h1>

<p align="center">
  <strong>Plugin de orquestração de enxame multiagente entre fornecedores para o Antigravity</strong><br/>
  Design às cegas · Auditoria adversarial red-team · Git worktrees isolados · Painel Sidecar nativo · Espera ociosa com zero tokens
</p>

<p align="center">
  <a href="../../README.md">简体中文</a> | <a href="README.zh-TW.md">繁體中文</a> | <a href="../../README.en.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.tr.md">Türkçe</a> | <a href="README.vi.md">Tiếng Việt</a> | <a href="README.ko.md">한국어</a> | <strong>Português (BR)</strong> | <a href="README.ru.md">Русский</a> | <a href="README.es.md">Español</a> | <a href="README.de.md">Deutsch</a> | <a href="README.fr.md">Français</a> | <a href="README.id.md">Bahasa Indonesia</a> | <a href="README.th.md">ไทย</a> | <a href="README.it.md">Italiano</a> | <a href="README.pl.md">Polski</a> | <a href="README.ar.md">العربية</a> | <a href="README.uk.md">Українська</a> | <a href="README.he.md">עברית</a> | <a href="README.ms.md">Bahasa Melayu</a>
</p>

---

## Visão geral

**X-Swarm** (`v0.10.0`) é um plugin do [Antigravity](https://antigravity.google) + interface Sidecar nativa (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) que orquestra agentes de programação de múltiplos fornecedores (**Antigravity CLI `agy`**, **Claude Code `claude`** e **Codex CLI `codex`**) sobre um quadro de mensagens append-only compartilhado em SQLite WAL e um servidor MCP stdio unificado.

Cada papel — **Coordinator**, **Workers** e **Verifiers** — pode ser atribuído livremente ou trocado a quente entre fornecedores, com suporte a autodescoberta local de capacidades das CLIs, portões rigorosos de auditoria por primeiros princípios, Git worktrees isolados e reativações com retomada de sessão via `@mention`.

## Principais recursos

- **Escalação trocável a quente entre fornecedores (`agy` / `claude` / `codex`)**
  - Crie dinamicamente workers e verifiers nomeados sob demanda (`swarm_init(dynamic=true)` + `add_member` / `remove_member`) com um pool de rotação entre fornecedores, ou carregue escalações YAML declarativas (`.x-swarm/roster.yaml`, `roster.yaml` ou `presets/full-roster.yaml`).
  - Altere em tempo real o fornecedor, o modelo ou o nível de esforço de raciocínio de qualquer membro ocioso via MCP ou pela UI do Sidecar (trocas no mesmo fornecedor preservam o `session_id`; trocas entre fornecedores reiniciam de forma limpa o estado da sessão e configurações de esforço incompatíveis).
  - Execute qualquer fornecedor (`agy`, `claude` ou `codex`) como **Coordinator** pelo executor CLI independente (`npm run coordinate`) ou diretamente pela aba `Members` do Sidecar.
- **Autodescoberta de CLI local e correspondência de esforço de raciocínio por modelo**
  - Sonda automaticamente as configurações locais sem fixar modelos obsoletos no código nem expor credenciais:
    - **`agy`**: lê `~/.gemini/antigravity-cli/settings.json` + `agy models` (em cache com atualização single-flight em segundo plano), agrupando variantes com esforço embutido por família (por exemplo, `gemini-4-neon-*`) e desabilitando controles de esforço para modelos sem níveis (por exemplo, variantes de Orchestrator).
    - **`claude`**: extração exclusiva por lista de permissões de `~/.claude/settings.json` (`model`, mapeamentos de alias `ANTHROPIC_DEFAULT_*_MODEL` e `effortLevel` por modelo), estritamente limitada aos níveis suportados pelo Claude (`low`–`max`, nunca `none`). Nunca lê nem expõe tokens ou URLs base.
    - **`codex`**: lê `$CODEX_HOME/config.toml` + `$CODEX_HOME/models_cache.json`, correspondendo exatamente aos `supported_reasoning_levels` por modelo (incluindo `ultra` e `persistent` quando suportados).
  - Os padrões integrados deixam modelo e esforço não definidos (`null`), permitindo que cada driver herde perfeitamente sua configuração local da CLI, a menos que sejam sobrescritos explicitamente.
- **Design às cegas e controle de qualidade com auditoria adversarial**
  - **Isolamento às cegas imposto via SQL** (`DESIGN_BLIND`): workers enviam rascunhos via `blind_submit` (`blind_locked = 1`), invisíveis para os pares até que todos os membros esperados enviem suas propostas e o coordinator dispare um `blind_reveal` atômico.
  - **Verifiers de modo duplo**:
    - **`readonly` (V1)**: falsificação estática de diffs e por primeiros princípios — sem escrita de arquivos e sem comandos de shell.
    - **`verify` (V2)**: execução de testes e regressões direcionada ao worktree de um worker específico (`target_member_id`) — bloqueia edições de arquivos de negócio em todas as três CLIs e registra snapshots de `HEAD` + `git status` antes e depois da execução para detectar poluição do workspace.
  - **Vereditos de quatro estados e disjuntor de 3 rodadas**: `ACCEPT_FIX`, `REJECT_OVERENGINEERING`, `DEFER` e `APPROVE`. Atingir 3 rodadas distintas com `ACCEPT_FIX` na mesma etapa coloca automaticamente o enxame em `HALTED` e bloqueia todos os despachos seguintes.
  - **Aplicação via Stop-Hook**: `hooks/stop-audit-check.mjs` impede a conclusão prematura quando `PRE_AUDIT APPROVE`, `FINAL_AUDIT APPROVE`, integração limpa de worktrees ou `swarm_finish` estiverem ausentes.
- **Git Worktrees paralelos e isolados**
  - Cada worker `write` opera em seu próprio checkout `.x-swarm/wt/<swarm_id>/<member_id>` na branch `x-swarm/<swarm_id>/<member_id>`, evitando colisões de arquivos durante a execução paralela.
  - `swarm_finish` verifica ambas as aprovações de auditoria, o estado limpo dos worktrees e a integração via `git merge` ou `git cherry-pick` equivalente antes de remover os worktrees e marcar `COMPLETED`.
- **Espera ociosa com zero tokens e retomada de sessão por `@mention`**
  - Processos filhos de agentes encerram imediatamente após cada turno (0 tokens ociosos, sem loops de daemon em execução contínua).
  - Retoma conversas anteriores exatas via `agy --conversation`, `claude --resume` e `codex exec resume`.
  - Mensagens públicas do quadro analisam menções `@member_id` (ignorando e-mails e automenções) e podem acordar e retomar automaticamente os membros mencionados pelo compositor do Sidecar, `swarm_dispatch(wake_mentions=true)` ou `swarm_wake_mentions`, limitados por contagem de saltos e guardas somente leitura de `PRE_AUDIT`.
- **Streaming de atividade ao vivo e painel Sidecar nativo**
  - O analisador de streaming em tempo real (`src/drivers/activity.ts`) extrai ações de ferramentas ao vivo (`Reading`, `Editing`, `Running`, `Searching`) e trechos de raciocínio dos fluxos de `agy`, `claude` e `codex`.
  - UI do Sidecar sem bundler e com estilo nativo, com 6 abas: **Overview** (visual em pixel art do enxame, rastreador de etapas, disjuntor de auditoria), **Board** (busca, filtros, comparação de rascunhos às cegas, vereditos, compositor `@mention`), **Members** (edição ao vivo da escalação, sincronização de catálogo local, execução do coordinator), **Graph** (topologia + replay passo a passo da linha do tempo), **Diff** (commits ao vivo por worktree e diffs com destaque de sintaxe) e **Raw** (snapshot SQLite segmentado somente leitura).

---

## Arquitetura

<p align="center">
  <img src="../../assets/architecture.jpg" alt="Visão geral da arquitetura do X-Swarm" width="100%" />
</p>

## Prévia do painel Sidecar

Integrado nativamente ao painel lateral auxiliar do Antigravity (`AUX_PANE`) com atualizações SSE ao vivo, status do enxame em abelhas pixeladas e 6 visualizações interativas (clique em qualquer imagem para ver a resolução completa 2x):

<table>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/overview.png" alt="Aba Overview" width="100%" /><br/>
      <strong>Overview · Etapas e atividade ao vivo</strong><br/>
      <sub>Indicador de fases, telemetria de ferramentas em streaming, threads de trabalho e portões de auditoria</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/board.png" alt="Aba Board" width="100%" /><br/>
      <strong>Board · Rascunhos às cegas e vereditos</strong><br/>
      <sub>Comparação atômica após revelação às cegas, roteamento <code>@mention</code> e pareceres red-team</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/members.png" alt="Aba Members" width="100%" /><br/>
      <strong>Members · Escalação multifornecedor</strong><br/>
      <sub>Modos <code>write</code> / <code>readonly</code> / <code>verify</code>, worktrees isolados e sessões ao vivo</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/defaults.png" alt="Catálogo local e padrões por papel" width="100%" /><br/>
      <strong>Catalog · Autodescoberta local</strong><br/>
      <sub>Sondagem automática de configs de <code>agy</code> / <code>claude</code> / <code>codex</code> com ajuste de esforço por modelo</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/graph.png" alt="Topologia Hive e replay" width="100%" /><br/>
      <strong>Graph · Topologia Hive e replay</strong><br/>
      <sub>Visualizações Hive / Mentions, vínculos de vereditos e linha do tempo passo a passo</sub>
    </td>
    <td align="center" width="33%">
      <img src="../../assets/screenshots/diff.png" alt="Rastreador de Worktree Diff" width="100%" /><br/>
      <strong>Diff · Rastreador de Worktree ao vivo</strong><br/>
      <sub>Histórico de commits por branch, estatísticas +/- e diffs unificados com destaque de sintaxe</sub>
    </td>
  </tr>
</table>

---

## Etapas e portões do fluxo de trabalho

| Etapa | Finalidade | Portão / Garantia |
|---|---|---|
| **1. `DESIGN_BLIND`** | Propostas independentes em paralelo de workers de diferentes fornecedores | Os rascunhos permanecem com `blind_locked = 1` no SQLite até que cada membro esperado envie sua proposta; `blind_reveal` atômico desbloqueia todos os rascunhos de uma só vez. |
| **2. `PRE_AUDIT`** | Revisão adversarial do plano antes de qualquer código de negócio ser escrito | O coordinator registra decisões individuais de `cast_verdict` (`ACCEPT_FIX` / `REJECT_OVERENGINEERING` / `DEFER`). Despachos de escrita ficam bloqueados até que o coordinator emita `PRE_AUDIT APPROVE`. |
| **3. `EXECUTION`** | Programação paralela em Git worktrees isolados | Um worktree por worker `write` (`.x-swarm/wt/<swarm_id>/<member_id>`). O feedback do usuário é repassado literalmente via `swarm_resume_feedback` usando o `session_id` salvo. |
| **4. `FINAL_AUDIT`** | Inspeção real do diff (`V1`) + regressão de testes no worktree alvo (`V2`) | Verifiers inspecionam `get_worktree_diff` e/ou executam testes em modo `verify` (`target_member_id`). Exige `FINAL_AUDIT APPROVE` do coordinator estritamente após `PRE_AUDIT APPROVE`. |
| **5. `COMPLETED`** | Merge/cherry-pick para a branch alvo, execução de regressão e limpeza | `swarm_finish` verifica a integração das branches e checkouts limpos antes de excluir worktrees/branches. Qualquer etapa que atinja 3 rodadas distintas de `ACCEPT_FIX` é interrompida (`HALTED`) para intervenção humana. |

---

## Pré-requisitos

- **Node.js 24+** (testado no Node `v25.9.0`; usa remoção nativa de tipos TypeScript e `node:sqlite`)
- **Git** (com suporte a `git worktree`)
- **Antigravity** (App Desktop e/ou `agy` CLI)
- CLIs locais instaladas e autenticadas para os fornecedores que você deseja orquestrar:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

---

## Instalação e desinstalação

### Instalação em uma linha (Recomendada, zero dependências em tempo de execução)

Sem necessidade de clone manual nem `npm install` — instale diretamente pelo comando oficial de plugins do Antigravity:

```bash
agy plugin install https://github.com/Apparux/x-swarm
```

Verifique a instalação:

```bash
agy plugin list
```

> O X-Swarm inclui utilitários de runtime mínimos em ESM puro com zero dependências transitivas (`src/vendor/`, consulte [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)), para que `/xswarm`, o servidor MCP do Coordinator, o Stop hook e o painel Sidecar nativo funcionem imediatamente prontos para uso.

### Atualizar o plugin

```bash
# Execute o comando de instalação novamente para atualizar automaticamente
agy plugin install https://github.com/Apparux/x-swarm

# Ou faça pull incremental (mais rápido)
git -C ~/.gemini/config/plugins/x-swarm pull --ff-only
```

### Instalação a partir do código-fonte local (Para desenvolvimento)

```bash
git clone https://github.com/Apparux/x-swarm.git
cd x-swarm
node scripts/install-plugin.mjs
```

Instale as dependências de desenvolvimento apenas quando for executar `npm run typecheck` ou `npm test`:

```bash
npm install
```

Outras opções de montagem local:

```bash
# Instalação no escopo do workspace
node scripts/install-plugin.mjs --scope workspace --target /path/to/your-repo

# Modo symlink (observação: algumas versões do agy podem ignorar symlinks entre raízes; prefira o modo sync padrão)
node scripts/install-plugin.mjs --mode symlink
```

### Desinstalação completa

#### 1. Desinstalar o plugin

```bash
# Se instalado via `agy plugin install`:
agy plugin uninstall x-swarm

# Se montado a partir do código-fonte local via `scripts/install-plugin.mjs`:
node scripts/install-plugin.mjs --uninstall
# (Adicione `--scope workspace --target /path/to/your-repo` para montagens por workspace)
```

> Você também pode desativar ou desinstalar o **X-Swarm** diretamente pelo painel **Plugins / Customizations** no aplicativo desktop do Antigravity.

#### 2. (Opcional) Remover padrões locais persistentes e cache de modelos

```bash
# Remover padrões globais de papéis salvos (defaults.json) e cache de descoberta de modelos do agy
rm -rf ~/.gemini/config/x-swarm

# Remover skill de atalho duplicada legada se tiver restado de versões anteriores
rm -rf ~/.gemini/config/skills/xswarm
```

#### 3. (Opcional) Limpar estado do enxame, worktrees e branches no projeto

> ⚠️ **Aviso**: Certifique-se de que todas as alterações desejadas das branches dos workers estejam mescladas antes de limpar.

```bash
cd /path/to/your-git-repo

# Remover quaisquer worktrees restantes do x-swarm
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r wt; do
  case "$wt" in */.x-swarm/wt/*) git worktree remove --force "$wt" ;; esac
done
git worktree prune

# Excluir branches restantes x-swarm/* (funciona tanto no macOS quanto no Linux)
git for-each-ref --format='%(refname:short)' refs/heads/x-swarm/ | while read -r b; do
  [ -n "$b" ] && git branch -D "$b"
done

# Remover banco de dados local do quadro, plano e diretório de execução
rm -rf .x-swarm
```

#### 4. Verificar remoção limpa

```bash
agy plugin list --json   # Confirmar que o x-swarm não está mais listado
```

---

## Uso

### 1. Iniciar um enxame dentro do Antigravity

Em qualquer chat de um repositório Git dentro do Antigravity, invoque explicitamente:

```text
/xswarm <descreva sua tarefa e os critérios de aceitação>
```

> **Proteção de cota**: O X-Swarm nunca se autoinicializa nem inicia CLIs externas durante chats normais. As ferramentas só são ativadas quando você executa explicitamente `/xswarm` (ou `/x-swarm:xswarm`) ou quando o repositório já possui um enxame `ACTIVE` em `.x-swarm/board.db`.

### 2. Configurar padrões ou escalações personalizadas

- **Escalação dinâmica (padrão)**: abra o Sidecar **X-Swarm** → aba **Members** para inspecionar os modelos descobertos localmente e configurar o Coordinator padrão, o pool de rotação de Workers entre fornecedores e a estratégia de Verifiers. As configurações são persistidas em `~/.gemini/config/x-swarm/defaults.json`.
- **`roster.yaml` declarativo**: coloque um arquivo `.x-swarm/roster.yaml` (ou `roster.yaml`) na raiz do repositório, ou passe `preset_path` (por exemplo, `presets/full-roster.yaml`) para `swarm_init`.

Exemplo ([`presets/full-roster.yaml`](../../presets/full-roster.yaml)):

```yaml
name: full-cross-vendor-roster
members:
  - member_id: coordinator
    role: coordinator
    driver: agy
    model: null   # null = herda o padrão da CLI local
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

### 3. Executar qualquer fornecedor como Coordinator via CLI

Inicie um turno independente de Coordinator usando `claude`, `codex` ou `agy`:

```bash
npm run coordinate -- \
  --repo /path/to/your-git-repo \
  --goal "Implement feature X with tests" \
  --driver claude \
  --preset presets/full-roster.yaml
```

Flags comuns: `--driver agy|claude|codex`, `--model <id>`, `--effort <level>`, `--dynamic`, `--preset <path>`, `--resume`, `--prompt "<instruction>"`, `--allow-merge`.

### 4. Acordar e retomar agentes com `@mention`

- **Pelo painel Sidecar**: clique em **Post** na aba **Board**, clique nos chips `@member` ou digite `@worker_a ...`, mantenha **Auto-wake** marcado e envie. Agentes ociosos mencionados acordam imediatamente com seu `session_id` salvo e encerram ao concluir.
- **Entre agentes**: passe `wake_mentions: true` em `swarm_dispatch` ou dispare manualmente `swarm_wake_mentions(event_id)` a partir do coordinator.

### 5. Prévia independente do Sidecar

Você também pode executar a interface web do Sidecar fora do Antigravity para depuração:

```bash
node src/sidecar/server.ts --repo-root /path/to/your-git-repo --port 4310
```

---

## Estrutura do projeto

```text
x-swarm/
├── plugin.json                  # Manifesto do plugin Antigravity (v0.10.0)
├── mcp_config.json              # Definição do servidor MCP do Coordinator
├── hooks.json                   # Registro do Stop-hook
├── assets/
│   ├── logo.svg                 # Ícone do plugin
│   ├── architecture.jpg         # Diagrama de visão geral da arquitetura
│   └── screenshots/             # Capturas de tela dos painéis da UI Sidecar
├── skills/xswarm/SKILL.md       # Instruções de fluxo /xswarm do coordinator
├── rules/gatekeeper.md          # Regras de auditoria por primeiros princípios e gatekeeper
├── hooks/stop-audit-check.mjs   # Stop-hook de auditoria e portão de conclusão de worktrees
├── presets/                     # Presets YAML integrados (default, default-ultra, full-roster)
├── sidecars/xswarm_panel/       # Manifesto AUX_PANE do Sidecar
├── scripts/
│   ├── install-plugin.mjs       # Instalador seguro sync/symlink global e por workspace
│   └── smoke-test.ts            # Teste smoke ponta a ponta ao vivo com as 3 CLIs
├── src/
│   ├── db/                      # Esquema SQLite WAL e transações do quadro
│   ├── drivers/                 # Drivers agy, claude, codex, descoberta de catálogo e parser de atividade ao vivo
│   ├── mcp/                     # Servidor MCP stdio unificado de membros + coordinator e esquemas de ferramentas
│   ├── orchestrator/            # Runner, isolamento de worktrees, padrões de papéis, carregador de presets, CLI do coordinator
│   ├── sidecar/                 # Servidor HTTP/SSE, snapshots somente leitura, API de diffs e UI web sem build
│   └── vendor/                  # Runtime mínimo empacotado em ESM puro (zod / yaml) para uso sem instalação
├── tests/                       # Suíte de testes nativa do Node (79 testes unitários e de integração)
└── docs/                        # Especificações de marcos e notas de implementação (M1–M3)
```

---

## Desenvolvimento e verificação

```bash
# Verificação de tipos com TypeScript
npm run typecheck

# Executar a suíte completa de testes unitários e de integração offline (79 testes, Git real + SQLite WAL + MCP + instalação sem dependências + HTTP/SSE)
npm test

# Validar estritamente o manifesto do plugin Antigravity
agy plugin validate . --strict --json

# Opcional: executar teste smoke ao vivo entre fornecedores (invoca CLIs reais agy / claude / codex)
npm run smoke
```

## Segurança e limites de proteção

- **Sidecar restrito a loopback**: vincula-se estritamente a `127.0.0.1`, valida cabeçalhos `Host`/`Origin` de loopback, exige `X-Sidecar-Token` em todas as rotas `POST` mutantes, limita payloads de requisição e entrega uma CSP rigorosa com zero sinks `innerHTML`.
- **Sem vazamento de credenciais**: a descoberta local de catálogo lê apenas campos de modelo/esforço permitidos e nunca extrai nem expõe chaves de API, tokens de autenticação ou URLs base personalizadas.
- **Acesso seguro ao sistema de arquivos**: leituras de arquivos resistentes a symlinks (`O_NOFOLLOW`, `nlink === 1`), contenção estrita de caminhos de worktree dentro de `.x-swarm/wt/` e inspeção SQLite somente leitura `immutable=1` quando não há WAL ativo.
- **Limpeza não destrutiva**: `swarm_finish` recusa remover worktrees sujos ou não integrados; a exclusão de worktrees só prossegue após verificar merge ou integração via cherry-pick equivalente em patch.
