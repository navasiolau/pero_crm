# Деплой PERO CRM

GitHub Actions проверяет push в `staging` и `main`, затем публикует образ в GHCR.
Watcher соответствующего сервера скачивает образ и по умолчанию обновляет только `web`.
Opt-in раздел КП использует согласованную пару web/renderer, описанную ниже.
Изменения попадают в `main` после локальной и реальной staging-приёмки.

| Ветка | Hostname | Каталог / Compose project | Образ |
|---|---|---|---|
| `staging` | `crm-staging` (CT101) | `/opt/crm-staging` / `crm-staging` | `ghcr.io/navasiolau/pero_crm:staging` |
| `main` | `crm` (CT100) | `/opt/crm` / `crm` | `ghcr.io/navasiolau/pero_crm:main` |

В CI обязательны тесты watcher, проверки приложений, lint, typecheck и сборка.
Оба jobs публикации, CRM и Telegram-бот, требуют `success` полной unit matrix, native job и Linux141 renderer job:
failure, skipped или cancelled блокируют новый moving tag. Образы имеют дополнительный тег
`sha-<полный Git SHA>` и OCI label `org.opencontainers.image.revision`.

## Opt-in КП: автоматическая пара образов

До сквозной приёмки `PERO_KP_ENABLED=0`, новый профиль выключен. Для согласованного включения устанавливаются принятый `watch-crm.py` и отдельный `docker-compose.kp.yml`, сохраняется существующий стандартный override и задаётся приватный renderer secret. W07 controller/entrypoint, locks и расписания сохраняются.

CI сначала испытывает отдельный Linux141 renderer OCI без сети/БД, затем строит web с label `pero.kp.renderer-index` равным этому digest. Выпускные теги обоих назначаются только после всех gates, без rebuild; labels protocol1/revision/run/attempt/source/font/template связывают их с одним выпуском. Artifact `kp-release-*` содержит аудируемый packet с immutable refs и рецептом воспроизведения.

### Передача образов в CI

Для чтения статуса, jobs, логов и artifacts через GitHub API с Windows используется выделенный `GITHUB_ACTIONS_READ_TOKEN` из ignored `D:\Projects\pero_crm_v2\.env`. Ключ читается программно без вывода значения; браузер владельца и серверный GHCR deploy token для мониторинга CI не используются. Этот read-only ключ не добавляется в workflow: jobs используют штатный `GITHUB_TOKEN`.

После собственных проверок producer сохраняет original OCI с provenance в **приватный** пакет GHCR под уникальным тегом `ci-<run>-<attempt>-<полный SHA>`. Для web/бота используются существующие приватные пакеты. Выпускной `pero_kp_renderer` публичен, поэтому служебные renderer images хранятся отдельно в приватном `pero_kp_renderer_ci`; публичность выпускного пакета не меняется. Приватность и владелец существующего пакета проверяются до upload. Только новый renderer CI package допускает первоначальный404: GHCR создаёт пакет private по умолчанию, после создания видимость проверяется повторно до выдачи handoff. Служебный тег не является выпуском и не используется watcher. PR не выполняют registry login/upload.

В Actions передаются только `web-handoff-*`, `bot-handoff-*` и `renderer-handoff-*`: один JSON не более 2 MiB, без filesystem layers и tar. SHA-256 всего JSON закреплён в outputs успешного producer; consumer проверяет identity, исходный OCI index, config/layers/provenance и метаданные. Полные локальные OCI validators до runtime/tests сохраняются. Types и plain JS бота передаются по прежним строгим контрактам; срок метаданных — 1 день, малого release packet — 30 дней.

Только после успеха всех unit/native/renderer gates publisher назначает тому же digest `sha-*` и `main`/`staging`. Для renderer сначала проверяются/монтируются blobs из приватного CI package в прежний выпускной package средствами самого GHCR, затем передаются только исходные OCI manifests. Если mount недоступен, выпуск останавливается: fallback скачивания слоёв через runner отсутствует. Renderer готовится первым, до изменения web discovery tag. Для web/бота достаточно PUT исходного index внутри того же package. Образ не пересобирается, filesystem layers не скачиваются на publisher runner. Прежние сборочные кэши и параллельность jobs сохраняются. Фактическая скорость подтверждается обычным CI/staging, а не формой workflow.

Отдельный workflow `Cleanup CI image candidates` запускается ежедневно в 03:37 UTC (06:37 Europe/Moscow), на default branch `main`. Ручной запуск по умолчанию делает только dry-run. Allowlist: `pero_crm`, `pero_telegram_bot`, `pero_kp_renderer_ci`; прежний публичный renderer package исключён. Удаляются только `ci-*` собственного формата старше 72 часов от завершённых CI/CD push-запусков и доказанно принадлежащие им незащищённые дочерние manifests. Все `main`/`staging`/`sha-*`, неизвестные tags, их достижимые manifests, активные runs и неизвестные orphan сохраняются. До удаления строится полный план; inventory, exact version IDs/tags/digests и run state проверяются повторно. Ошибка/403/drift останавливают очистку без расширения доступа или fallback удаления.

Для cleanup используется штатный `GITHUB_TOKEN` с `packages: write` и `actions: read`. Repository должен иметь admin role к этим пакетам; GitHub предоставляет её по умолчанию пакетам, опубликованным данным workflow. Текущий статус Container registry billing и механика удаления описаны в [GitHub Packages billing](https://docs.github.com/en/billing/concepts/product-billing/github-packages#free-use-of-github-packages) и [Deleting and restoring a package](https://docs.github.com/en/packages/learn-github-packages/deleting-and-restoring-a-package). Новых PAT/secrets не требуется. Старые Actions artifacts эта автоматизация не удаляет.

В выключенном режиме watcher подготавливает только web. При включённом профиле он получает renderer по digest, указанному в web, проверяет совместимость пары и повторно сверяет конфигурацию, контейнеры, discovery tag и DB ID/mounts. Compose получает точные `repository@sha256` и флаги `--no-deps --no-build --pull never`. Частичная публикация оставляет работающую пару в обычном режиме.

Ошибка запуска/здоровья приводит к image-only rollback обоих на сохранённые локальные IDs и проверке старой пары. При первой активации удаляется только новый private renderer без постоянных mounts. На rollback резервируется45 секунд сверх прежнего15-секундного postcheck внутри общего200-секундного deadline; внешний W07 timeout не меняется. Неизвестный drift останавливает работу, а не исправляется. Проверки SQL/данных и миграций не подменяются проверкой container/mounts. Постоянных image pins и ручного режима последующих обычных релизов этот путь не вводит.

## Файлы и запуск watcher

В каталоге каждой среды находятся:

```text
.env                         # секреты среды, chmod 600
docker-compose.yml           # deploy/docker-compose.server.yml
docker-compose.override.yml  # если есть: локальные healthchecks и настройки
Caddyfile                    # deploy/Caddyfile.lxc
watch-crm.py                  # deploy/watch-crm.py
```

Сервер использует Python 3.10+, Docker Compose v2, Docker Buildx и GNU `timeout`.
Buildx получает метаданные discovery tag через существующий доступ cron к GHCR
(`read:packages`). [Справка Docker](https://docs.docker.com/reference/cli/docker/buildx/imagetools/inspect/)

Production entrypoint `watch-prod.sh` выполняет:

```sh
#!/bin/sh
set -eu
cd /opt/crm
exec /usr/bin/python3 /opt/crm/watch-crm.py
```

На staging внешний `/opt/crm-staging/watch-staging.sh` **сохраняется**: он вызывает
W07 controller, который удерживает общий lock, проверяет active run и SHA внутреннего
watcher. В `/var/lib/pero-staging-refresh/watcher.original.sh` устанавливается
аналогичный внутренний entrypoint с `/opt/crm-staging`; его точный SHA сохраняется
в существующем `watcher.json` с прежним owner. Прямой cron на Python для staging
обходит W07 и запрещён.

Watcher сам не изменяет cron, `.env`, compose, override или W07. Hostname и текущий
каталог выбирают строго одну среду; произвольного аргумента цели нет. Docker
использует только локальный Unix socket. Стандартный `docker-compose.override.yml`
всегда включается в итоговую конфигурацию. Альтернативные неоднозначные compose-файлы
и symlink-файлы приводят к отказу.

## Поведение и защита данных

Перед pull проверяются итоговый ожидаемый образ, допустимая pull policy,
healthcheck web, labels project/service/working_dir контейнеров и mount данных БД.
Старый `image: sha256:…` или `pull_policy: never` в override запрещают запуск;
watcher сам их не исправляет. Отсутствующий или остановленный контейнер не запускается.

Каждые пять минут watcher сверяет GHCR digest и полный SHA. При неполном кэше
он передаёт deploy flock отдельному процессу. Этот процесс скачивает недостающее
по immutable digest с пределом 10 минут на каждый образ. При обрыве следующий
проход использует уже проверенный кэш. На staging проверка active marker W07
во время скачивания останавливает всю группу CLI при начале refresh. После
refresh подготовка продолжится в очередном слоте расписания.

Готовый выпуск вызывает штатный entrypoint. Staging проходит существующий W07
и заново проверяет тег, кэш, Compose и БД. Совпадающие здоровые контейнеры дают
`unchanged`. При переключении контейнеры получают неизменяемые ссылки из кэша.
Локальный branch tag web сверяется с работающим образом после health-проверки,
чтобы W07 продолжал запускать именно текущий web при refresh.

Бюджет переключения — 200 секунд. Последние 15 секунд зарезервированы для
postcheck БД, ещё 45 секунд зарезервированы для восстановления пары. Команда
оставляет до 5 секунд на завершение process group. Внешний timeout W07 — 240 секунд.

ID и весь список mounts БД сравниваются до/после обновления и при ошибке up/health.
Watcher не выполняет SQL, `exec` в БД, seed/reset/restore/down или удаление томов.
Web-only путь не удаляет контейнеры; opt-in KP удаляет лишь свой новый private renderer
при откате неудачной первой активации. Нездоровый web не вызывает отката данных. Guard mismatch
требует остановиться и изучить причину, а не автоматически «починить» конфигурацию.

Пользователь отдельно запретил прямые действия с production DB. Staging DB
самообновляется существующим refresh; её не пересоздают и не наполняют фикстурами
ради проверки watcher. Локальные тесты watcher полностью изолированы fake adapter
и не подключаются ни к какой БД. Остальные локальные проверки CRM используют
существующую локальную БД по правилам текущей задачи.

Миграции приложения выполняются штатным entrypoint нового образа. Для явно
включённого защищённого режима watcher предварительно выполняет тот же Prisma
init и сверку грантов под отдельным мигратором из неизменяемого образа каждого
выпуска. Для production предусмотрен [пример постоянного override](docker-compose.runtime-privileges.production.yml)
и [порядок переключения и восстановления](../docs/CRM_RUNTIME_DATA_PRIVILEGES.md#production).
Неизменность DB container/mounts доказывает сохранность подключения к хранилищу,
а поведение миграций подтверждается отдельной приёмкой.

Watcher пишет JSON с результатом (`deployed`, `unchanged`, `preparation-scheduled`,
`deferred`, `busy`, `error`), идентификаторами образов и контейнеров, известным SHA и кодом ошибки.
Окружение, сырой compose config, Docker stderr и healthcheck output не выводятся.
У старого опубликованного образа revision может отсутствовать; это не заменяется
предположением о SHA. Ошибка возвращает exit code 1.

W07 перехватывает stdout, поэтому тот же результат независимо сохраняется в
`/var/lib/pero-crm-deploy/result.json` (атомарный последний результат) и добавляется
в `/var/log/pero-crm-deploy.jsonl` (история). Каталог состояния принадлежит root
с mode 700, оба файла — root с mode 600; подмена типом/владельцем/небезопасными правами
вызывает отказ. Watcher не удаляет и не ротирует существующие журналы.

Для наблюдения оператор читает `/var/lib/pero-crm-deploy/deployment.json`
с правами root. В нём есть `currentRevision`, `targetRevision`, оба известных
digest, `phase`, `reason` и `nextAttemptAt` в UTC. `ready` означает готовый кэш,
`retry` указывает причину и следующий пятиминутный слот. `deployed` означает,
что watcher подтвердил целевой образ или пару и здоровье. Во время активного W07
внешний wrapper может пропустить проход. После завершения W07 достаточно дождаться
штатного слота.

## Замена установленного watcher

`install-crm-watcher.py --replace-installed --manifest ... --candidate ...`
проверяет release SHA и SHA256 кандидата, исходные хеши helper и защищённых
файлов, текущее расписание, running revision, DB ID/StartedAt/mounts.
Manifest дополнительно содержит `paired`, `runningRevision`, `dbStartedAt`
и точный текущий `helperMode` в виде целого числа.
В `before` входят helper, cron, entrypoint, используемые Compose-файлы,
а на staging также внутренний entrypoint W07 и его metadata.
Installer под действующими блокировками атомарно заменяет helper, сохраняет его
предыдущую копию и receipt и проверяет контейнеры и защищённые файлы после записи.
При `replacement-unknown` оператор сверяет установленный SHA и receipt перед повтором.
Успешная установка подтверждает замену helper. Фактический выпуск принимается
по OCI digest работающих контейнеров и HTTPS health после штатного CI.

## Восстановление автодеплоя после security pin

Восстановление выполняет оператор после ревью. Оно не сводится к снятию комментария
с cron: старый override способен удерживать прежний образ.

Однократный `install-crm-watcher.py` принимает reviewed JSON manifest и candidate
файл через `--manifest` и `--candidate`. Manifest содержит `hostname`, `runId`,
`validatedRevision`, `helperSha256`, точные `dbContainerId`/`dbMounts` и словарь
`before` (абсолютный путь → текущий SHA256) для cron, override, entrypoint, а на
staging также `watcher.original.sh`/`watcher.json`. Полный deploy helper сначала
проходит локальные проверки и review; git-ревизия кандидата проходит CI.

Installer сохраняет защищённые оригиналы и receipt в
`/var/lib/pero-crm-watcher-rollout-<runId>`, сохраняет внешний W07 wrapper и
активирует только собственную строку cron последним действием. Перед заменой cron
durable receipt получает `activation-intent`. Ошибка после начала этой замены
возвращает `activation-unknown` (exit 2) с readback, а не обещание paused: нужно
осмотреть cron и receipt, не повторять установку или rollback вслепую.

1. Сохранить защищённые копии текущих cron/override/entrypoint/W07 metadata и их SHA;
   убедиться в принятом CI и ожидаемом image текущей ветки. Проверки БД ограничить
   Docker metadata: container ID, project/working-dir labels и mounts, без SQL.
2. Сначала на staging установить проверенный watcher; сохранить внешний W07 wrapper,
   обновить только его внутренний entrypoint и соответствующий SHA. Точечно убрать
   старый image/pull-policy pin, сохранив healthchecks и прочие настройки.
3. Восстановить только строку watcher в текущем cron с сохранением heartbeat-изменений.
   Старый `pin.resume` с историческим cron SHA применять нельзя, если cron изменялся.
4. Запустить штатный внешний staging entrypoint, проверить JSON, фактический
   image/revision/health и прежние DB identity/mounts; повторный запуск даёт `unchanged`.
   Проверить, что W07 продолжает блокировать пересечение с refresh.
5. Только после staging-приёмки и успешных тестов `main` выполнить тот же цикл для
   production. Результаты и точные image IDs записать в отдельное live evidence.

При отказе сохранить состояние и восстановить прежнюю строку cron из проверенной
копии, если это необходимо. Возврат приложения к предыдущему immutable image —
отдельное reviewed действие с оценкой совместимости миграций; автоматического
восстановления БД нет. Не запускать `docker compose down` или удаление volumes.

## Локальные проверки

### Хранение Docker-образов

Watcher сохраняет текущую и две предыдущие различные успешные версии, включая
связанные web/renderer. Ссылки всех существующих контейнеров, в том числе
остановленных, защищены; именованные теги и связанные renderer-кандидаты также
сохраняются. Владение старым образом подтверждается защищённым журналом или
проверяемой привязкой к репозиториям CRM; неизвестные образы пропускаются.

До pull нужен запас **3 GiB** на root/Docker/containerd filesystems. Если места
меньше, выполняется ограниченная уборка по точным image IDs. Если запаса всё ещё
нет, возвращается `insufficient-image-space` **до pull/up**. После успешного
обновления и при `unchanged` уборка продолжается; за фазу рассматривается не более
20 кандидатов с учётом общего deadline и резервов postcheck/rollback.

Используется только `docker image rm --no-prune <полный ID>` после повторной
проверки ссылок и metadata. Force, общие prune, SQL, команды к БД, изменения
volumes/сетей, очистка файлов клиентов, журналов или restic не используются.
Стандартные CI, startup command и миграции приложения остаются прежними.
Поле `image_cleanup` в результате показывает запас, защищённые версии,
удалённые/пропущенные IDs и ограничение прохода; ошибка уборки после успешного
health не откатывает здоровое приложение.

Для read-only просмотра плана на выбранном host из его штатного каталога:

```sh
python3 watch-crm.py --image-retention-dry-run
```

Перед установкой helper сравнивают SHA источника и установленного файла,
проверяют цель, текущую пару, идентичность БД и W07. Установка Python helper
не происходит автоматически вместе с web image. Исходный append-only журнал
deployment сохраняется; неполная история не выдаётся за проверенное окно отката.

```text
python -m unittest discover -s deploy/tests -v
openspec validate --specs --strict
git diff --check
```

Исторический RED старого алгоритма сохраняется в archived
`restore-crm-autodeploy/evidence.md`; его отдельная executable модель закрыта.
Зелёные unit-тесты не подтверждают установленный cron, здоровье сервера или
фактический deployment.

Linux-тест отдельно запускает дочерний процесс с потомком, который игнорирует
SIGTERM, проверяет их завершение после timeout и права локального журнала.
Он не обращается к Docker daemon или БД и автоматически выполняется в Linux CI;
на Windows эти две POSIX-проверки отмечены как skipped.
