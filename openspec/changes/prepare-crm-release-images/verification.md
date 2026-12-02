# Проверка №277

## Локальные проверки

- OpenSpec strict и `git diff --check` прошли. На Windows 105 проверок из 109 прошли. Четыре проверки Linux прошли в [backend job CI №476](https://github.com/navasiolau/pero_crm/actions/runs/46926674642/job/143624004277) вместе со всей deploy-suite.
- Отдельно проверены две передачи по 350 секунд, 200-секундный бюджет переключения, повтор со скачиванием только отсутствующего образа, смена digest с прежним и новым SHA, отказ при нехватке места и защита рабочей пары при сбое.
- Сценарий W07 в Linux использует тестовый active marker и реальные процессы CLI с потомком. Подтверждено завершение группы процессов и возобновление после снятия marker.

## Staging

- Штатный watcher заменён под блокировками при подтверждённой работе `6a95dc3b`. Код установлен из ревизии `edbb225130f58ba6560e8b81ea78080de7d961b2`, SHA256 helper `00595a481b461e7b8dfadab0d5e40407f29beaf3aa452588c8319589a6127eb7`.
- Сверены идентичность контейнеров, расписание, хеши внешнего и внутреннего entrypoint W07 и metadata. На staging сохранены прежние права helper `0755`. Первый штатный проход в 19:35 МСК подтвердил прежний релиз `unchanged`, статус `deployed` и HTTPS health 200.
- Обе попытки [CI №476](https://github.com/navasiolau/pero_crm/actions/runs/46926674642) завершились `fetch failed` в native job при передаче OCI в служебный GHCR. Первая остановилась на bot, вторая на web. CI заблокировал оба jobs публикации после каждого отказа.
- Обе ошибки произошли во время [инцидента GitHub Actions и Webhooks 2 декабря](https://www.githubstatus.com/incidents/121bhnw0ptrb). Повторная публикация выполняется штатным CI с тем же кодом watcher.
- [CI №477](https://github.com/navasiolau/pero_crm/actions/runs/46933763895) прошёл 7 из 7 проверок. Ревизия `a954398ab52028e367f30f250ecf63acd35eb9f3` добавляет эту запись OpenSpec и содержит тот же helper. Linux deploy-suite прошла 109 проверок.
- Штатный проход в 20:45:05 МСК запланировал подготовку. В snapshot наблюдались `queued`, `preparing-web` и `deployed`. Выкладка завершилась в **20:47:51 МСК**. Внешний HTTPS health и login вернули 200, web, renderer, proxy и БД healthy.
- Пакет CI и работающие сервисы совпали по digest. Web `sha256:52e9febc4a69cc008f979728b91b42ec3d8b152c5ead087c62edf64753a70574`. Renderer `sha256:bb1d883f780a5a04d9724352a4b36ec7c5318cb3951ee570240c017a3167e9f4`. Сверены идентичность и время старта БД, том и хеши W07. Локальный branch tag совпал с работающим web.

## Production

- Установщик вернул `replacement-unknown` и оставил исходную квитанцию `install-intent`. Независимое чтение подтвердило SHA256 установленного helper, прежние права `0700`, хеши Compose, cron и entrypoint, прежние ID и время старта контейнеров, том БД и HTTPS health 200. Следующий штатный проход в 20:50:08 МСК подтвердил `unchanged` и записал статус работы нового helper.
- В `main` fast-forward вошёл точный принятый SHA `a954398ab52028e367f30f250ecf63acd35eb9f3`. Сверены refs `main` и `staging` и состав выпуска №277.
- В первой попытке [CI №478](https://github.com/navasiolau/pero_crm/actions/runs/46934821824) Linux deploy-suite, native и renderer проверки прошли. CI остановил jobs публикации после отказа двух браузерных тестов, восстановления прокрутки канбана и отображения имён файлов изделия. Те же проверки прошли на staging для того же SHA. При локальном повторе обоих файлов прошли все 5 тестов. Повторный выпуск сохраняет код №277 и проверки CI.
- На повторной staging-проверке [CI №479](https://github.com/navasiolau/pero_crm/actions/runs/46935246439) обе группы браузерных тестов прошли. Процесс renderer smoke завершился с кодом 1 на этапе `container-start`. Jobs публикации пропущены.
- В [CI №480](https://github.com/navasiolau/pero_crm/actions/runs/46940637776) обе группы браузерных тестов и smoke рендерера прошли. Передача проверенного renderer OCI в служебный GHCR завершилась `CI registry command failed`, поэтому CI пропустил jobs публикации.

## Повторная приёмка staging

- После восстановления GitHub Actions [CI №481](https://github.com/navasiolau/pero_crm/actions/runs/46948499186) прошёл 7 из 7 проверок для `e1b4f3b13a1df15de55dfb27fc9fdbc5bb12ce26`.
- После публикации запущен штатный entrypoint staging через W07. Наблюдались `preparing-web`, `preparing-renderer`, `ready`, `activating` и `deployed`. Пара развернулась в **22:19:23 МСК**. Внешний HTTPS health и login вернули 200, подтверждены прежние том и время старта БД, cron и W07.
- Web `sha256:89e292b5c45f6576ab8d64586a38c62687a6c3edad43e3f5068fa86dc97ba972`. Renderer `sha256:6204a66c92b4f0f7a391f3d38a0b9cf7a7ab5ff34df3cf9787756d1e72bd9912`. Оба digest совпали с пакетом CI. Хеш установленного watcher совпал с исходником принятого SHA.
- `main` переведён fast-forward на принятый `e1b4f3b1`. Refs `main` и `staging` совпадают.
- На 22:26 МСК для `e1b4f3b1` в `main` GitHub API не показал workflow run или check suite. В 22:25 GitHub подтвердил потерю части событий push и рекомендовал отправить новый коммит. Повторён штатный выпуск с этой записью о приёмке, тем же helper и теми же проверками. [Инцидент](https://www.githubstatus.com/incidents/121bhnw0ptrb)
