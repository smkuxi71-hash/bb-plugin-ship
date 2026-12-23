# Обновления плагина ship

Плагин живёт в GitHub: https://github.com/smkuxi71-hash/bb-plugin-ship
Владелец (и коллега) ставят его из Git-источника с диапазоном версий:
`bb plugin install "git:https://github.com/smkuxi71-hash/bb-plugin-ship.git@^0.1.0"`

## Как устроено обновление

BB следит за Git-источником: при выходе новой версии (новый semver-тег)
владелец или агент получает обновление командой `bb plugin update ship` (или
`bb plugin update --all`). Установка с `@^0.1.0` означает: BB ставит новейший
релиз, совместимый с `^0.1.0` (0.1.x; на 0.2.0 диапазон сменит
`bb plugin update ship --range ^0.2.0`).

## Релиз (делает владелец, в каталоге репозитория)

1. Правки в коде/скилле (`app.tsx`, `server.ts`, `lib/`, `skills/ship/SKILL.md`).
2. Поднять версию в `package.json` (semver) и закоммитить.
3. `git tag vX.Y.Z && git push origin main vX.Y.Z`
4. Проверить публикацию: `bb plugin publish --check .`

Пуш тега — единственное, что запускает новую версию. Каталог marketplace
(getbb.app) подхватывает тег по теме `bb-plugin` в течение ~30 минут; прямой
Gит-поток работает сразу после пуша тега.

## У коллеги (Windows)

- Установка: `bb plugin install "git:https://github.com/smkuxi71-hash/bb-plugin-ship.git@^0.1.0" --yes`
- Обновление: `bb plugin update ship` (или `bb plugin update --all`), затем
  `bb plugin reload ship` при необходимости.
- Проверка, что есть новее: `bb plugin outdated`
- Переустановка с нуля: `bb plugin remove ship`, затем install заново
  (данные, секреты и настройки удаляются — для переноса лучше не трогать).

## Версия в исходнике

`SOURCE-REVISION` — ревизия исходной ветки, из которой собран плагин. Не
редактируется руками; при релизе обновляется автоматически/владельцем.
