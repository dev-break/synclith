// Writes the measured results into the documentation, between the "results" markers.
// Numbers are never typed by hand: node benchmarks/report.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './lib.mjs';

const read = (name) =>
  JSON.parse(readFileSync(join(root, `benchmarks/results/${name}.json`), 'utf8'));
const client = read('client');
const server = read('server');

/** Words of the tables and the text around them. The website has the same page in all three. */
const WORDS = {
  en: {
    file: 'docs/benchmarks.md',
    measure: 'Measure',
    comma: false,
    names: {},
    intro: (e, python) =>
      `Measured on ${e.date} with ${e.runs} repetitions per case: ${e.cpu}, ${e.memoryGb} GB, ${e.os}, Node.js ${e.node}, ${e.browser}, Python ${python}. Times are median / p95 in milliseconds.`,
    headings: [
      'Loading over HTTP/2',
      'Loading over HTTP/1.1',
      'Updates',
      (n) => `${n} tabs opened at once, with an empty cache`,
      'Server',
    ],
    load: [
      'Situation',
      'Baseline ready',
      'Synclith ready',
      'Synclith verified',
      'Requests',
      'Transferred, kB',
    ],
    socket: (kb) =>
      `Synclith also exchanges ${kb} kB over the WebSocket per page load, which the table does not include.`,
    http1: 'The same with at most six parallel requests, as in deployments without HTTP/2.',
    updates: [
      'Network',
      'Notification: commit to updated page',
      'Recovery: reconnect to updated page',
      'Requests for recovery',
    ],
    updatesNote:
      'Notifications include the 50 ms during which the client waits for further changes. Chromium does not delay WebSocket messages when emulating a network, so on a real one, half a round trip has to be added.',
    tabs: [
      'Requests to open all tabs',
      'Transferred, kB',
      'Requests after one change',
      'change not noticed',
    ],
    serverLoad: (n) => `What one page load costs, ${n} loads one after another:`,
    serverHead: ['Case', 'CPU per load, ms', 'Elapsed, ms'],
    fanOut: 'One committed change, with every connected client downloading it afterwards:',
    fanOutHead: [
      'Connected clients',
      'Notified, ms',
      'All clients updated, ms',
      'CPU for everything, ms',
      'CPU while idle',
      'Memory, MB',
    ],
  },
  ru: {
    file: 'site/ru/docs/benchmarks.md',
    measure: 'Показатель',
    comma: true,
    names: {
      'No added latency': 'Без добавленной задержки',
      'Office, 40 ms, 50 Mbit/s': 'Офис, 40 мс, 50 Мбит/с',
      'Mobile, 150 ms, 4 Mbit/s': 'Мобильная сеть, 150 мс, 4 Мбит/с',
      'Empty cache': 'Пустой кеш',
      'Everything current': 'Всё актуально',
      '3 of 15 changed': 'Изменились 3 из 15',
      'Signing in again': 'Повторный вход',
      'Baseline: 15 requests': 'Baseline: 15 запросов',
      'Synclith: first load, nothing cached on the server':
        'Synclith: первая загрузка, кеш ответов пуст',
      'Synclith: first load, payloads cached on the server':
        'Synclith: первая загрузка, ответы в кеше сервера',
      'Synclith: everything current': 'Synclith: всё актуально',
    },
    intro: (e, python) =>
      `Замеры сделаны ${e.date}, по ${e.runs} повторений на случай: ${e.cpu}, ${e.memoryGb} ГБ, ${e.os}, Node.js ${e.node}, ${e.browser}, Python ${python}. Время указано как медиана / p95 в миллисекундах.`,
    headings: [
      'Загрузка по HTTP/2',
      'Загрузка по HTTP/1.1',
      'Обновления',
      (n) => `${n} вкладки, открытые одновременно с пустым кешем`,
      'Сервер',
    ],
    load: [
      'Ситуация',
      'Baseline готово',
      'Synclith готово',
      'Synclith проверено',
      'Запросы',
      'Передано, КБ',
    ],
    socket: (kb) =>
      `Кроме того, при каждой загрузке страницы Synclith передаёт ${kb} КБ по WebSocket. В таблицу это не входит.`,
    http1: 'То же самое, но не более шести параллельных запросов, как в развёртываниях без HTTP/2.',
    updates: [
      'Сеть',
      'Уведомление: от фиксации до обновления страницы',
      'Восстановление: от переподключения до обновления страницы',
      'Запросов при восстановлении',
    ],
    updatesNote:
      'В уведомления входят 50 мс, в течение которых клиент ждёт других изменений. При эмуляции сети Chromium не задерживает сообщения WebSocket, поэтому в реальной сети нужно прибавить половину сетевого обмена туда и обратно.',
    tabs: [
      'Запросов при открытии всех вкладок',
      'Передано, КБ',
      'Запросов после одного изменения',
      'изменение не замечено',
    ],
    serverLoad: (n) => `Сколько стоит одна загрузка страницы, ${n} загрузок подряд:`,
    serverHead: ['Случай', 'CPU на загрузку, мс', 'Прошло времени, мс'],
    fanOut:
      'Одно зафиксированное изменение, после которого его скачивает каждый подключённый клиент:',
    fanOutHead: [
      'Подключённых клиентов',
      'Уведомлены, мс',
      'Все клиенты обновлены, мс',
      'CPU на всё, мс',
      'CPU в простое',
      'Память, МБ',
    ],
  },
  kk: {
    file: 'site/kk/docs/benchmarks.md',
    measure: 'Көрсеткіш',
    comma: true,
    names: {
      'No added latency': 'Қосымша кідіріссіз',
      'Office, 40 ms, 50 Mbit/s': 'Кеңсе, 40 мс, 50 Мбит/с',
      'Mobile, 150 ms, 4 Mbit/s': 'Мобильді желі, 150 мс, 4 Мбит/с',
      'Empty cache': 'Бос кэш',
      'Everything current': 'Бәрі өзекті',
      '3 of 15 changed': '15 анықтамалықтың 3-еуі өзгерген',
      'Signing in again': 'Жүйеге қайта кіру',
      'Baseline: 15 requests': 'Baseline: 15 сұраныс',
      'Synclith: first load, nothing cached on the server':
        'Synclith: алғашқы жүктеу, жауаптар кэші бос',
      'Synclith: first load, payloads cached on the server':
        'Synclith: алғашқы жүктеу, жауаптар сервер кэшінде',
      'Synclith: everything current': 'Synclith: бәрі өзекті',
    },
    intro: (e, python) =>
      `Өлшеу күні: ${e.date}, әр жағдай ${e.runs} рет қайталанды: ${e.cpu}, ${e.memoryGb} ГБ, ${e.os}, Node.js ${e.node}, ${e.browser}, Python ${python}. Уақыт миллисекундпен, медиана / p95 түрінде берілген.`,
    headings: [
      'HTTP/2 арқылы жүктеу',
      'HTTP/1.1 арқылы жүктеу',
      'Жаңартулар',
      (n) => `Кэш бос кезде бірден ашылған ${n} қойынды`,
      'Сервер',
    ],
    load: [
      'Жағдай',
      'Baseline дайын',
      'Synclith дайын',
      'Synclith тексерілді',
      'Сұраныстар',
      'Жіберілді, кБ',
    ],
    socket: (kb) =>
      `Бұған қоса, бет әр жүктелген сайын Synclith WebSocket арқылы ${kb} кБ алмасады. Бұл кестеге кірмейді.`,
    http1:
      'Дәл сол жағдай, бірақ HTTP/2 жоқ орталардағыдай қатар жүретін сұраныстар алтаудан аспайды.',
    updates: [
      'Желі',
      'Хабарландыру: бекітуден бет жаңарғанға дейін',
      'Қалпына келу: қайта қосылудан бет жаңарғанға дейін',
      'Қалпына келуге кеткен сұраныстар',
    ],
    updatesNote:
      'Хабарландыру уақытына клиент басқа өзгерістерді күтетін 50 мс кіреді. Желіні эмуляциялағанда Chromium WebSocket хабарларын кідіртпейді, сондықтан нақты желіде оған барып-қайту уақытының жартысын қосу керек.',
    tabs: [
      'Барлық қойындыны ашуға кеткен сұраныстар',
      'Жіберілді, кБ',
      'Бір өзгерістен кейінгі сұраныстар',
      'өзгеріс байқалмады',
    ],
    serverLoad: (n) => `Бетті бір рет жүктеудің құны, қатарынан ${n} жүктеу:`,
    serverHead: ['Жағдай', 'Бір жүктеуге кеткен CPU, мс', 'Өткен уақыт, мс'],
    fanOut: 'Бір бекітілген өзгеріс, одан кейін оны әр қосылған клиент жүктейді:',
    fanOutHead: [
      'Қосылған клиенттер',
      'Хабарланды, мс',
      'Барлық клиент жаңарды, мс',
      'Барлығына кеткен CPU, мс',
      'Бос тұрғандағы CPU',
      'Жад, МБ',
    ],
  },
};
/** Ids of the English headings, so that links work in every language. */
const IDS = (tabs) => [
  'loading-over-http2',
  'loading-over-http11',
  'updates',
  `${tabs}-tabs-opened-at-once-with-an-empty-cache`,
  'server',
];

const ms = (value) => (value < 10 ? value.toFixed(1) : String(Math.round(value)));
const both = (summary) => `${ms(summary.median)} / ${ms(summary.p95)}`;
const kb = (bytes) => (bytes / 1000).toFixed(1);
const table = (head, rows) => {
  const align = head.map((_cell, index) => (index === 0 ? '---' : '---:'));
  return [head, align, ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n');
};

const loads = client.results.filter(({ kind }) => kind === 'load');
const pick = (app, protocol, profile, scenario) =>
  loads.find(
    (row) =>
      row.app === app &&
      row.protocol === protocol &&
      row.profile === profile &&
      row.scenario === scenario,
  );
const scenarios = [...new Set(loads.map(({ scenario }) => scenario))];
const profiles = [...new Set(loads.map(({ profile }) => profile))];
const find = (kind, profile) =>
  client.results.find((row) => row.kind === kind && row.profile === profile);
const tabs = Object.fromEntries(
  client.results.filter(({ kind }) => kind === 'tabs').map((row) => [row.app, row]),
);
const socket = pick('optimized', 'h2', profiles[0], 'Everything current').socketBytes.median;

function describe(language) {
  const words = WORDS[language];
  const name = (key) => words.names[key] ?? key;
  /** Decimal comma, where the language has one. Only for numbers, never for text. */
  const local = (value) => (words.comma ? String(value).replace(/(\d)\.(\d)/g, '$1,$2') : value);
  const cells = (row) => [row[0], ...row.slice(1).map(local)];
  const ids = IDS(tabs.baseline.tabs);
  const heading = (index) => {
    const text = words.headings[index];
    const title = typeof text === 'function' ? text(tabs.baseline.tabs) : text;
    return `### ${title}${language === 'en' ? '' : ` {#${ids[index]}}`}`;
  };
  const loadTable = (protocol, profile) =>
    table(
      words.load,
      scenarios.map((scenario) => {
        const [before, after] = ['baseline', 'optimized'].map((app) =>
          pick(app, protocol, profile, scenario),
        );
        return cells([
          name(scenario),
          both(before.readyMs),
          both(after.readyMs),
          both(after.verifiedMs),
          `${before.requests.median} → ${after.requests.median}`,
          `${kb(before.bytes.median)} → ${kb(after.bytes.median)}`,
        ]);
      }),
    );
  return `
${words.intro(client.environment, server.environment.python)}

${heading(0)}

${profiles.map((profile) => `**${name(profile)}**\n\n${loadTable('h2', profile)}`).join('\n\n')}

${words.socket(local(kb(socket)))}

${heading(1)}

${words.http1}

**${name(profiles[1])}**

${loadTable('http/1.1', profiles[1])}

${heading(2)}

${table(
  words.updates,
  profiles.map((profile) =>
    cells([
      name(profile),
      both(find('notification', profile).latencyMs),
      both(find('recovery', profile).latencyMs),
      find('recovery', profile).requests.median,
    ]),
  ),
)}

${words.updatesNote}

${heading(3)}

${table(
  [words.measure, 'Baseline', 'Synclith'],
  [
    cells([
      words.tabs[0],
      tabs.baseline.openingRequests.median,
      tabs.optimized.openingRequests.median,
    ]),
    cells([
      words.tabs[1],
      kb(tabs.baseline.openingBytes.median),
      kb(tabs.optimized.openingBytes.median),
    ]),
    cells([
      words.tabs[2],
      `${tabs.baseline.changeRequests.median} (${words.tabs[3]})`,
      tabs.optimized.changeRequests.median,
    ]),
  ],
)}

${heading(4)}

${words.serverLoad(server.environment.rounds)}

${table(
  words.serverHead,
  server.loads.map((row) => cells([name(row.case), row.cpuMs, both(row.timeMs)])),
)}

${words.fanOut}

${table(
  words.fanOutHead,
  server.fanOut.map((row) =>
    cells([
      row.clients,
      both(row.deliveryMs),
      ms(row.everyoneUpdatedMs.max),
      row.cpuMsPerChange,
      `${row.idleCpuPercent}%`,
      row.memoryMb,
    ]),
  ),
)}
`;
}

const [, office, mobile] = profiles;
const line = (label, protocol, profile, scenario) => {
  const [before, after] = ['baseline', 'optimized'].map((app) =>
    pick(app, protocol, profile, scenario),
  );
  return [label, `${ms(before.readyMs.median)} ms`, `${ms(after.readyMs.median)} ms`];
};
const current = ['baseline', 'optimized'].map((app) =>
  pick(app, 'h2', office, 'Everything current'),
);
const [every, , , check] = server.loads;
const short = `
${table(
  ['15 datasets, median', 'Without Synclith', 'With Synclith'],
  [
    line(`Page ready, office network, HTTP/2`, 'h2', office, 'Everything current'),
    line(`Page ready, office network, HTTP/1.1`, 'http/1.1', office, 'Everything current'),
    line(`Page ready, mobile network, HTTP/2`, 'h2', mobile, 'Everything current'),
    line(`Page ready, mobile network, first visit`, 'h2', mobile, 'Empty cache'),
    [
      'Reference data requests per page load',
      current[0].requests.median,
      current[1].requests.median,
    ],
    [
      'Transferred if nothing has changed',
      `${kb(current[0].bytes.median)} kB`,
      `${kb(current[1].bytes.median)} kB`,
    ],
    ['Server CPU per repeated load', `${ms(every.cpuMs)} ms`, `${ms(check.cpuMs)} ms`],
    [
      'A change appears after (no added latency)',
      'the next full load',
      `${ms(find('notification', profiles[0]).latencyMs.median)} ms`,
    ],
  ],
)}
`;

for (const [file, content] of [
  ...Object.keys(WORDS).map((language) => [WORDS[language].file, describe(language)]),
  ['README.md', short],
]) {
  const path = join(root, file);
  const text = readFileSync(path, 'utf8');
  const updated = text.replace(
    /<!-- results:start -->[\s\S]*<!-- results:end -->/,
    `<!-- results:start -->\n${content}\n<!-- results:end -->`,
  );
  if (updated === text && !text.includes(content.trim())) throw new Error(`${file} has no markers`);
  writeFileSync(path, updated);
}
console.log('Updated README.md and the benchmark pages in all languages');
