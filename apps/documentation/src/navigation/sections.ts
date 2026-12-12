import { getDocumentRoute } from '../config/documents';

export type SectionIcon = 'code' | 'game' | 'engine' | 'client' | 'workflow' | 'agents' | 'about' | 'history' | 'docs';

interface SectionInfo {
  title: string;
  description: string;
  icon: SectionIcon;
  sidebarClass: string;
  application?: string;
  featured?: boolean;
  tags?: string[];
  details?: string;
}

export type Section = SectionInfo & (
  | { kind: 'category'; directory: string; generated?: boolean; agentInstructions?: boolean; docIds?: string[] }
  | { kind: 'documents'; directory: string }
  | { kind: 'doc'; docId: string }
);

interface SectionGroup {
  id: 'users' | 'developers';
  title: string;
  sections: Section[];
}

export const sectionGroups: SectionGroup[] = [
  {
    id: 'users',
    title: 'Пользователям',
    sections: [
      { kind: 'doc', docId: 'docs/users/index', title: 'Начало работы', description: 'Возможности расширения и инструкции для пользователей.', icon: 'client', sidebarClass: 'auto-continue-sidebar-client', details: 'Установка · Управление · Поддержка' },
      { kind: 'doc', docId: 'docs/users/installation', title: 'Установка и обновление', description: 'Установка готового расширения.', icon: 'client', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'doc', docId: 'docs/users/automation', title: 'Auto Continue и Smart Task', description: 'Запуск, управление и остановка автоматизации.', icon: 'client', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/apps/extension/settings', title: 'Настройки и управление', description: 'Параметры автоматизации.', icon: 'client', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/apps/extension/multiChat', title: 'Multi-Chat Manager', description: 'Управление несколькими чатами.', icon: 'client', sidebarClass: 'auto-continue-sidebar-client', docIds: ['docs/apps/extension/multiChat/sections/dashboard', 'docs/apps/extension/multiChat/sections/profiles', 'docs/apps/extension/multiChat/sections/lifecycle'] },
      { kind: 'doc', docId: 'docs/users/orchestrator', title: 'AI Orchestrator (Beta)', description: 'Работа с проектами и задачами.', icon: 'workflow', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/project/legal', title: 'Правовая информация', description: 'Конфиденциальность, условия использования и обработка данных.', icon: 'about', sidebarClass: 'auto-continue-sidebar-about' },
      { kind: 'doc', docId: 'docs/users/support', title: 'Поддержка', description: 'Помощь при проблемах и контакты.', icon: 'about', sidebarClass: 'auto-continue-sidebar-about' },
      { kind: 'doc', docId: 'CHANGELOG', title: 'История изменений', description: 'Изменения версий проекта.', icon: 'history', sidebarClass: 'auto-continue-sidebar-history' },
    ],
  },
  {
    id: 'developers',
    title: 'Разработчикам',
    sections: [
      { kind: 'doc', docId: 'docs/developers/index', title: 'Начало разработки', description: 'Архитектура, код, проверки и процесс разработки.', icon: 'code', sidebarClass: 'auto-continue-sidebar-workflow', details: 'Код · Тесты · Документация' },
      { kind: 'doc', docId: 'README', title: 'О репозитории', description: 'Структура и устройство проекта.', icon: 'about', sidebarClass: 'auto-continue-sidebar-about' },
      { kind: 'doc', docId: 'docs/apps/extension/index', title: 'Расширение', description: 'Техническая документация расширения.', icon: 'client', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/apps/extension/projectSetup', title: 'Локальная сборка и обновление', description: 'Разработка и установка из исходников.', icon: 'code', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/developers/multi-chat', title: 'Архитектура Multi-Chat Manager', description: 'Контракты, хранение и планировщик.', icon: 'code', sidebarClass: 'auto-continue-sidebar-client', docIds: ['docs/apps/extension/multiChat/sections/architecture', 'docs/apps/extension/multiChat/sections/scheduler', 'docs/apps/extension/multiChat/sections/storage', 'docs/apps/extension/multiChat/rules/sessionRule', 'docs/apps/extension/multiChat/rules/concurrencyRule'] },
      { kind: 'category', directory: 'docs/apps/extension/architecture', title: 'Архитектура', description: 'Слои, интеграции и хранилища.', icon: 'code', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/apps/extension/code', title: 'Код и проверки', description: 'Правила исходного кода.', icon: 'code', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/apps/extension/interface', title: 'Интерфейс и дизайн-система', description: 'Компоненты, состояния и визуальные проверки.', icon: 'client', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/apps/extension/orchestrator', title: 'Архитектура Orchestrator', description: 'Протокол, хранение и правила выполнения.', icon: 'workflow', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/apps/extension/testing', title: 'Тестирование', description: 'Проверки расширения.', icon: 'code', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/apps/extension/performance', title: 'Производительность', description: 'Измерения и бюджеты.', icon: 'code', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'doc', docId: 'docs/apps/extension/cli/index', title: 'Команды расширения', description: 'Сборка и проверки.', icon: 'code', sidebarClass: 'auto-continue-sidebar-client' },
      { kind: 'category', directory: 'docs/apps/documentation', title: 'Сайт документации', description: 'Разработка и публикация сайта.', icon: 'docs', sidebarClass: 'auto-continue-sidebar-docs' },
      { kind: 'category', directory: 'docs/project/agents', title: 'Агенты и skills', description: 'Инструкции агентов и локальные плагины.', icon: 'agents', sidebarClass: 'auto-continue-sidebar-workflow', agentInstructions: true },
      { kind: 'category', directory: 'docs/project/workflow', title: 'Процесс работы', description: 'Ветки и проверки проекта.', icon: 'workflow', sidebarClass: 'auto-continue-sidebar-workflow' },
      { kind: 'doc', docId: 'CONTRIBUTING', title: 'Работа над проектом', description: 'Начало работы для разработчиков.', icon: 'workflow', sidebarClass: 'auto-continue-sidebar-contributing' },
      { kind: 'category', directory: 'docs/project/plans', generated: true, title: 'Планы и аудиты', description: 'Внутренние планы и контроль публикации.', icon: 'workflow', sidebarClass: 'auto-continue-sidebar-workflow' },
    ],
  },
];

export function getSectionRoute(section: Section): string {
  return getDocumentRoute(section.kind === 'doc' ? section.docId : `${section.directory}/index`);
}

export function getOverviewDocument(directory: string): string | undefined {
  for (const group of sectionGroups) {
    for (const section of group.sections) {
      if (section.kind === 'category' && !section.generated && section.directory === directory) {
        return `${section.directory}/index`;
      }
    }
  }
}

export function getStandaloneDocumentClass(id: string): string | undefined {
  for (const group of sectionGroups) {
    for (const section of group.sections) {
      if (section.kind === 'documents' && `${section.directory}/index` === id) return section.sidebarClass;
    }
  }
}
