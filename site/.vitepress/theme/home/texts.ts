import type { Language } from '../../languages.js';
import type { ListName, StepKey, TabState } from '../stage/engine.js';

export type PackageKey = 'vue' | 'react' | 'typescript' | 'node' | 'python';

export interface HomeTexts {
  title: string;
  lead: string;
  start: string;
  facts: string;
  packages: {
    label: string;
    about: Record<PackageKey, string>;
    guide: string;
    copy: string;
    copied: string;
  };
  stage: {
    title: string;
    hint: string;
    about: string;
    server: string;
    serverNote: string;
    browser: string;
    browserNote: string;
    connection: string;
    tab: string;
    reload: string;
    lists: Record<ListName, string>;
    days: string;
    states: Record<TabState, string>;
    stepsTitle: string;
    stepsEmpty: string;
    cost: string;
    steps: Record<StepKey, string>;
  };
  race: {
    title: string;
    lead: string;
    network: string;
    situation: string;
    networks: Record<string, string>;
    situations: Record<string, string>;
    without: string;
    with: string;
    ready: string;
    verified: string;
    play: string;
    playing: string;
    slowed: string;
    requests: string;
    transferred: string;
    ms: string;
    kb: string;
    firstVisit: string;
    source: string;
    method: string;
  };
  trouble: { title: string; lead: string; rows: [happens: string, answer: string, page: string][] };
  code: { title: string; lead: string; server: string; client: string; more: string };
  fit: { title: string; good: string; goodItems: string[]; bad: string; badItems: string[] };
  end: { title: string; text: string; with: string; without: string; github: string };
  footer: { license: string };
}

const TROUBLE_PAGES = [
  'consistency#which-answer-wins',
  'consistency#recovery',
  'architecture#the-version-table-is-the-outbox',
  'consistency#several-tabs',
  'security#contexts',
  'consistency#critical-operations',
] as const;

const trouble = (rows: [string, string][]): HomeTexts['trouble']['rows'] =>
  rows.map(([happens, answer], index) => [happens, answer, TROUBLE_PAGES[index]!]);

export const TEXTS: Record<Language, HomeTexts> = {
  en: {
    title: 'Reference data. Always in sync.',
    lead: 'Synclith is an open-source library that keeps reference data in the browser: any data that almost every screen needs and that rarely changes. It appears at once, and updates by itself when somebody changes it.',
    start: 'Get started',
    facts:
      'Vue, React or plain TypeScript in the browser, Node.js or Python on the server. MIT license.',
    packages: {
      label: 'Packages',
      about: {
        vue: 'Composables for Vue 3.3 and later.',
        react: 'Hooks for React 18 and 19.',
        typescript: 'The client without a framework, for any application in the browser.',
        node: 'The server for Express, Fastify, NestJS, Hono and others.',
        python: 'The server for FastAPI, Starlette and other ASGI applications.',
      },
      guide: 'Read the guide',
      copy: 'Copy “{command}”',
      copied: 'Copied',
    },
    stage: {
      title: 'Change a value on the server',
      hint: 'Pick another value and watch it reach both tabs. Then try the same without a connection.',
      about:
        'This is the real library at work. Only the server is simulated, and messages are slowed down so that you can follow them.',
      server: 'Server',
      serverNote: 'Here you are the administrator.',
      browser: 'Browser',
      browserNote: 'Somebody has the application open in two tabs.',
      connection: 'Connection',
      tab: 'Tab {n}',
      reload: 'Reload tab {n}',
      lists: { rate: 'Tax rate', terms: 'Payment term', discount: 'Discount' },
      days: '{n} days',
      states: {
        loading: 'Loading',
        sync: 'Up to date',
        updating: 'Updating',
        checking: 'Checking',
        offline: 'No connection',
      },
      stepsTitle: 'What just happened',
      stepsEmpty: 'Pick another value on the server.',
      cost: 'Requests: {requests}. Downloaded: {downloads} of 3 values.',
      steps: {
        changed: 'On the server, “{list}” is now {value}.',
        announced: 'The server tells both tabs that there is version {version}.',
        unheard: 'The tabs cannot hear about it yet. They keep showing what they have.',
        asked: 'Tab {n} asks the server what is new.',
        current: 'Tab {n} asks the server. Nothing has changed, so nothing is downloaded.',
        sent: 'Tab {n} downloads only what has changed.',
        sentAll: 'Tab {n} downloads all values.',
        handover: 'Tab {n} takes the result from the other tab, without a request.',
        cache: 'Tab {n} shows everything from its cache at once.',
        cut: 'The connection is gone. Both tabs keep working with what they have.',
        restored: 'The connection is back. The tabs compare versions with the server.',
      },
    },
    race: {
      title: 'What a page load costs',
      lead: 'Measured with two versions of the same application. They differ only in how they load 15 lists.',
      network: 'Network',
      situation: 'Situation',
      networks: {
        'No added latency|h2': 'Local, HTTP/2',
        'Office, 40 ms, 50 Mbit/s|h2': 'Office, HTTP/2',
        'Mobile, 150 ms, 4 Mbit/s|h2': 'Mobile, HTTP/2',
        'Office, 40 ms, 50 Mbit/s|http/1.1': 'Office, HTTP/1.1',
      },
      situations: {
        'Everything current': 'Nothing has changed',
        '3 of 15 changed': '3 of 15 lists have changed',
        'Signing in again': 'Signing in again',
        'Empty cache': 'First visit',
      },
      without: 'Without Synclith',
      with: 'With Synclith',
      ready: 'page ready',
      verified: 'data verified',
      play: 'Play',
      playing: 'Playing',
      slowed: 'Played four times slower.',
      requests: 'Requests for lists',
      transferred: 'Transferred',
      ms: '{n} ms',
      kb: '{n} kB',
      firstVisit:
        'On a first visit there is hardly a difference. The cache pays off from the second page load on.',
      source: 'Median of {runs} runs, {date}.',
      method: 'How we measured',
    },
    trouble: {
      title: 'What if…',
      lead: 'Caching is easy until something goes wrong. These cases are covered, and tested.',
      rows: trouble([
        [
          'an old answer arrives late?',
          'It is discarded. Newer data is never replaced by older data, neither in memory nor in storage.',
        ],
        [
          'the connection drops?',
          'The page keeps working. After reconnecting, versions are compared and only the difference is loaded.',
        ],
        [
          'a transaction is rolled back?',
          'Nobody hears about it. Notifications are derived from committed data only.',
        ],
        ['four tabs open at once?', 'One of them downloads. The others take over the result.'],
        [
          'another user signs in?',
          'Everything is cleared first. Every user has a separate cache, and the server checks whose it is.',
        ],
        [
          'somebody submits an outdated tax rate?',
          'The server refuses it, and the form shows the new rate.',
        ],
      ]),
    },
    code: {
      title: 'One file on each side',
      lead: 'Your queries, components and stores stay as they are.',
      server: 'Server',
      client: 'Browser',
      more: 'Read the step-by-step guide',
    },
    fit: {
      title: 'Is it right for you?',
      good: 'Yes, for',
      goodItems: [
        'lists that rarely change but have to be right when they do',
        'applications that stay open all day, in several tabs',
        'Vue, React or any other framework, with Node.js or Python on PostgreSQL or SQLite',
      ],
      bad: 'No, for',
      badItems: [
        'tens of thousands of rows. Search on the server instead.',
        'data that everybody filters and pages through. TanStack Query is made for that.',
        'secrets. Browser storage does not protect them.',
      ],
    },
    end: {
      title: 'Try it in a complete application',
      text: 'An invoicing back office, once with and once without Synclith. No sign-up, and you get your own copy of the data.',
      with: 'Demo with Synclith',
      without: 'The same without',
      github: 'Source on GitHub',
    },
    footer: {
      license: 'Released under the MIT license.',
    },
  },
  ru: {
    title: 'Справочники всегда актуальны',
    lead: 'Synclith — открытая библиотека, которая хранит в браузере любые справочники: данные, которые нужны почти на каждом экране и редко меняются. Они появляются сразу, а после изменений обновляются сами.',
    start: 'Начать',
    facts:
      'Vue, React или чистый TypeScript в браузере, Node.js или Python на сервере. Лицензия MIT.',
    packages: {
      label: 'Пакеты',
      about: {
        vue: 'Composables для Vue 3.3 и новее.',
        react: 'Хуки для React 18 и 19.',
        typescript: 'Клиент без фреймворка, для любого приложения в браузере.',
        node: 'Сервер для Express, Fastify, NestJS, Hono и других.',
        python: 'Сервер для FastAPI, Starlette и других приложений на ASGI.',
      },
      guide: 'Открыть руководство',
      copy: 'Скопировать «{command}»',
      copied: 'Скопировано',
    },
    stage: {
      title: 'Измените значение на сервере',
      hint: 'Выберите другое значение и посмотрите, как оно дойдёт до обеих вкладок. Потом сделайте то же без связи.',
      about:
        'Здесь работает настоящая библиотека. Имитируется только сервер, а сообщения замедлены, чтобы за ними можно было уследить.',
      server: 'Сервер',
      serverNote: 'Здесь вы администратор.',
      browser: 'Браузер',
      browserNote: 'У пользователя приложение открыто в двух вкладках.',
      connection: 'Связь',
      tab: 'Вкладка {n}',
      reload: 'Перезагрузить вкладку {n}',
      lists: { rate: 'Ставка налога', terms: 'Срок оплаты', discount: 'Скидка' },
      days: '{n} дней',
      states: {
        loading: 'Загрузка',
        sync: 'Актуально',
        updating: 'Обновляется',
        checking: 'Проверяется',
        offline: 'Нет связи',
      },
      stepsTitle: 'Что сейчас произошло',
      stepsEmpty: 'Выберите другое значение на сервере.',
      cost: 'Запросов: {requests}. Скачано значений: {downloads} из 3.',
      steps: {
        changed: 'На сервере «{list}» теперь {value}.',
        announced: 'Сервер сообщает обеим вкладкам, что появилась версия {version}.',
        unheard: 'Вкладки об этом пока не знают и показывают то, что у них есть.',
        asked: 'Вкладка {n} спрашивает у сервера, что нового.',
        current:
          'Вкладка {n} спрашивает сервер. Ничего не изменилось, поэтому ничего не скачивается.',
        sent: 'Вкладка {n} скачивает только то, что изменилось.',
        sentAll: 'Вкладка {n} скачивает все значения.',
        handover: 'Вкладка {n} берёт результат у соседней, без запроса.',
        cache: 'Вкладка {n} сразу показывает всё из кеша.',
        cut: 'Связь потеряна. Обе вкладки работают с тем, что у них есть.',
        restored: 'Связь восстановлена. Вкладки сверяют версии с сервером.',
      },
    },
    race: {
      title: 'Сколько стоит загрузка страницы',
      lead: 'Замеры двух версий одного приложения. Они отличаются только тем, как загружают 15 справочников.',
      network: 'Сеть',
      situation: 'Ситуация',
      networks: {
        'No added latency|h2': 'Локально, HTTP/2',
        'Office, 40 ms, 50 Mbit/s|h2': 'Офис, HTTP/2',
        'Mobile, 150 ms, 4 Mbit/s|h2': 'Мобильная, HTTP/2',
        'Office, 40 ms, 50 Mbit/s|http/1.1': 'Офис, HTTP/1.1',
      },
      situations: {
        'Everything current': 'Ничего не изменилось',
        '3 of 15 changed': 'Изменились 3 справочника из 15',
        'Signing in again': 'Повторный вход',
        'Empty cache': 'Первый визит',
      },
      without: 'Без Synclith',
      with: 'С Synclith',
      ready: 'страница готова',
      verified: 'данные проверены',
      play: 'Запустить',
      playing: 'Идёт',
      slowed: 'Показано в четыре раза медленнее.',
      requests: 'Запросов за справочниками',
      transferred: 'Передано',
      ms: '{n} мс',
      kb: '{n} КБ',
      firstVisit: 'На первом визите разницы почти нет. Кеш окупается со второй загрузки.',
      source: 'Медиана {runs} запусков, {date}.',
      method: 'Как мы измеряли',
    },
    trouble: {
      title: 'А что, если…',
      lead: 'С кешем всё просто, пока что-нибудь не пойдёт не так. Эти случаи предусмотрены и покрыты тестами.',
      rows: trouble([
        [
          'старый ответ придёт с опозданием?',
          'Он будет отброшен. Новые данные никогда не заменяются старыми ни в памяти, ни в хранилище.',
        ],
        [
          'оборвётся связь?',
          'Страница продолжит работать. После восстановления сравнятся версии и загрузится только разница.',
        ],
        [
          'транзакция откатится?',
          'Об этом никто не узнает. Уведомления строятся только по зафиксированным данным.',
        ],
        ['откроют сразу четыре вкладки?', 'Скачает одна. Остальные возьмут готовый результат.'],
        [
          'войдёт другой пользователь?',
          'Сначала всё очистится. У каждого пользователя свой кеш, и сервер проверяет, чей он.',
        ],
        ['отправят устаревшую ставку налога?', 'Сервер её не примет, а форма покажет новую.'],
      ]),
    },
    code: {
      title: 'По одному файлу с каждой стороны',
      lead: 'Ваши запросы, компоненты и хранилища остаются как есть.',
      server: 'Сервер',
      client: 'Браузер',
      more: 'Открыть пошаговое руководство',
    },
    fit: {
      title: 'Подойдёт ли вам Synclith?',
      good: 'Да, если это',
      goodItems: [
        'справочники, которые меняются редко, но ошибаться в них нельзя',
        'приложения, открытые весь день и в нескольких вкладках',
        'Vue, React или любой другой фреймворк и бэкенд на Node.js или Python с PostgreSQL или SQLite',
      ],
      bad: 'Нет, если это',
      badItems: [
        'десятки тысяч строк. Лучше искать на сервере.',
        'данные, которые каждый фильтрует и листает. Для этого есть TanStack Query.',
        'секреты. Хранилище браузера их не защитит.',
      ],
    },
    end: {
      title: 'Попробуйте в готовом приложении',
      text: 'Система учёта счетов: одна версия с Synclith, другая без. Регистрация не нужна, у вас будет своя копия данных.',
      with: 'Демо с Synclith',
      without: 'То же без него',
      github: 'Код на GitHub',
    },
    footer: {
      license: 'Распространяется по лицензии MIT.',
    },
  },
  kk: {
    title: 'Анықтамалықтар әрқашан өзекті',
    lead: 'Synclith — кез келген анықтамалықты, яғни барлық дерлік экранға керек, бірақ сирек өзгеретін деректерді браузерде сақтайтын ашық кодты кітапхана. Олар бірден көрінеді, ал біреу өзгертсе, өздігінен жаңарады.',
    start: 'Бастау',
    facts:
      'Браузерде Vue, React немесе таза TypeScript, серверде Node.js немесе Python. MIT лицензиясы.',
    packages: {
      label: 'Пакеттер',
      about: {
        vue: 'Vue 3.3 және одан жаңа нұсқаларға арналған composable функциялары.',
        react: 'React 18 және 19 үшін хуктар.',
        typescript: 'Фреймворксіз клиент, браузердегі кез келген қолданбаға.',
        node: 'Express, Fastify, NestJS, Hono және басқаларға арналған сервер.',
        python: 'FastAPI, Starlette және басқа ASGI қолданбаларына арналған сервер.',
      },
      guide: 'Нұсқаулықты ашу',
      copy: '«{command}» командасын көшіру',
      copied: 'Көшірілді',
    },
    stage: {
      title: 'Сервердегі мәнді өзгертіп көріңіз',
      hint: 'Басқа мәнді таңдап, оның екі қойындыға қалай жететінін бақылаңыз. Содан кейін мұны байланыссыз қайталап көріңіз.',
      about:
        'Мұнда нағыз кітапхана жұмыс істеп тұр. Тек сервер имитацияланған, ал хабарларды бақылау оңай болуы үшін олар баяулатылған.',
      server: 'Сервер',
      serverNote: 'Мұнда сіз әкімшісіз.',
      browser: 'Браузер',
      browserNote: 'Пайдаланушы қолданбаны екі қойындыда ашып отыр.',
      connection: 'Байланыс',
      tab: '{n}-қойынды',
      reload: '{n}-қойындыны қайта жүктеу',
      lists: { rate: 'Салық мөлшерлемесі', terms: 'Төлеу мерзімі', discount: 'Жеңілдік' },
      days: '{n} күн',
      states: {
        loading: 'Жүктелуде',
        sync: 'Өзекті',
        updating: 'Жаңартылуда',
        checking: 'Тексерілуде',
        offline: 'Байланыс жоқ',
      },
      stepsTitle: 'Қазір не болды',
      stepsEmpty: 'Серверде басқа мәнді таңдаңыз.',
      cost: 'Сұраныстар: {requests}. Жүктелген мәндер: {downloads} (барлығы 3).',
      steps: {
        changed: 'Серверде «{list}» енді {value}.',
        announced: 'Сервер екі қойындыға да {version}-нұсқа шыққанын хабарлайды.',
        unheard: 'Қойындылар бұл туралы әзірге білмейді және қолда барын көрсете береді.',
        asked: '{n}-қойынды серверден не жаңарғанын сұрайды.',
        current: '{n}-қойынды серверден сұрайды. Ештеңе өзгермеген, сондықтан ештеңе жүктелмейді.',
        sent: '{n}-қойынды тек өзгергенін жүктейді.',
        sentAll: '{n}-қойынды барлық мәнді жүктейді.',
        handover: '{n}-қойынды нәтижені көрші қойындыдан сұраныссыз алады.',
        cache: '{n}-қойынды барлығын кэштен бірден көрсетеді.',
        cut: 'Байланыс үзілді. Екі қойынды да қолда барымен жұмыс істей береді.',
        restored: 'Байланыс қалпына келді. Қойындылар нұсқаларды сервермен салыстырады.',
      },
    },
    race: {
      title: 'Бетті жүктеу қаншаға түседі',
      lead: 'Бір қолданбаның екі нұсқасы өлшенді. Айырмашылығы — 15 анықтамалықты қалай жүктейтінінде ғана.',
      network: 'Желі',
      situation: 'Жағдай',
      networks: {
        'No added latency|h2': 'Жергілікті, HTTP/2',
        'Office, 40 ms, 50 Mbit/s|h2': 'Кеңсе, HTTP/2',
        'Mobile, 150 ms, 4 Mbit/s|h2': 'Мобильді, HTTP/2',
        'Office, 40 ms, 50 Mbit/s|http/1.1': 'Кеңсе, HTTP/1.1',
      },
      situations: {
        'Everything current': 'Ештеңе өзгермеген',
        '3 of 15 changed': '15 анықтамалықтың 3-еуі өзгерген',
        'Signing in again': 'Қайта кіру',
        'Empty cache': 'Алғашқы кіру',
      },
      without: 'Synclith-сіз',
      with: 'Synclith-пен',
      ready: 'бет дайын',
      verified: 'деректер тексерілді',
      play: 'Іске қосу',
      playing: 'Жүріп жатыр',
      slowed: 'Төрт есе баяу көрсетілген.',
      requests: 'Анықтамалық сұраныстары',
      transferred: 'Жіберілген көлем',
      ms: '{n} мс',
      kb: '{n} КБ',
      firstVisit:
        'Алғашқы кіруде айырмашылық жоқтың қасы. Кэштің пайдасы екінші жүктеуден басталады.',
      source: '{runs} өлшеудің медианасы, {date}.',
      method: 'Қалай өлшедік',
    },
    trouble: {
      title: 'Ал егер…',
      lead: 'Бірдеңе бұзылғанша кэшпен жұмыс оңай. Мына жағдайлар ескерілген және тестпен тексерілген.',
      rows: trouble([
        [
          'ескі жауап кешігіп келсе?',
          'Ол қабылданбайды. Жаңа дерек жадта да, сақтау орнында да ешқашан ескісімен алмастырылмайды.',
        ],
        [
          'байланыс үзілсе?',
          'Бет жұмысын жалғастырады. Байланыс қалпына келген соң нұсқалар салыстырылып, тек айырмасы жүктеледі.',
        ],
        [
          'транзакция кері қайтарылса?',
          'Бұл туралы ешкім білмейді. Хабарландырулар тек бекітілген деректерден жасалады.',
        ],
        ['бірден төрт қойынды ашылса?', 'Біреуі жүктейді. Қалғандары дайын нәтижені алады.'],
        [
          'басқа пайдаланушы кірсе?',
          'Алдымен бәрі тазартылады. Әр пайдаланушының кэші бөлек, оның кімдікі екенін сервер тексереді.',
        ],
        [
          'ескірген салық мөлшерлемесі жіберілсе?',
          'Сервер оны қабылдамайды, ал форма жаңасын көрсетеді.',
        ],
      ]),
    },
    code: {
      title: 'Әр жақта бір-бір файл',
      lead: 'Сұраныстарыңыз, компоненттеріңіз бен қоймаларыңыз сол күйінде қалады.',
      server: 'Сервер',
      client: 'Браузер',
      more: 'Қадамдық нұсқаулықты ашу',
    },
    fit: {
      title: 'Synclith сізге сай ма?',
      good: 'Иә, егер бұл',
      goodItems: [
        'сирек өзгеретін, бірақ қателесуге болмайтын анықтамалықтар болса',
        'күні бойы, бірнеше қойындыда ашық тұратын қолданбалар болса',
        'Vue, React не басқа фреймворк және PostgreSQL немесе SQLite қолданатын Node.js не Python бэкенді болса',
      ],
      bad: 'Жоқ, егер бұл',
      badItems: [
        'ондаған мың жол болса. Іздеуді серверде жасаған дұрыс.',
        'әркім сүзіп, парақтап көретін деректер болса. Оған TanStack Query арналған.',
        'құпия деректер болса. Браузердің сақтау орны оларды қорғамайды.',
      ],
    },
    end: {
      title: 'Дайын қолданбада байқап көріңіз',
      text: 'Шот-фактуралар жүйесі: бір нұсқасында Synclith бар, екіншісінде жоқ. Тіркелудің қажеті жоқ, сізге деректердің жеке көшірмесі беріледі.',
      with: 'Synclith қолданылған демо',
      without: 'Synclith-сіз нұсқасы',
      github: 'GitHub-тағы код',
    },
    footer: {
      license: 'MIT лицензиясымен таратылады.',
    },
  },
};

export const fill = (text: string, values: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? ''));
