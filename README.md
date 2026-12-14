# Project Timeline

![Project Timeline](media/cover.en.png)

Local measurement of development effort **per project**: real time, time spent
with an active AI agent (Claude Code / Codex CLI), **tokens consumed and estimated cost**,
test runs, tasks, debug sessions, commits (enriched), diagnostics.

**No data ever leaves the machine.** No account, no backend, no telemetry.

## Where data is saved

By default, each workspace stores its own append-only event log in
`<project>/.project-timeline/`. In a Git repository, the extension adds a rule to
the repository's local `.git/info/exclude`, so frequent writes do not appear in
Git status or get committed accidentally. This rule stays on this machine; it is
not a change to the project's tracked `.gitignore`.

`projectTracker.storageMode` offers three choices (reload the VS Code window after
changing it):

| Value | Behavior |
|---|---|
| `projectIgnored` (default) | Data in the project, locally ignored by Git |
| `projectTracked` | Data in the project, visible to Git for manual staging and commits |
| `global` | Legacy extension-wide storage outside the project |

The extension never creates a Git commit. Choosing `projectTracked` makes the raw
JSONL available to Git; it can contain file paths, commit authors/messages and AI
usage data. When switching from the old global storage to a project mode, the
extension copies events for that project's folder name and keeps the original as
a backup. Legacy events did not record the full workspace path, so projects with
the same folder name cannot be distinguished during import. Each time the project
opens, newly added legacy events are merged without replacing local events; an
unchanged source is skipped quickly. Imported older agent data is migrated before
the dashboard opens.

## First time opening a project — history reconstruction

If the project has no measured data yet, the extension **reconstructs** a history on
first startup:

- **agents**: reads **all** past Claude Code / Codex CLI sessions → turns,
  tokens, estimated cost, per-model breakdown. `eventId`s are deterministic, so when
  live tracking resumes there is **no double counting**.
- **git**: up to 5,000 recent commits (via the `vscode.git` API) → enriched commits.
- **work time**: **estimated** per day from the spread of signals (commits + agent
  turns) + a 45-minute margin, capped at 12h/day. These sessions are **flagged `estimated`**
  and the dashboard shows the percentage of reconstructed time — never confused
  with measured time.

What is not reconstructed: fine-grained editing, diagnostics, tasks/debug, focus.

## Dashboard

- **Activity grid**, GitHub-style: one cell per day, intensity = time tracked.
- **Working hours**: day-of-week × hour heatmap (local time).
- **Time per day** (interaction / agent-only / idle) and **tokens per day** (Claude / Codex),
  30 days.
- **Project composition**: proportional bar of languages worked on (lines from up to 2,000 Git commits).
- **AI agents**: per agent → sessions, turns, cache hit ratio, cost, **per-model
  breakdown** (turns, in/out/cache, cost).
- **Most-worked files** over 7 days.

---

## Bill by feature

`Project Timeline: Bill by Feature` (also a button in the dashboard) turns tracked time
into an itemized statement: pick a period, pick how to group the work, uncheck what you
do not want to bill. You get an editable Markdown document and an optional CSV.

- **Local AI (Ollama)**: the model reads the start of the README, commit messages, your
  requests to Claude Code / Codex CLI and the paths of the files touched. It names the
  features and sorts blocks of work (about 15 minutes or more) into them.
- **By commits, without AI**: uses the scope of each commit (`feat(auth): …`), or its subject.

**The AI never produces a duration.** Time comes only from tracked sessions; overlapping
sessions are counted once. What cannot be attributed is listed separately and unchecked
by default. The grouping can be wrong: review it before billing. The statement is not a
legal invoice (no number, no tax).

| Setting (`projectTracker.…`) | Effect |
|---|---|
| `billing.hourlyRate`, `billing.currency` | Amounts; a rate of 0 shows time only |
| `billing.timeBasis` | `active` (default: you or an agent), `tracked` (idle included), `interaction` (you only) |
| `billing.roundingMinutes` | Rounds each feature to the nearest N minutes |
| `localAi.model` | Ollama model; empty = ask each time |
| `localAi.endpoint` | Local Ollama address |

Choose a model that fits in free GPU memory: otherwise an analysis can take several
minutes per step. Claude Code deletes its transcripts after about 30 days, so bill
regularly to keep your requests as context.

---

## What the extension knows — and doesn't

| It knows | It doesn't know |
|---|---|
| When VS Code is in the foreground / you're interacting | Whether you're thinking with the screen off, or working outside VS Code |
| That an agent (Claude Code / Codex CLI) has an active session for this project | Whether you're **waiting** on that agent or **reviewing its diff** — hence "active agent time", never "waiting" |
| Tokens and **estimated** cost per agent, from their local session files | The exact cost (prices are maintained by hand, versioned) |
| Test results run **in the integrated terminal** (shell integration) | Tests run outside the integrated terminal, or via Test Explorer (no public API) — **experimental feature** |
| Files created / deleted observed on disk (catches agents) | Every operation: subject to `files.watcherExclude`, may miss bursts |
| Errors / warnings via the Diagnostics API | Compilation ground truth (depends on installed language extensions) |

### Time dimensions overlap

`duration` is **not** the sum of the others. These are overlapping time sets:

| Dimension | Meaning |
|---|---|
| `duration` | session open (at least one signal within the tolerance window) |
| `focus` | ⊆ duration — VS Code window in the foreground |
| `editor interaction` | ⊆ duration — recent typing / selection / save |
| `agent active` | ⊆ duration — a project agent was writing to its session |
| `agent alone` | agent active **without** you typing (review or waiting, indistinguishable) |
| `focus alone / idle` | window in foreground, no typing or agent — thinking **tolerated**, capped |

### Session rule

A session stays open as long as one of these is true:
- recent editor interaction (< `idleTimeoutMinutes`, default 10);
- **or** a project agent wrote < `agentGraceMinutes` ago (default 3);
- **or** the window is in the foreground **and** < `idleTimeout` since the last keystroke
  (focus **alone** doesn't extend the session indefinitely — otherwise a VS Code window
  left open overnight would count the whole night).

An agent "grinding" for 25 minutes without you touching anything → the session **continues**
(its session file is rewritten on every turn). Once the agent goes quiet and the
window is in the background → the session closes after the tolerance window.

---

## Security

- **Project Timeline runs no commands and spawns no processes.** Commits
  go through the built-in Git extension's API (`vscode.git`) — it, not us,
  invokes `git`: seeing `git.exe` child processes of VS Code is normal.
- Writes to the selected storage folder: project `.project-timeline/` by default,
  or `context.globalStorageUri` in legacy mode. In `projectIgnored` mode it also
  updates the local `.git/info/exclude`. It only reads `~/.claude` and `~/.codex`.
- No network requests, except to Ollama **on this machine** when you run `Bill by Feature`.
  Non-loopback addresses are refused and Ollama cloud models are not offered.
- Dashboard charts drawn as inline SVG, strict CSP.

---

## Data model

One JSONL line per event, **append-only during normal tracking**. A versioned
data migration can atomically rewrite the log. All metrics are recomputed by
aggregation. Each event carries an `eventId`:

- **deterministic** for anything re-read from a persistent source
  (`<agent>:<uuid>:<byteOffset>`, `commit:<hash>`) → a re-parse after a crash **doesn't
  double-count** (deduplicated at aggregation time);
- sequence-based for anything emitted once, live.

`offsets.json` is just a cache: lost or corrupted, it starts over from zero with no consequence.

**Crash recovery**: conservative. The state of the last `heartbeat` is recorded
(≤ 30s of possible loss) without reconstructing the following period — work minutes
are never invented.

---

## Estimated cost

Pricing tables in `pricing/claude.json` and `pricing/openai.json`, each with a
`version` / `date` / `source`. Every recorded cost carries its `pricingVersion`.
**This is an estimate** — update the prices by hand when they change.

Formula: `in·p_in + out·p_out + cacheCreate·p_in·1.25 + cacheRead·p_in·0.1` (per million).

---

## Commands

| Command | Effect |
|---|---|
| `Project Timeline: Open dashboard` | Webview: summary, time/day, tokens/day, heatmap, top files, agents |
| `Project Timeline: Show summary (Markdown)` | Markdown report in a tab |
| `Project Timeline: Export as JSON` / `as CSV` | Export aggregates |
| `Project Timeline: Open data folder` | Reveals the active project or global data folder |
| `Project Timeline: Recompute rollups` | Refreshes the dashboard |
| `Project Timeline: Bill by Feature` | Itemized time and amounts per feature (Markdown, CSV) |

## Development

```bash
npm install
npm run build      # esbuild bundle -> dist/extension.js
npm test           # core unit tests (node --test), vscode-free
```

`F5` (the "Run Extension" config) opens an Extension Development Host on the current folder.

### Install without going through F5 (.vsix)

```bash
npm run package     # generates project-timeline-<version>.vsix
```

Then, in VS Code: Command Palette → **Extensions: Install from VSIX...** → select
the generated file. The extension then activates automatically on every VS Code
startup (`onStartupFinished`), without the Extension Development Host. To update: rebuild the `.vsix`,
reinstall (VS Code replaces the existing version).

### Known limitations to revisit

- The Codex session format keeps evolving: if `⚠️ N unread lines` appears in the
  dashboard (`unparsedLines`), the `parse-codex` parser needs adjusting.
- Codex launched with `--cd` from a subfolder: reattachment by `cwd` covers
  most cases.
- Test counting = integrated terminal shell integration only (v1). Vitest/Jest
  reporter adapters planned later.

---

<details>
<summary><strong>🇫🇷 Lire en français</strong></summary>

# Project Timeline

![Project Timeline](media/cover.png)

Mesure locale de l'effort de développement **par projet** : temps réel, temps passé
avec un agent IA actif (Claude Code / Codex CLI), **tokens consommés et coût estimé**,
exécutions de tests, tasks, sessions de debug, commits (enrichis), diagnostics.

**Aucune donnée ne quitte la machine.** Pas de compte, pas de backend, pas de télémétrie.

## Où sont enregistrées les données

Par défaut, chaque projet conserve son journal dans `<projet>/.project-timeline/`.
Dans un dépôt Git, l'extension ajoute une règle à `.git/info/exclude` : les écritures
fréquentes restent locales et n'apparaissent pas dans les commits. Le fichier
`.gitignore` versionné du projet n'est pas modifié.

Le réglage `projectTracker.storageMode` propose `projectIgnored` (défaut),
`projectTracked` (fichiers visibles par Git, à ajouter et commiter manuellement) et
`global` (ancien stockage de l'extension). Recharge la fenêtre après un changement.
Le mode versionné peut publier des chemins, auteurs/messages de commits et données
d'usage des agents. Lors du premier passage au stockage par projet, les événements
de l'ancien dossier global sont copiés ; les originaux sont conservés. Les anciens
événements ne contiennent que le nom du dossier : deux projets homonymes ne sont
pas distinguables pendant cet import. À chaque ouverture, les nouveaux événements
de l'ancien dossier sont ajoutés sans remplacer les événements locaux ; une source
inchangée est ignorée rapidement. Les anciens calculs d'agents importés sont
actualisés avant l'ouverture du tableau de bord.

## Première ouverture d'un projet — reconstruction de l'historique

Si le projet n'a encore aucune donnée mesurée, l'extension **reconstruit** un historique au
premier démarrage :

- **agents** : lecture de **toutes** les sessions Claude Code / Codex CLI passées → tours,
  tokens, coût estimé, ventilation par modèle. Les `eventId` sont déterministes, donc quand
  le suivi live reprend il n'y a **aucun double comptage**.
- **git** : jusqu'à 5 000 commits récents (via l'API `vscode.git`) → commits enrichis.
- **temps de travail** : **estimé** par jour depuis l'amplitude des signaux (commits + tours
  d'agent) + 45 min de marge, borné à 12 h/jour. Ces sessions sont **marquées `estimated`**
  et le tableau de bord affiche le pourcentage de temps reconstruit — jamais confondu avec
  du mesuré.

Ce qui n'est pas reconstruit : édition fine, diagnostics, tasks/debug, focus.

## Tableau de bord

- **Grille d'activité** façon GitHub : une case par jour, intensité = temps suivi.
- **Plages horaires de travail** : heatmap jour-de-semaine × heure (en heure locale).
- **Temps par jour** (interaction / agent seul / idle) et **tokens par jour** (Claude / Codex),
  30 jours.
- **Composition du projet** : barre proportionnelle des langages travaillés (lignes de 2 000 commits Git au maximum).
- **Agents IA** : par agent → sessions, tours, cache hit ratio, coût, **ventilation par
  modèle** (tours, in/out/cache, coût).
- **Fichiers les plus travaillés** sur 7 jours.

---

## Facturer par fonctionnalité

`Project Timeline: Facturer par fonctionnalité` (aussi un bouton du tableau de bord)
transforme le temps suivi en relevé détaillé : choisis une période, la façon de regrouper
le travail, puis décoche ce que tu ne factures pas. Tu obtiens un document Markdown
modifiable et un CSV en option.

- **IA locale (Ollama)** : le modèle lit le début du README, les messages de commit, tes
  demandes à Claude Code / Codex CLI et les chemins des fichiers touchés. Il nomme les
  fonctionnalités et y range des blocs de travail (environ 15 minutes ou plus).
- **Par commits, sans IA** : utilise le scope de chaque commit (`feat(auth): …`), sinon son sujet.

**L'IA ne produit jamais de durée.** Le temps vient uniquement des sessions suivies ; des
sessions qui se chevauchent ne comptent qu'une fois. Ce qui ne peut pas être attribué est
listé à part et décoché par défaut. Le regroupement peut être faux : relis-le avant de
facturer. Le relevé n'est pas une facture légale (ni numéro, ni TVA).

| Réglage (`projectTracker.…`) | Effet |
|---|---|
| `billing.hourlyRate`, `billing.currency` | Montants ; un taux de 0 affiche le temps seul |
| `billing.timeBasis` | `active` (défaut : toi ou un agent), `tracked` (inactivité comprise), `interaction` (toi seul) |
| `billing.roundingMinutes` | Arrondit chaque fonctionnalité aux N minutes les plus proches |
| `localAi.model` | Modèle Ollama ; vide = demander à chaque fois |
| `localAi.endpoint` | Adresse locale d'Ollama |

Choisis un modèle qui tient dans la mémoire graphique libre : sinon, chaque étape peut
prendre plusieurs minutes. Claude Code supprime ses transcripts après environ 30 jours :
facture régulièrement pour garder tes demandes comme contexte.

---

## Ce que l'extension fait — et ne fait pas

| Elle sait | Elle ne sait pas |
|---|---|
| Temps où VS Code est au premier plan / tu interagis | Si tu réfléchis écran éteint, ou travailles hors VS Code |
| Qu'un agent (Claude Code / Codex CLI) a une session active pour ce projet | Si tu **attends** cet agent ou si tu **relis son diff** — d'où « temps agent actif », jamais « attente » |
| Tokens et coût **estimé** par agent, depuis leurs fichiers de session locaux | Le coût exact (les prix sont maintenus à la main, versionnés) |
| Résultats de tests lancés **dans le terminal intégré** (shell integration) | Les tests lancés hors terminal intégré, ou via le Test Explorer (pas d'API publique) — **fonction expérimentale** |
| Fichiers créés / supprimés observés sur le disque (capte les agents) | Toutes les opérations : soumis à `files.watcherExclude`, peut manquer des rafales |
| Erreurs / avertissements via l'API Diagnostics | Une vérité de compilation (dépend des extensions de langage installées) |

### Les dimensions de temps se chevauchent

`durée` **n'est pas** la somme des autres. Ce sont des ensembles temporels superposés :

| Dimension | Sens |
|---|---|
| `durée` | session ouverte (au moins un signal dans la fenêtre de tolérance) |
| `focus` | ⊆ durée — fenêtre VS Code au premier plan |
| `interaction éditeur` | ⊆ durée — frappe / sélection / save récente |
| `agent actif` | ⊆ durée — un agent du projet écrivait dans sa session |
| `agent seul` | agent actif **sans** que tu tapes (relecture ou attente, non distinguables) |
| `focus seul / idle` | fenêtre au premier plan, ni frappe ni agent — réflexion **tolérée**, plafonnée |

### Règle de session

Une session reste ouverte tant que l'un est vrai :
- interaction éditeur récente (< `idleTimeoutMinutes`, défaut 10) ;
- **ou** un agent du projet a écrit il y a < `agentGraceMinutes` (défaut 3) ;
- **ou** la fenêtre est au premier plan **et** < `idleTimeout` depuis la dernière frappe
  (le focus **seul** ne prolonge pas indéfiniment — sinon un VS Code laissé ouvert
  toute la nuit compterait la nuit).

Un agent qui « mouline » 25 minutes sans que tu touches à rien → la session **continue**
(son fichier de session est réécrit à chaque tour). Une fois l'agent silencieux et la
fenêtre en arrière-plan → clôture au bout de la fenêtre de tolérance.

---

## Sécurité

- **Project Timeline n'exécute aucune commande et ne lance aucun processus.** Les commits
  passent par l'API de l'extension Git intégrée (`vscode.git`) — c'est elle, pas nous,
  qui invoque `git` : voir des `git.exe` enfants de VS Code est normal.
- Écriture dans `<projet>/.project-timeline/` par défaut, ou dans
  `context.globalStorageUri` en mode global. Le mode Git ignoré met aussi à jour
  `.git/info/exclude`. Les dossiers `~/.claude` et `~/.codex` sont lus seulement.
- Aucune requête réseau, sauf vers Ollama **sur cette machine** quand tu lances
  `Facturer par fonctionnalité`. Les adresses hors de la machine sont refusées et les
  modèles cloud d'Ollama ne sont pas proposés.
- Graphiques du tableau de bord dessinés en SVG inline, CSP stricte.

---

## Modèle de données

Une ligne JSONL par événement, **ajoutée sans réécriture en suivi normal**. Une
migration de données versionnée peut remplacer le journal de façon atomique.
Tous les indicateurs sont recalculés par agrégation. Chaque événement porte un `eventId` :

- **déterministe** pour ce qui est relu d'une source persistante
  (`<agent>:<uuid>:<byteOffset>`, `commit:<hash>`) → un re-parse après crash **ne
  double-compte pas** (déduplication à l'agrégation) ;
- de séquence pour ce qui est émis une seule fois en live.

`offsets.json` n'est qu'un cache : perdu ou corrompu, on repart de zéro sans conséquence.

**Recovery après crash** : conservateur. On enregistre l'état du dernier `heartbeat`
(≤ 30 s de perte possible) sans reconstruire la période suivante — on n'invente jamais
de minutes de travail.

---

## Coût estimé

Tables de prix dans `pricing/claude.json` et `pricing/openai.json`, chacune avec
`version` / `date` / `source`. Chaque coût enregistré porte son `pricingVersion`.
**C'est une estimation** — mets les prix à jour à la main quand ils changent.

Formule : `in·p_in + out·p_out + cacheCreate·p_in·1.25 + cacheRead·p_in·0.1` (par million).

---

## Commandes

| Commande | Effet |
|---|---|
| `Project Timeline: Ouvrir le tableau de bord` | Webview : résumé, temps/jour, tokens/jour, heatmap, top fichiers, agents |
| `Project Timeline: Afficher le résumé (Markdown)` | Rapport Markdown dans un onglet |
| `Project Timeline: Exporter en JSON` / `en CSV` | Export des agrégats |
| `Project Timeline: Ouvrir le dossier de données` | Révèle le dossier de données actif |
| `Project Timeline: Recalculer les agrégats` | Rafraîchit le tableau de bord |
| `Project Timeline: Facturer par fonctionnalité` | Temps et montants détaillés par fonctionnalité (Markdown, CSV) |

## Développement

```bash
npm install
npm run build      # bundle esbuild -> dist/extension.js
npm test           # tests unitaires du cœur (node --test), vscode-free
```

`F5` (config « Lancer l'extension ») ouvre un Extension Development Host sur le dossier courant.

### Installer sans repasser par F5 (.vsix)

```bash
npm run package     # génère project-timeline-<version>.vsix
```

Puis, dans VS Code : palette de commandes → **Extensions: Install from VSIX...** → sélectionner
le fichier généré. L'extension s'active alors automatiquement à chaque démarrage de VS Code
(`onStartupFinished`), sans Extension Development Host. Pour mettre à jour : rebuild le `.vsix`,
réinstaller (VS Code remplace la version existante).

### Limites connues à revérifier

- Le format des sessions Codex évolue : si `⚠️ N lignes non lues` apparaît dans le
  tableau de bord (`unparsedLines`), le parseur `parse-codex` est à ajuster.
- Codex lancé avec `--cd` depuis un sous-dossier : le rattachement par `cwd` couvre
  la plupart des cas.
- Comptage des tests = shell integration uniquement (v1). Adaptateurs reporter
  Vitest/Jest prévus plus tard.

</details>
