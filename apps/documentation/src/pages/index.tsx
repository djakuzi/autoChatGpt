import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';
import Icon from '../components/Icon';
import SectionCard from '../components/home/SectionCard';
import RecentDocuments from '../components/home/RecentDocuments';
import { sectionGroups } from '../navigation/sections';
import styles from './index.module.css';

function focusSearch() {
  document.querySelector<HTMLButtonElement>('.auto-continue-search-trigger')?.click();
}

export default function HomePage() {
  const { siteConfig } = useDocusaurusContext();

  return (
    <Layout title="Документация проекта" description="Руководство пользователя и документация разработчика ChatForge AI">
      <main className={styles.page}>
        <header className={styles.hero}>
          <p className={styles.eyebrow}><span className={styles.brandPoint} /> CHATFORGE AI / DOCUMENTATION</p>
          <h1>Документация проекта</h1>
          <p className={styles.intro}>Выберите руководство пользователя или техническую документацию проекта.</p>
          <button type="button" className={styles.search} onClick={focusSearch}>
            <Icon name="search" className={styles.searchIcon} />
            <span>Поиск по документации</span>
            <kbd className={styles.shortcut}>Ctrl / ⌘ K</kbd>
          </button>
        </header>

        <section aria-labelledby="audiences" className={styles.section}>
          <h2 id="audiences">Разделы документации</h2>
          <div className={styles.grid}>
            {sectionGroups.map(group => (
              <SectionCard key={group.id} section={{ ...group.sections[0], title: group.title }} />
            ))}
          </div>
        </section>

        <RecentDocuments baseUrl={siteConfig.baseUrl} className={styles.section} />

        <footer className={styles.footer}>
          <span>ChatForge AI</span>
          <span aria-hidden="true">·</span>
          <a href="https://github.com/djakuzi/autoChatGpt">GitHub</a>
        </footer>
      </main>
    </Layout>
  );
}
