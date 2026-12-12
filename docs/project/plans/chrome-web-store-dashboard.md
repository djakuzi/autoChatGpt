# Chrome Web Store — поля Developer Dashboard

Рабочий лист заполнения, 2026-12-12. Не является разрешением на выпуск или сертификацией. Актуальный публичный бренд — ChatForge AI; версия кандидата — 4.4.0. Заполнять после сверки с окончательным пакетом. Не отправлять на модерацию неподтверждённые заверения о соответствии.

## Store listing

| Поле | Значение |
| --- | --- |
| Name | ChatForge AI (из manifest) |
| Short description | Управление диалогами ChatGPT: продолжение, отслеживание задач и координация нескольких чатов. |
| Category | Workflow & Planning |
| Language | Russian |
| Homepage | https://djakuzi.github.io/ChatForgeAI/docs/ |
| Support URL | https://djakuzi.github.io/ChatForgeAI/docs/users/support/ |
| Support email (если поле доступно) | djakuzi.support@gmail.com — выбранный адрес пользовательской поддержки, допустимость обработки персональных данных ещё не подтверждена |
| Store icon | apps/extension/assets/icon-128.png, проверить итоговый файл |
| Screenshot | Минимум один реальный скриншот 1280x800 или 640x400, максимум пять |
| Small promo, marquee, video | Не заполнять — необязательные материалы |

Владелец подтвердил доступность главной страницы сайта; деплой main успешен. Отдельные URL поддержки и действующей политики ещё не подтверждены. Локализация на английский не входит в текущий объём.

### Detailed description (RU)

ChatForge AI — независимое расширение для управления рабочими процессами в ChatGPT.

- Auto Continue: продолжение выбранного диалога с настроенным текстом, задержкой, лимитом итераций и условиями остановки.
- Smart Task: управление ходом задачи по маркерам в ответах и настройкам пользователя, с ограничениями повторных попыток.
- Multi-Chat Manager: управление выбранными чатами, их очередью, состоянием и профилями.
- AI Orchestrator (Beta): организация проектов, задач и взаимодействия между назначенными чатами; экспериментальные автоматические цепочки могут формировать сообщения из результатов предыдущих этапов. При необходимости доступны проверки публичных метаданных репозитория, CI и релизов GitHub.

Для работы расширение читает содержимое поддерживаемых диалогов в браузере и может автоматически отправлять сообщения в выбранные чаты, включая программно сформированный контекст. Настройки и данные задач хранятся локально. При использовании интеграций сообщения передаются в ChatGPT, а выбранные публичные идентификаторы репозитория и ревизий — в GitHub. Экспорт и копирование выполняются по действию пользователя.

Для использования требуется доступ к ChatGPT. Расширение бесплатно, не предоставляет подписку на ChatGPT и не является официальным продуктом OpenAI или GitHub.

Перед использованием проверьте настройки, выбранные чаты и условия сторонних сервисов. Подробности обработки данных и управления ими приведены в политике конфиденциальности.

## Privacy practices

### Single purpose

Manage ChatGPT conversation workflows through configurable conversation continuation, task tracking, multi-chat session management, and coordination of related tasks across selected chats.

### Permission justifications (EN)

| Permission | Draft justification |
| --- | --- |
| activeTab | Provides temporary access to the active tab when the user opens the extension, allowing it to identify a supported ChatGPT conversation and connect its bundled scripts without persistent site access in single-chat mode. |
| alarms | Schedules queued multi-chat session operations when the Manifest V3 service worker may be suspended. A one-shot alarm provides a fallback for in-memory scheduling and is cleared when no eligible queued operation remains. |
| scripting | Injects bundled scripts into supported ChatGPT tabs to read conversation state, connect controls, and perform configured conversation actions, including message preparation and sending. |
| storage | Stores local settings, profiles, consent records and operational state, including session locks and multi-chat queue state, using Chrome Storage across extension contexts. |
| Optional host access: https://chatgpt.com/* | Requested when the user enables multi-chat access to identify and connect to supported conversations across tabs, including inactive tabs, and manage selected workflows without opening the popup on each tab. |

### Remote code and data usage

Не выбирать ответ о remote code только по отсутствию внешнего JavaScript: финальная оценка программно формируемых цепочек и входных данных Orchestrator остаётся открытой. Подробная карта категорий и оснований: [Privacy practices](./chrome-web-store-privacy-practices.md). Предварительно раскрываются Website content, Personal communications, Web history (только поддерживаемые чаты) и User activity (только состояние и действия расширения). Остальные категории сверить с фактическим содержимым, определениями полей и поведением финального пакета. Не ставить отрицательные ответы автоматически из-за локального хранения.

Privacy policy URL: https://djakuzi.github.io/ChatForgeAI/docs/legal/privacy-policy/ — заполнить после опубликования действующей политики и проверки доступности без входа. Редакция 1.0 принята владельцем для 4.4.0; перед использованием URL проверить опубликованную редакцию. Limited Use и прочие заверения не отмечать до установления соответствия. Согласие пользователя не заменяет проверку разрешённости обработки и отправок.

## Distribution и аккаунт

Бесплатное распространение. Предпочтение владельца — публично во всех доступных странах с учётом применимых ограничений и доступности интеграций. На предоставленном владельцем скриншоте настроек Dashboard выбраны Non-Trader и публичное имя djakuzi; контактный email издателя подтверждён интерфейсом. Это не проверка юридической применимости статуса. Профиль просмотрен по предоставленному скриншоту; владелец сообщил о включении 2FA. Повторная авторизованная проверка не проводилась. Адрес входа и конкретное значение отдельного контакта издателя в репозитории не фиксировать. Пользовательская поддержка — отдельно djakuzi.support@gmail.com. Не изменять Dashboard, не отправлять и не подтверждать декларации от имени владельца без разрешения.

## Публикация через GitHub Actions — после первого релиза

Первичная загрузка вручную через Dashboard. Владелец сообщил, что проект Google Cloud создан, но дальнейшую настройку отложил. Сервисный аккаунт и доверенных тестировщиков пока не добавлять. После первой публикации — отдельная задача CI/CD: Chrome Web Store API v2, авторизация предпочтительно через Workload Identity Federation при подтверждённой совместимости, минимальные права, отдельное защищённое окружение, загрузка только проверенной новой версии, обработка статуса модерации. Не запускать публикацию на каждый merge. Не хранить ключи в репозитории. Не считать будущую автоматизацию обязательным условием первого релиза.

## Test instructions (EN)

ChatForge AI manages selected ChatGPT conversations. The interface is currently in Russian. It has no separate account. ChatGPT requires its own authorized access. The extension includes Auto Continue, Smart Task, Multi-Chat Manager and AI Orchestrator (Beta). Features can read responses, prepare and send follow-up messages, and transfer selected or dynamically generated context between configured chats. The GitHub integration checks public repository metadata using GET requests.

The production review instructions must identify the verified version, explain consent, optional site access, start/stop controls, and all authorized review scenarios, including automated chains. Do not provide fabricated credentials, require access to a private developer repository, or instruct reviewers to bypass authentication, geographical restrictions, rate limits or other safeguards. Actual reviewer test access and permitted end-to-end scenarios have not yet been confirmed.

## Условия отправки

- Действующая политика и частный канал запросов о данных подтверждены; [юридический регламент](./chrome-web-store-legal-operations.md) выполнен.
- Разрешённость публичных сценариев и соблюдение требований магазина подтверждены, а не только описаны.
- Production consent, Vault, миграция и финальный ZIP проверены; реальные скриншоты соответствуют этому пакету.
- Заполнены обязательные поля, получено решение владельца об отправке.

[Developer Dashboard](https://chrome.google.com/webstore/devconsole) · [Инструкция Store listing](https://developer.chrome.com/docs/webstore/cws-dashboard-listing) · [Инструкция Privacy practices](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy) · [Основной план](./chrome-web-store-readiness.md).
