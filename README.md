> Ship Auto · проверочная версия. Штатный Ship доступен по умолчанию. Защищённые режимы ждут допуска. [Условия B1–B3](docs/auto/B1-B3.md). [Маршруты](docs/auto/routes.md) · [Ограничения](docs/auto/compatibility.md) · [Приёмка](docs/auto/acceptance.md) · [Возврат](docs/auto/rollback.md). Ниже сохранено описание исходной версии.

# bb-plugin-ship — детерминированный дирижёр Ship для BB

Плагин BB (`id: ship`), который ведёт одну задачу Ship от разведки до приёмки
**кодом**, а не LLM-дирижёром: роли — это потоки BB с провайдерами и моделями,
переходы — конечный автомат, гейты владельца — кнопки на странице Ship.

## Установка и обновление

Ставится из GitHub (bb 0.52+):

```bash
bb plugin install "git:https://github.com/smkuxi71-hash/bb-plugin-ship.git@^0.1.0" --yes
```

Обновление: `bb plugin update ship` (или `bb plugin update --all`), затем при
необходимости `bb plugin reload ship`. Подробно про релизы и диапазоны версий —
в [docs/UPDATES.md](docs/UPDATES.md).

На Windows то же самое: установите BB, откройте терминал и выполните команду
выше (или попросите ИИ-агента в BB перечисленные в файле команды).

## Что внутри

| Файл | Назначение |
| --- | --- |
| `server.ts` | Фабрика плагина: настройки, SQLite-хранилище, драйвер, события потоков, host-RPC, RPC для UI, CLI `bb ship`, фоновая служба сверки |
| `host.ts` | Host-часть на машине проекта: команды Verify, `git worktree add`, `git merge --no-ff`, `git diff`, запись файлов, бронь `mac-ram-lease` |
| `lib/driver.ts` | Детерминированный дирижёр: этапы, гейты, лимиты попыток, восстановление и идемпотентность |
| `lib/engine.ts` | Чистые функции: разбор JSON-ответов ролей, схема плана, границы `ownedPaths`, волны и зависимости |
| `lib/prompts.ts` | Брифы ролей (дизайн, техплан, ревью плана, исполнитель, ревью части, итоговое ревью) |
| `lib/store.ts` | SQLite-схема: `runs`, `chips`, `events`, `gates` |
| `lib/contract.ts` | Общий контракт server ↔ host |
| `app.tsx` | Страница **Ship** в левом меню BB: запуск, гейты, части, чипы, журнал |
| `skills/ship/SKILL.md` | Навык для агентов: `bb ship …` |
| `tests/` | 23 теста: движок и драйвер (полный путь, лимиты, пауза, бронь, восстановление) |

## Этапы задачи

`prepare → design → design_gate → plan → plan_review → wave → final_review → done`

- `design`: две роли независимо (архитектор и второй пилот), их предложения —
  на гейте владельца.
- `design_gate`: владелец утверждает дизайн или отправляет на переделку с
  комментарием (до 3 кругов не ограничено явно, но ревизия растёт).
- `plan`: архитектор отдаёт техплан частей (`parts` с `ownedPaths`, `verify`,
  `dependsOn`) в JSON-блоке; ревью плана — отдельная роль.
- `wave`: части запускаются волнами ≤ `maxParallel`, каждая в своём
  git worktree и ветке от ветки среза; после завершения исполнителя идут
  детерминированные `verify`, проверка границ владения, затем ревью точного
  SHA; `APPROVE` → `git merge --no-ff` в ветку среза; `REQUEST_CHANGES` →
  замечания тому же потоку исполнителя (≤ 3 возвратов, потом гейт
  `part_impasse`).
- `final_review`: общие команды Verify на дереве среза, затем итоговое ревью;
  `APPROVE` → `done` и досье; `REQUEST_CHANGES` → гейт владельца.

## ZCode (подписка Z.ai) как агент

`zcode-acp/zcode-acp.mjs` — ACP-адаптер поверх CLI `zcode`: каждый prompt идёт
через `zcode --prompt=… --json --mode yolo` (вход Z.ai/ZCode по подписке,
без API-ключа), продолжение — `--resume <sessionId>` ZCode. Модели: `glm-5.4`
(GLM-5.4, Зрение), `glm-5.3` (GLM-5.3), `glm-5.3-flash` (GLM-5.3-Flash,
Зрение); выбор модели передаётся через временный персональный
`provider_config.json` ZCode (`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`), не меняя
настройки владельца.

Установка на Mac (файл лежит в репозитории в `bb-plugin-ship/zcode-acp/`):

```sh
mkdir -p ~/.local/share/zcode-acp
cp bb-plugin-ship/zcode-acp/zcode-acp.mjs ~/.local/share/zcode-acp/
cat > ~/.local/bin/zcode-acp <<'EOF'
#!/bin/sh
exec node "$HOME/.local/share/zcode-acp/zcode-acp.mjs" "$@"
EOF
chmod +x ~/.local/bin/zcode-acp ~/.local/share/zcode-acp/zcode-acp.mjs
bb plugin config provider-acp set customAgents '[{"id":"glm-acp-agent","displayName":"GLM Agent (API-ключ)","command":"npx","args":["-y","glm-acp-agent@1.21.0"],"env":{}},{"id":"zcode","displayName":"ZCode (подписка)","command":"zcode-acp","args":[],"env":{}}]'
bb plugin reload provider-acp
bb provider models acp-zcode --project <project>
```

В Ship ZCode появится в списке «Агент» как **ZCode (подписка)** с тремя
моделями GLM. `GLM Agent (API-ключ)` (`acp-glm-acp-agent`) остаётся отдельным
провайдером для варианта с `Z_AI_API_KEY`.

### ZCode ACP: контекст и восстановление сессии

Адаптер `zcode-acp/zcode-acp.mjs` запускает ZCode с `--output-format stream-json`
и по ходу работы транслирует в BB `agent_message_chunk` (текст),
`agent_thought_chunk` (рассуждение), `tool_call`/`tool_call_update` (инструменты)
и `usage_update`, поэтому поток не выглядит молчащим «Working…». Заполнение
контекста берётся из `projection.contextUsed` и размера окна (а не из
`usage.totalTokens`, который суммирует все модельные запросы хода и может в
разы превышать окно). Соответствие ACP-сессии и ZCode-сессии сохраняется в
`~/.local/share/zcode-acp/sessions/<sessionId>.json`, `initialize` объявляет
`loadSession: true`, а `session/load` восстанавливает ZCode-сессию по
`--resume <zcodeSessionId>` после перезапуска адаптера — история диалога не
теряется. Если сохранённая сессия ZCode недоступна, адаптер один раз повторяет
ход без `--resume` и сохраняет новую сессию.

## Задачи Ship, BD и «Пульт»

- Страница **«Задачи Ship»** (`/plugins/ship/tasks`): доска задач по проектам BB (title, описание, проект, BD ID, приоритет P0–P4, команды Verify, базовая ветка), фильтры по проекту/статусу/поиску; кнопки «В очередь», «Снять», «Запустить», «Удалить», «Создать в BD», «Открыть запуск».
- **BD** (`bd` CLI на машине проекта): «Импортировать открытые из BD» выполняет `bd list --status open --json` в checkout проекта и заводит задачи в `backlog` без дублей (по project_id+bd_id); «Создать в BD» выполняет `bd create --silent` для задачи без BD ID. Проверено на herdr: импортировано 50 открытых, повторный импорт — 0/50.
- **Планировщик**: сервис каждые 15 с (и после RPC-событий) берёт `queued`-задачи по приоритету (P0 выше, затем по createdAt), запускает через `ShipDriver.start` пока активных запусков меньше `maxActiveRuns` и не стоит `queuePaused`; задача хранит свой `runId` и статус (`backlog/queued/running/waiting_gate/done/stopped/failed`) синхронизируется со стадией запуска и гейтами. Память резервируется самим запуском (`mac-ram-lease`), поэтому при нехватке RAM новые запуски ждут в `prepare`.
- Страница **«Пульт Ship»** (`/plugins/ship/pult`): карточка **«Пауза Ship»** (общая пауза: останавливает активные ходы агентов и снимает бронь памяти, состояние и worktrees сохраняются; «Продолжить Ship» возвращает чипы к работе после включения компьютера), память (`mac-ram-lease status --json`: available/booked/budget/pressure/leases), состояние диска, статус очереди, пауза/возобновление очереди, лимит `maxActiveRuns`, блок «Сейчас ждут» с причинами ожидания, **все гейты владельца из активных запусков** (кнопки «Утвердить дизайн»/«Остановить» и др.), активные запуски (стадия, проект, «Остановить», «Поток команды»), карточка **«Сторож Ship»** с последним вердиктом и кнопкой «Проверить сейчас», недавние, ссылки на Agent Graph/Agent Board.
- **Сторож Ship**: фоновый супервайзер процесса. Детерминированная часть замечает простой (порог `watchdogStallMin`, по умолчанию 15 мин), повторные возвраты, ошибки, ожидание ресурсов и очереди, а также предупреждения/ошибки провайдера и переполнение окна контекста по событиям потока; LLM (свежий скрытый поток на модели роли `conductor`, DeepSeek Flash) получает компактную сводку раз в `watchdogIntervalSec` (300 с) и возвращает строгий JSON. Сторож может только безопасно помочь: `kick`, `cleanup`, `free_space`, `archive_done` и коротко уведомить корневой дирижёр (`notify_root`, не чаще раза в 20 мин), гейты владельца не трогает. Его замечания о процессе видны в «Пульта» и `bb ship watchdog`.
- RPC: `ship_projects`, `ship_tasks_list/create/update/delete`, `ship_tasks_import_bd`, `ship_tasks_bd_create`, `ship_tasks_queue/unqueue/start`, `ship_pult_state`, `ship_pult_set`, `ship_watchdog_check`, `ship_free_space`, `ship_system_pause`, `ship_system_resume`.
- CLI: `bb ship tasks list|add|import|queue|start`, `bb ship pult`, `bb ship free-space`, `bb ship watchdog [--run]`, `bb ship pause`, `bb ship unpause`.
- В host `runCommand` PATH дополняется каталогом CLI `bb` до запуска команды (иначе `bb plugin build` в Verify падал с `bb: command not found` из-за профиля bash -lc).

Проверено вживую (`ship-51fa591e`, разработка этой функции через сам Ship: 3 части — data-layer → server-scheduler-bd → ui-tasks-pult, исполнитель ZCode GLM-5.3-Flash, ревью Pi, 41 тест): импорт BD, пауза очереди, два параллельных запуска из очереди (`ship-3366d504`, `ship-0fb8c515`: activeCount 2, 2 lease по 4 ГБ, обе задачи `done`), одобрение обоих дизайн-гейтов кнопками на странице «Пульт».

## Интеграция с Agent Graph

Для каждого запуска создаётся видимый корневой поток **«Ship <slug>: команда»**;
все чипы (дизайн, техплан, ревью плана, исполнитель, ревью части, итоговое
ревью) — его дочерние потоки (`parentThreadId`, уведомления родителю `off`).
Agent Graph показывает их деревом: поток → ход → вызовы инструментов. На
странице Ship есть кнопки «Граф агентов» (`/plugins/agent-graph/graph`) и «Поток
команды». Настройка `runRootThread` отключает корневой поток, `chipVisibility:
hidden` скрывает чипы из графа.

## Инварианты

- У каждого чипа свой git worktree и своя ветка (`ship/<slug>-c-<chipId>`); BB не разрешает двум потокам работать в одной рабочей копии. Ветки частей и ревью не вложены в имя ветки среза (иначе git не даёт создать ref).
- Режим доступа провайдера приводится к его возможностям; всем ролям выдаётся `full` в пределах их одноразового worktree, иначе детерминированный кондижёр встаёт на запросе подтверждения (Antigravity спрашивает разрешение на каждую shell-команду в `accept-edits`).
- Исполнитель обязан закоммитить работу; если HEAD не сдвинулся, дирижёр возвращает замечание «нет коммитов». Verify-команды плана не должны проверять имя ветки/путь среза (это сказано в промпте планировщика), а команды владельца добавляются к проверкам части.
- Пуш, merge в базовую ветку и деплой Ship не делает.
- Пауза: существующий `hold.json` (настройка `holdFilePath`) останавливает
  запуск новых частей и подготовку.
- Память: перед волной берётся `mac-ram-lease acquire` (если включено);
  `BUSY` — ожидание, после завершения/остановки — `release`.
- Идемпотентность: перед spawn чипы сверяются по `pluginMetadata`
  (`shipRunId`, `shipChipId`), сообщения — по маркеру в timeline; события
  `experimental_thread.settled` и фоновая сверка каждые 30 с поднимают
  состояние после перезагрузки плагина.
- Артефакты: ветка среза `ship/<slug>`, копия `<worktreesRoot>/<slug>`,
  досье `docs/ship/<slug>/dossier.md` в ветке среза.

## Настройки (`bb plugin config ship`)

| Ключ | По умолчанию | Смысл |
| --- | --- | --- |
| `roles` | JSON ролей | `provider`, `model`, `reasoningLevel`, `permissionMode` для `architect`, `co-pilot`, `writer`, `review`, `senior`. По умолчанию разные агенты (как в «Команде Ship»): архитектор — `acp-antigravity` `gemini-helium` medium, второй пилот — `acp-antigravity` `claude-sonnet-5-5` medium, исполнитель — **`acp-zcode` `glm-5.3-flash`** (ZCode на подписке Z.ai, есть computer-use для проверки UI), ревьюер — `pi` `deepseek/deepseek-flash` high, стратегический — `acp-zcode` `glm-5.4`. В UI — выпадающие списки агент/модель/усилие из живого каталога BB |
| `verifyCommands` | пусто | Общие команды Verify (по строке), если у части нет своих |
| `worktreesRoot` | `~/ship-worktrees` | Где создавать срез и worktree частей |
| `holdFilePath` | `~/.bb/ship-hold.json` | Файл паузы Ship (пусто — без файла; файл Herdr workday не читается) |
| `memoryLeaseEnabled` | `true` | Бронь `mac-ram-lease` перед волной |
| `chipVisibility` | `visible` | Видны ли потоки-чипы в списке потоков и Agent Graph |
| `runRootThread` | `true` | Создавать видимый корневой поток «Ship <slug>: команда»; чипы — его дочерние потоки (дерево в Agent Graph) |
| `verifyTimeoutSec` | `900` | Таймаут одной команды Verify |
| `maxParallel` | `4` | Частей в работе одновременно (1–4) |
| `projectId` | — | Проект по умолчанию для запуска из UI/CLI |
| `maxActiveRuns` | `2` | Сколько Ship-запусков одновременно ведёт планировщик (1–6; память всё равно проверяется через mac-ram-lease) |
| `queuePaused` | `false` | Очередь Ship на паузе (новые queued-задачи не стартуют; активные и ручной «Запустить сейчас» работают) |

## Проверка

```sh
npm install
npx tsc --noEmit
npx vitest run
bb plugin build
bb plugin install . --yes
bb ship list
```

Живые прогоны (19.12.2026):
- `ship-e228cd57` — первый сквозной проход (дизайн → гейт → план → ревью →
  волна → Verify → ревью части → слияние → итоговое ревью → `done`).
- `ship-6b0fa148` — мультиагентный проход: архитектор Antigravity
  (`gemini-helium`), второй пилот Hermes/GLM-5.3, исполнитель и ревьюеры Pi;
  `done` за ~5 минут.
- `ship-8053bb5e` — мультиагентный проход с интеграцией Agent Graph: корневой
  поток `thr_dmfsaxg4hz` «Ship smoke-graph: команда», 7 дочерних чипов,
  42 узла графа (потоки, ходы, вызовы инструментов), `done`; файл
  `docs/ship/bb-ship-plugin/smoke/graph.md` в ветке среза `ship/smoke-graph`.
- `ship-e0d76ea2` — проход с **ZCode** (подписка) во втором пилоте:
  дизайн-чип `acp-zcode` `glm-5.4` отработал 22:15:57–22:17:27, гейт дизайна
  дал pending-форму в корневом потоке (владелец ответил — форма «Submitted
  Ship: утвердить дизайн»), конвейер дошёл до `done`; в Agent Board видны
  корневой поток, дочерние чипы и Needs attention. Проверка переключения
  модели: поток `acp-zcode` `glm-5.3` на вопрос «какая ты модель» ответил
  «GLM-5.3».
Провайдеры в этом окружении: `acp-zcode` (ZCode, подписка Z.ai, модели
glm-5.4/glm-5.3/glm-5.3-flash), `acp-antigravity` (Gemini Helium, Claude
Sonnet 5.5), `agy`, `acp-hermes-agent` (OpenRouter GLM/Claude и др.),
`acp-opencode`, `pi` (DeepSeek direct/OpenRouter), `acp-glm-acp-agent`
(API-ключ, добавлен через `bb acp add glm-acp-agent`).

Реальные задачи 19.12 (ветки в репозитории, без merge в main):
- **hdr-4pt.42** (`ship-3ac4da5b`, база `codex/herdr-project-queue-1217`, ветка
  `ship/hdr-4pt-42`): 2 части с зависимостью (`fix-null-check` →
  `add-null-cases`) — исполнитель ZCode GLM-5.3-Flash, ревью Pi; `wait-work-time`
  различает `undefined`/`null`/`0`, «Нет данных» при null в любом поле, нули и
  6 прежних примеров сохранены; проверено вручную (`render.validate`,
  `contract.cases`, 12 кейсов, доп. null/zero).
- **hdr-7m2** (`ship-6ccea6a8`, база `main`, ветка `ship/hdr-7m2-port`):
  перенос фикса Pi fetch-аксессора и `test/cli-fetch.mjs` из `c7635ad6`;
  ревью плана Pi вернуло REQUEST_CHANGES (нашло ложнозелёный тест: Pi выходит
  на `--version` до assert; тест не проверял перенесённый файл), план
  пересобран (ревизия 2) с сильными Verify: accessor-регрессия, frozen-fetch
  TypeError, `node --check`, побайтовая сверка с `c7635ad6`; исполнитель ZCode,
  ревью Pi — `done`. Ручная проверка: `OK_ACCESSOR 2`, `OK_REGRESSION`, файлы
  побайтово совпадают, diff к базе — только `pi`, `test/cli-fetch.mjs` и досье.

Провайдеры в этом окружении: работают `acp-antigravity` (Gemini Helium, Claude
Sonnet 5.5), `agy`, `acp-hermes-agent` (GLM-5.3 через OpenRouter),
`acp-opencode`, `pi` (DeepSeek direct/OpenRouter). Codex после снятия
`com.apple.quarantine` с `/opt/homebrew/Caskroom/codex/0.179.0/bin/codex`
запускается, но его запросы к OpenAI сейчас таймаутятся
(`workspace routing discovery timed out`); Claude Code без подписки/через
локальный прокси не проверяем; `acp-glm-acp-agent` добавлен
(`bb acp add glm-acp-agent`), но требует `Z_AI_API_KEY`.

Рекомендуемый порядок обновления исходников: `bb plugin reload ship` после
`bb plugin build`. Установка из рабочей копии BB сохраняет копию в
`~/.bb/plugins/ship/preserved-source` — после переустановки правьте и
собирайте ту копию, либо переустановите из нужного каталога.
