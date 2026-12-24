import { fileURLToPath } from 'node:url';
import type { DefaultTheme, HeadConfig, LocaleSpecificConfig } from 'vitepress';
import { defineConfig } from 'vitepress';
import { DETECT_LANGUAGE, LANGUAGES } from './languages.js';
import type { Language } from './languages.js';

const SITE = 'https://synclith.devbreak.dev';
const REPOSITORY = 'https://github.com/dev-break/synclith';
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

interface Texts {
  label: string;
  description: string;
  nav: [docs: string, demo: string];
  groups: [use: string, understand: string, check: string, run: string];
  /** In the order of PAGES. */
  pages: string[];
  theme: DefaultTheme.Config;
  search: DefaultTheme.LocalSearchOptions['translations'];
}

/** Pages of the documentation by group. */
const PAGES = [
  ['getting-started', 'client', 'server', 'server-node', 'integration'],
  ['problem', 'architecture', 'protocol', 'consistency', 'security'],
  ['benchmarks', 'testing'],
  ['demos', 'production', 'limitations'],
];

const TEXTS: Record<Language, Texts> = {
  en: {
    label: 'English',
    description:
      'Synclith keeps any kind of reference data in the browser and in sync with the server. For Vue, React and TypeScript, with Node.js or Python.',
    nav: ['Documentation', 'Demo'],
    groups: ['Use it', 'Understand it', 'Check it', 'Run it'],
    pages: [
      'Getting started',
      'Client guide',
      'Server guide, Python',
      'Server guide, Node.js',
      'Gradual adoption',
      'Problem analysis',
      'Architecture',
      'Protocol',
      'Consistency',
      'Security',
      'Benchmarks',
      'Testing',
      'Demo applications',
      'Production checklist',
      'Limitations and roadmap',
    ],
    theme: {
      outline: { level: [2, 3], label: 'On this page' },
      editLink: { pattern: editPattern, text: 'Edit this page on GitHub' },
    },
    search: undefined,
  },
  ru: {
    label: 'Русский',
    description:
      'Synclith хранит в браузере любые справочники и следит, чтобы они совпадали с данными на сервере. Для Vue, React и TypeScript, с сервером на Node.js или Python.',
    nav: ['Документация', 'Демо'],
    groups: ['Использование', 'Устройство', 'Проверка', 'Запуск'],
    pages: [
      'Начало работы',
      'Клиент',
      'Сервер на Python',
      'Сервер на Node.js',
      'Постепенное внедрение',
      'Анализ проблемы',
      'Архитектура',
      'Протокол',
      'Согласованность',
      'Безопасность',
      'Замеры',
      'Тестирование',
      'Демо-приложения',
      'Подготовка к эксплуатации',
      'Ограничения и планы',
    ],
    theme: {
      outline: { level: [2, 3], label: 'На этой странице' },
      editLink: { pattern: editPattern, text: 'Исправить эту страницу на GitHub' },
      docFooter: { prev: 'Назад', next: 'Дальше' },
      darkModeSwitchLabel: 'Тема',
      lightModeSwitchTitle: 'Включить светлую тему',
      darkModeSwitchTitle: 'Включить тёмную тему',
      sidebarMenuLabel: 'Разделы',
      returnToTopLabel: 'Наверх',
      langMenuLabel: 'Сменить язык',
      skipToContentLabel: 'Перейти к содержанию',
      notFound: {
        title: 'Страница не найдена',
        quote: 'Возможно, её переименовали или в адресе опечатка.',
        linkLabel: 'На главную',
        linkText: 'На главную',
      },
    },
    search: {
      button: { buttonText: 'Поиск', buttonAriaLabel: 'Поиск' },
      modal: {
        displayDetails: 'Показать подробности',
        resetButtonTitle: 'Очистить',
        backButtonTitle: 'Закрыть поиск',
        noResultsText: 'Ничего не найдено:',
        footer: { selectText: 'открыть', navigateText: 'выбрать', closeText: 'закрыть' },
      },
    },
  },
  kk: {
    label: 'Қазақша',
    description:
      'Synclith кез келген анықтамалықты браузерде сақтап, оның сервердегі дерекпен сәйкестігін қадағалайды. Vue, React және TypeScript үшін, сервері Node.js немесе Python.',
    nav: ['Құжаттама', 'Демо'],
    groups: ['Қолдану', 'Құрылымы', 'Тексеру', 'Іске қосу'],
    pages: [
      'Жұмысты бастау',
      'Клиент',
      'Python сервері',
      'Node.js сервері',
      'Біртіндеп енгізу',
      'Мәселені талдау',
      'Архитектура',
      'Протокол',
      'Келісімділік',
      'Қауіпсіздік',
      'Өлшеу нәтижелері',
      'Тестілеу',
      'Демо қолданбалар',
      'Іске қосу алдындағы тексеру',
      'Шектеулер мен жоспарлар',
    ],
    theme: {
      outline: { level: [2, 3], label: 'Осы бетте' },
      editLink: { pattern: editPattern, text: 'Бұл бетті GitHub-та түзету' },
      docFooter: { prev: 'Алдыңғы', next: 'Келесі' },
      darkModeSwitchLabel: 'Тақырып',
      lightModeSwitchTitle: 'Ашық тақырыпқа ауысу',
      darkModeSwitchTitle: 'Күңгірт тақырыпқа ауысу',
      sidebarMenuLabel: 'Бөлімдер',
      returnToTopLabel: 'Жоғарыға',
      langMenuLabel: 'Тілді ауыстыру',
      skipToContentLabel: 'Мазмұнға өту',
      notFound: {
        title: 'Бет табылмады',
        quote: 'Бәлкім, оның атауы өзгерген немесе мекенжайда қате бар.',
        linkLabel: 'Басты бетке',
        linkText: 'Басты бетке',
      },
    },
    search: {
      button: { buttonText: 'Іздеу', buttonAriaLabel: 'Іздеу' },
      modal: {
        displayDetails: 'Толығырақ көрсету',
        resetButtonTitle: 'Тазарту',
        backButtonTitle: 'Іздеуді жабу',
        noResultsText: 'Ештеңе табылмады:',
        footer: { selectText: 'ашу', navigateText: 'таңдау', closeText: 'жабу' },
      },
    },
  },
};

const DEMO = 'https://synclith-demo.devbreak.dev';

function localeConfig(language: Language): LocaleSpecificConfig<DefaultTheme.Config> & {
  label: string;
} {
  const texts = TEXTS[language];
  const base = language === 'en' ? '' : `/${language}`;
  let index = 0;
  const sidebar = PAGES.map((names, group) => ({
    text: texts.groups[group]!,
    items: names.map((name) => ({ text: texts.pages[index++]!, link: `${base}/docs/${name}` })),
  }));
  return {
    label: texts.label,
    lang: language,
    description: texts.description,
    themeConfig: {
      ...texts.theme,
      nav: [
        {
          text: texts.nav[0],
          link: `${base}/docs/getting-started`,
          activeMatch: `^${base}/docs/`,
        },
        { text: texts.nav[1], link: DEMO },
      ],
      sidebar: { [`${base}/docs/`]: sidebar },
    },
  };
}

/** Runs in the browser, separated from this file, so it cannot use anything defined here. */
function editPattern({ filePath }: { filePath: string }): string {
  const source = filePath.startsWith('docs/') ? filePath : `site/${filePath}`;
  return `https://github.com/dev-break/synclith/edit/main/${source}`;
}

/** The same rule as GitHub, so that links work in both places. */
const slugify = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');

const addressOf = (page: string) =>
  `${SITE}/${page.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '')}`;

export default defineConfig({
  title: 'Synclith',
  titleTemplate: ':title · Synclith',
  cleanUrls: true,
  ignoreDeadLinks: 'localhostLinks',
  srcExclude: ['README.md'],
  locales: {
    root: localeConfig('en'),
    ru: localeConfig('ru'),
    kk: localeConfig('kk'),
  },
  sitemap: { hostname: SITE },
  head: [
    ['script', {}, DETECT_LANGUAGE],
    ['link', { rel: 'icon', href: '/favicon.ico', sizes: '32x32' }],
    ['link', { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' }],
    ['link', { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' }],
    ['meta', { name: 'theme-color', content: '#141820' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'Synclith' }],
    ['meta', { property: 'og:image', content: `${SITE}/social-preview.png` }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
  ],
  transformHead({ pageData, title, description }) {
    const { relativePath } = pageData;
    if (pageData.isNotFound) return [];
    const shared = relativePath.replace(/^(ru|kk)\//, '');
    const alternates = LANGUAGES.map((language): HeadConfig => [
      'link',
      {
        rel: 'alternate',
        hreflang: language,
        href: addressOf(language === 'en' ? shared : `${language}/${shared}`),
      },
    ]);
    return [
      ['link', { rel: 'canonical', href: addressOf(relativePath) }],
      ...alternates,
      ['link', { rel: 'alternate', hreflang: 'x-default', href: addressOf(shared) }],
      ['meta', { property: 'og:url', content: addressOf(relativePath) }],
      ['meta', { property: 'og:title', content: title }],
      ['meta', { property: 'og:description', content: description }],
    ];
  },
  markdown: {
    theme: { light: 'github-light', dark: 'github-dark-dimmed' },
    anchor: { slugify },
    config(md) {
      // Diagrams are drawn in the browser, see Mermaid.vue.
      const fence = md.renderer.rules.fence!;
      md.renderer.rules.fence = (tokens, index, ...rest) => {
        const token = tokens[index]!;
        return token.info.trim() === 'mermaid'
          ? `<Mermaid code="${encodeURIComponent(token.content)}" />`
          : fence(tokens, index, ...rest);
      };
      // On GitHub, long pages begin with a table of contents. Here, there is one at the side.
      md.core.ruler.push('no-contents', (state) => {
        const start = state.tokens.findIndex(({ type }) => type === 'heading_close') + 1;
        if (state.tokens[start]?.type !== 'bullet_list_open') return;
        const end = state.tokens.findIndex(
          ({ type }, i) => i > start && type === 'bullet_list_close',
        );
        const items = state.tokens.slice(start, end).filter(({ type }) => type === 'inline');
        if (items.every(({ content }) => /^\[[^\]]+\]\(#[^)]+\)$/.test(content))) {
          state.tokens.splice(start, end - start + 1);
        }
      });
      // Links that leave the documentation lead to the repository.
      md.core.ruler.push('repository-links', (state) => {
        for (const block of state.tokens) {
          for (const token of block.children ?? []) {
            const href = token.type === 'link_open' ? token.attrGet('href') : null;
            if (href?.startsWith('../'))
              token.attrSet('href', `${REPOSITORY}/blob/main/${href.slice(3)}`);
          }
        }
      });
    },
  },
  themeConfig: {
    logo: { light: '/logo.svg', dark: '/logo-dark.svg', alt: 'Synclith' },
    siteTitle: false,
    socialLinks: [
      { icon: 'npm', link: 'https://www.npmjs.com/package/synclith', ariaLabel: 'npm' },
      { icon: 'pypi', link: 'https://pypi.org/project/synclith/', ariaLabel: 'PyPI' },
      { icon: 'github', link: REPOSITORY, ariaLabel: 'GitHub' },
    ],
    search: {
      provider: 'local',
      options: {
        locales: {
          ru: { translations: TEXTS.ru.search! },
          kk: { translations: TEXTS.kk.search! },
        },
      },
    },
  },
  vite: {
    resolve: {
      alias: { synclith: path('../../packages/client/src/index.ts') },
    },
    server: { fs: { allow: [path('../..')] } },
    build: {
      chunkSizeWarningLimit: 1200,
      // Small fonts would end up in the style sheet, where the content security policy of
      // nginx.conf does not allow them.
      assetsInlineLimit: 0,
    },
  },
});
