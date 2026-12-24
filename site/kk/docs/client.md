# Клиент нұсқаулығы {#client-guide}

- [Опциялар](#options)
- [Анықтамалық опциялары](#dataset-options)
- [Күйлер](#states)
- [Әдістер](#methods)
- [Vue](#vue)
- [Pinia және Vuex](#pinia-and-vuex)
- [React](#react)
- [Redux және Zustand](#redux-and-zustand)
- [Басқа фреймворктер](#other-frameworks)
- [Аутентификация](#authentication)
- [Өзіңізде бар WebSocket-ті пайдалану](#using-a-websocket-you-already-have)
- [Синхрондау күйін көрсету](#showing-the-state-of-synchronization)
- [Мониторинг](#monitoring)
- [Браузерлерді қолдау](#browser-support)

## Опциялар {#options}

```ts
createSynclith<ReferenceData>({ baseUrl: '/api/synclith', datasets: { countries: {} } });
```

| Опция                        | Әдепкі мән                                  | Мағынасы                                                                                                 |
| ---------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `datasets`                   | міндетті                                    | Қолданба пайдаланатын барлық анықтамалық, [төменде](#dataset-options) қараңыз                            |
| `baseUrl`                    | міндетті¹                                   | Сервер кітапханасы қосылған мекенжай                                                                     |
| `namespace`                  | `default`                                   | Бір origin-дегі бірнеше қолданбаны бір-бірінен бөледі                                                    |
| `headers`                    |                                             | Қосымша HTTP тақырыптарын қайтаратын callback функциясы, әр сұраныс үшін шақырылады                      |
| `fetch`, `credentials`       | браузердің әдепкі мәндері                   | `fetch` функциясына беріледі                                                                             |
| `timeoutMs`                  | 15 000                                      | Сұраныстың уақыт шегі                                                                                    |
| `channel`                    | `<baseUrl>/events` мекенжайындағы WebSocket | Оның опциялары, `externalChannel().channel`, өз арнаңыз немесе тек кезеңдік сұрау (polling) үшін `false` |
| `storage`                    | `indexeddb`                                 | `memory` немесе өзіңіздің `CacheStorage` іске асыруыңыз                                                  |
| `tabs`                       | `true`                                      | Басқа қойындылармен бірлесіп жұмыс істеу                                                                 |
| `revalidateIntervalMs`       | 5 минут                                     | Хабарландырулар келіп тұрған кездегі тексерулер аралығы                                                  |
| `fallbackIntervalMs`         | 30 секунд                                   | Қосылым жоқ кездегі тексерулер аралығы                                                                   |
| `confirmationTtlMs`          | 60 секунд                                   | Қосылым жоқ кезде растаудың қанша уақыт жарамды болатыны                                                 |
| `revalidateOnVisibleAfterMs` | 1 минут                                     | Пайдаланушы осы уақыттан кейін оралса, тексеру жасалады                                                  |
| `notificationDelayMs`        | 50                                          | Осы уақыт ішінде келген хабарландыруларға бір ортақ сұраныс жіберіледі                                   |
| `notificationJitterMs`       | 0                                           | Кездейсоқ қосымша кідіріс. Мыңдаған пайдаланушы қосылып тұрса, шамамен 1000 мәнін қойыңыз.               |
| `retentionMs`                | 30 күн                                      | Пайдаланылмаған контекстер осы уақыттан кейін жойылады                                                   |
| `tabLockTimeoutMs`           | 5000                                        | Басқа қойындыны қанша уақыт күту керегі                                                                  |
| `transport`                  | HTTP                                        | `baseUrl`, `headers`, `fetch`, `credentials` және `timeoutMs` опцияларын алмастырады                     |

¹ `transport` берілмеген жағдайда.

## Анықтамалық опциялары {#dataset-options}

| Опция      | Әдепкі мән    | Мағынасы                                                                                                                                                                                                                   |
| ---------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy`   | `cache-first` | `cache-first` кэштегі көшірмені көрсетіп, оны фонда тексереді. `verify-first` көшірмені сервер растағанша көрсетпейді; жаңарақ нұсқа бар екені белгілі болған бойда және растаудың мерзімі өткенде де оны көрсетпей қояды. |
| `preload`  | `true`        | Белсендіру кезінде жүктеу. Әйтпесе алғаш пайдаланғанда жүктеледі.                                                                                                                                                          |
| `persist`  | `true`        | Көшірмені браузердің сақтау орнында сақтау. Құпия деректер үшін өшіріп қойыңыз.                                                                                                                                            |
| `schema`   |               | Қолданбаның осы жинағы (build) түсінетін құрылым. Құрылымы басқа деректер көрсетілмейді.                                                                                                                                   |
| `validate` |               | Қолдануға болмайтын деректер үшін `false` қайтарады. Кэштегі деректер үшін де, жаңадан алынған деректер үшін де шақырылады.                                                                                                |

`verify-first` саясатын сирек қолданыңыз. Ондайда интерфейс серверді күтуге мәжбүр болады, ал Synclith дәл осыны
болдырмауға арналған. Маңызды шешімдердің көбі үшін сервердегі тексеру жеткілікті әрі тиімдірек.

**Анықтамалықтың құрылымын өзгерту.** `schema` мәнін екі жақта да арттырып, алдымен серверді орналастырыңыз. Әлі ашық
тұрған беттер өзінде бар деректерді сақтап қалады және `schema_mismatch` қатесін хабарлайды. Бұл — бетті қайта
жүктеуді ұсынуға қолайлы сәт.

## Күйлер {#states}

`client.get(name)` әр өзгеріс сайын жаңасымен алмастырылатын объект қайтарады:

| Қасиет                     | Мағынасы                                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `data`                     | Деректер. `status` мәні `ready` болмаса, `undefined`. Оларды оқитын кодтың бәріне ортақ, сондықтан өзгертпеңіз. |
| `status`                   | `idle`, `loading`, `ready`, `unavailable`, `error`                                                              |
| `freshness`                | `none`, `unconfirmed`, `confirmed`, `stale` (жаңарақ нұсқа бар екені белгілі)                                   |
| `refreshing`               | Осы анықтамалыққа арналған сұраныс орындалып жатыр                                                              |
| `error`                    | Соңғы қате. `status: 'ready'` болса, жаңарту сәтсіз аяқталған, бірақ деректер әлі орнында.                      |
| `version`                  | Деректердің нұсқасы                                                                                             |
| `latestVersion`            | Серверде бар екені белгілі ең жаңа нұсқа                                                                        |
| `source`                   | `cache`, `network` немесе `tab`                                                                                 |
| `updatedAt`, `confirmedAt` | Миллисекундпен берілген уақыт белгілері                                                                         |

## Әдістер {#methods}

| Әдіс                        | Мақсаты                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `activate(context)`         | Пайдаланушы үшін жұмысты бастау. Промис кэш оқылғанда орындалады.                                                                                |
| `deactivate({ purge })`     | Тоқтату. Күй әдіс басқаруды қайтарғанға дейін тазартылады. `purge` сақталған деректерді де жояды, ал бұл сәтсіз болса, промис қатемен аяқталады. |
| `ready(names?)`             | Промис анықтамалықтар қолдануға дайын болғанда орындалады; әдепкі бойынша — алдын ала жүктелетіндердің бәрі                                      |
| `load(name)`                | Промис саясат рұқсат берген бойда деректермен орындалады                                                                                         |
| `get(name)`                 | Ағымдағы күй, синхронды түрде                                                                                                                    |
| `subscribe(name, listener)` | Әр өзгеріс сайын `listener` функциясын шақырады, жазылымды тоқтататын функция қайтарады                                                          |
| `check(names?)`             | Нұсқаларды қазір салыстырып, ескіргенін жүктеп алу                                                                                               |
| `reload(names?)`            | Нұсқаларға қарамай жүктеп алу                                                                                                                    |
| `clearCache()`              | Ағымдағы пайдаланушының көшірмелерін жойып, қайта жүктеп алу                                                                                     |
| `versions(names)`           | Маңызды операциямен бірге жіберілетін нұсқалар                                                                                                   |
| `resolveStale(body)`        | Қабылданбаған операция тәуелді болған деректерді жаңарту. Жауап денесінде басқа қате болса, `null`.                                              |
| `status`, `onStatus()`      | Жалпы күй                                                                                                                                        |
| `onEvent()`, `metrics()`    | [Мониторинг](#monitoring)                                                                                                                        |
| `destroy()`                 | Барлық ресурсты босату                                                                                                                           |

Қатемен аяқталған промистер `SynclithError` данасын береді, оның `code` өрісі мына мәндердің бірін алады: `network`,
`timeout`, `protocol`, `unauthorized`, `context_mismatch`, `load_failed`, `unavailable`, `server_behind`, `schema_mismatch`,
`invalid_data`, `storage`, `deactivated`.

## Vue {#vue}

```bash
npm install synclith @synclith/vue
```

```ts
import { createComposables } from '@synclith/vue';

export const { useDataset, useDatasets, useSyncStatus } = createComposables(reference);
```

Composable функциялары нақты клиентке байланған, сондықтан атаулар мен типтер белгілі және плагин қажет емес. Олар
компоненттерде, қоймаларда және роутер guard-тарында жұмыс істейді. Компонентте жазылымдар ол беттен алынғанда
(unmount) тоқтайды.

```ts
const { data, isReady, freshness, refreshing, error, check, reload } = useDataset('countries');
```

Деректер әлі жоқ кезде қосалқы мән (fallback) қолданылады, сондықтан `data` ешқашан `undefined` болмайды:

```ts
const { data: rates } = useDataset('tax-rates', []);
```

Бірден бірнеше анықтамалық және жалпы күй:

```ts
const { isReady, error, states } = useDatasets(['countries', 'tax-rates']);
const status = useSyncStatus(); // status.value.connection, .confirmed, .syncing …
```

Әр қасиет бөлек есептеледі. Тек `data` мәнін оқитын компонент `refreshing` өзгергенде қайта рендерленбейді.

Анықтамалық деректерді күтетін роутер guard-ы:

```ts
router.beforeEach(async (to) => {
  if (to.meta.requiresReference) await reference.ready();
});
```

**Серверде** composable функциялары кіргенге дейінгі күйді қайтарады: деректер пайдаланушыға тиесілі және браузерде тұрады. Онда
`useDataset` шақыратын компонент сол күйден басталып, қашан гидратациядан өтсе, сол кезде деректерді көрсетеді. Қолданыста тұрған
Pinia қоймасы кейінірек гидратациядан өтетін компоненттер үшін мұны істей алмайды. Олар `useDataset` функциясын өздері шақырсын. Pinia қоймасы рендерлеуден бұрын, мысалы
роутер guard-ында қолданылса, сұраныстан кейін `disposePinia(pinia)` шақырыңыз.

## Pinia және Vuex {#pinia-and-vuex}

**Жаңа Pinia қоймалары** composable функцияларын тікелей пайдалана алады:

```ts
export const useReferenceStore = defineStore('reference', () => {
  const { data: countries } = useDataset('countries', []);
  const byCode = computed(() => new Map(countries.value.map((c) => [c.code, c])));
  return { countries, byCode };
});
```

**Бұрыннан бар қоймалар** сол күйінде қалады. `bindDatasets` тек оларды толтыратын кодты алмастырады, сондықтан ешбір
компонентті өзгертудің қажеті жоқ:

```ts
import { bindDatasets } from 'synclith';

bindDatasets(reference, {
  countries: (data) => store.commit('reference/SET_COUNTRIES', data ?? []), // Vuex
  'tax-rates': (data) => (useTaxStore().rates = data ?? []), // Pinia
});
```

Пайдаланушы жүйеден шыққанда әр функция `undefined` мәнімен де шақырылады. Осының арқасында қоймаларда алдыңғы
пайдаланушының деректері қалып қоймайды.

## React {#react}

```bash
npm install synclith @synclith/react
```

```tsx
import { createHooks } from '@synclith/react';

export const { useDataset, useDatasetData, useDatasets, useSyncStatus } = createHooks(reference);
```

Хуктар нақты клиентке байланған, сондықтан атаулар мен типтер белгілі және провайдер қажет емес. React 18 және 19 нұсқаларына қолдау
бар.

```tsx
function CountrySelect() {
  const { data: countries, isReady, error } = useDataset('countries', []);
  if (error && !isReady) return <p>Countries could not be loaded.</p>;
  return (
    <select disabled={!isReady}>
      {countries.map(({ code, name }) => (
        <option key={code}>{name}</option>
      ))}
    </select>
  );
}
```

| Хук                               | Нені қайтарады                                                                                | Не өзгергенде қайта рендерленеді     |
| --------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------ |
| `useDataset(name, fallback?)`     | `data`, `isReady`, `status`, `freshness`, `refreshing`, `error`, `version`, `check`, `reload` | осы анықтамалықтағы кез келген нәрсе |
| `useDatasetData(name, fallback?)` | тек деректер                                                                                  | деректердің өзі                      |
| `useDatasets(names)`              | бірнеше анықтамалықтың `isReady`, `error` және `states` мәндері                               | олардың біріндегі кез келген нәрсе   |
| `useSyncStatus()`                 | жалпы күй                                                                                     | осы күй                              |

Қосалқы мән бірінші рендерден бастап есте сақталады, сондықтан `[]` әр жолы жаңа массив жасамайды. `check` пен `reload` ешқашан
өзгермейді. Олардың бәрін эффектінің тәуелділіктерінде көрсетуге болады.

**Кіру мен шығудың** компоненттерге қатысы жоқ. `activate()` және `deactivate()` функцияларын эффектіде емес, қолданбаңыз сессияны
басқаратын жерде шақырыңыз.

**Серверде** хуктар кіргенге дейінгі күйді қайтарады: деректер пайдаланушыға тиесілі және браузерде тұрады. Гидратациядан кейін кэштегі
деректер көрінеді. Next.js-те `createHooks` шақыратын модульге `'use client'` директивасы керек.

## Redux және Zustand {#redux-and-zustand}

Бұрыннан бар қойма сол күйінде қалады. `bindDatasets` тек оны толтыратын кодты алмастырады:

```tsx
import { bindDatasets } from 'synclith';

bindDatasets(reference, {
  countries: (data) => reduxStore.dispatch({ type: 'reference/countries', payload: data ?? [] }),
  'tax-rates': (data) => zustandStore.setState({ rates: data ?? [] }),
});
```

Пайдаланушы жүйеден шыққанда әр функция `undefined` мәнімен де шақырылады.

## Басқа фреймворктер {#other-frameworks}

Vue мен React пакеттерінде өз логикасы жоқ. Олар өзектің үш функциясын фреймворктің реактивтілігімен байланыстырады, кез келген басқа
фреймворк үшін де солай істеуге болады:

```ts
import { observeDataset, observeDatasets, observeStatus } from 'synclith';

const countries = observeDataset(reference, 'countries');
const stop = countries.subscribe(() => render(countries.get().data ?? []));
```

Ештеңе өзгермесе, `get()` сол бір нысанды қайтара береді. `subscribe()` әр өзгерістен кейін функцияны шақырады және жазылымды тоқтататын
басқа функцияны қайтарады. `observeDatasets` бірнеше анықтамалықты біріктіреді, ал `observeStatus` жалпы клиентке қатысты.

## Аутентификация {#authentication}

**Cookie файлдары** бір origin ішінде баптауды қажет етпейді. Басқа origin үшін `credentials: 'include'`, ал серверде
`allowed_origins`, Node.js-те `allowedOrigins` опциясын орнатыңыз.

**Токендер** callback функциялары арқылы беріледі, сондықтан оларды жаңартып отыруға болады:

```ts
createSynclith<ReferenceData>({
  baseUrl: 'https://api.example.com/synclith',
  headers: () => ({ Authorization: `Bearer ${auth.accessToken}` }),
  channel: { token: () => auth.accessToken },
  datasets: { countries: {} },
});
```

Браузерлер WebSocket қосылымына HTTP тақырыптарын қоса алмайды. Сондықтан токен бірінші хабарламада жіберіледі, ал
сервер оны `authenticate_socket` функциясында, ал Node.js-те `authenticate` функциясының екінші аргументінде алады.

## Өзіңізде бар WebSocket-ті пайдалану {#using-a-websocket-you-already-have}

```ts
import { createSynclith, externalChannel } from 'synclith';

const notifications = externalChannel();
const reference = createSynclith<ReferenceData>({
  baseUrl: '/api/synclith',
  channel: notifications.channel,
  datasets: { countries: {} },
});

socket.addEventListener('message', ({ data }) => {
  const message = JSON.parse(data);
  if (message.synclith) notifications.push(message.synclith);
});
socket.addEventListener('close', () => notifications.down());
```

Екінші жартысы [Python](server.md#using-a-websocket-you-already-have) және
[Node.js](server-node.md#using-a-websocket-you-already-have) үшін сервер нұсқаулықтарында көрсетілген. Қайта қосылу бұрынғыдай
сіздің кодыңыздың міндеті болып қалады. Қайта қосылғаннан кейін сервер `ready` хабарламасын жібереді, ал клиент өткізіп
алған өзгерістерді алады.

## Синхрондау күйін көрсету {#showing-the-state-of-synchronization}

```ts
const status = useSyncStatus();
const label = computed(() => {
  if (status.value.suspended) return 'Signed out';
  if (status.value.syncing) return 'Updating';
  if (status.value.confirmed) return 'Up to date';
  return 'Not verified';
});
```

`status.value.connection` мәні `connected`, `connecting`, `waiting` (қосылым үзілген, қайта қосылу әрекеті жасалады),
`refused` немесе `off` болады. Бетті қайта жүктегенде ештеңені сақтап қалу мүмкін болмаса, `status.value.storage` мәні
`memory` болады.

## Мониторинг {#monitoring}

`client.metrics()` клиент жасалғаннан бергі есептегіштерді қайтарады:

| Есептегіш                                       | Мағынасы                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `requests`, `failedRequests`, `checkedDatasets` | Сұраныстар және оларда салыстырылған нұсқалар                                                     |
| `cacheHits`, `cacheMisses`, `cacheHitRate`      | Алғаш қажет болғанда сақтау орнынан табылған, табылмаған анықтамалықтар және табылғандардың үлесі |
| `initialLoads`, `updates`                       | Алғаш рет жүктелген және жаңасымен алмастырылған анықтамалықтар                                   |
| `adoptedFromTabs`                               | Жүктелмей, басқа қойындылардан алынған анықтамалықтар                                             |
| `notifications`, `redundantNotifications`       | Алынған хабарландырулар және олардың ішінде ешқандай әрекетті қажет етпегендері                   |
| `missedUpdates`                                 | Хабарландыруы келмеген, нұсқаларды салыстыру арқылы табылған өзгерістер                           |
| `reconnects`, `discardedResponses`, `errors`    |                                                                                                   |
| `lastHydrationMs`, `lastReadyMs`, `lastSyncMs`  | Ұзақтықтар                                                                                        |

`client.onEvent()` барлық оқиғаны болған сәтінде хабарлайды. Өзіңізге қажетін әрі қарай жіберіңіз:

```ts
reference.onEvent((event) => {
  if (event.type === 'ready') analytics.timing('reference_ready', event.durationMs);
  if (event.type === 'updated' && event.missed) analytics.count('reference_missed_update');
  if (event.type === 'error') Sentry.captureException(event.error);
});
```

Оқиғаларда атаулар, нұсқалар мен ұзақтықтар болады, ал деректердің өзі ешқашан болмайды. Олардың барлығын `SynclithEvent`
типі сипаттайды.

Пайдаланушылар қосылып тұрғанда `missedUpdates` саны өсе берсе, хабарландырулар жетпей жатыр деген сөз. Әдетте оның
себебі — WebSocket қосылымдарын өткізбейтін прокси.

## Браузерлерді қолдау {#browser-support}

Chrome мен Edge 116, Firefox 124, Safari 17.4 немесе одан кейінгі нұсқалар. Шектеу `AbortSignal.any()` функциясына
байланысты; ескірек нұсқалар қажет болса, полифилл қосыңыз. Web Locks, BroadcastChannel және IndexedDB орындалу кезінде
міндетті емес.

Әр өзгеріс Chromium, Firefox және WebKit-тің (Safari қозғалтқышы) ағымдағы нұсқаларында тексеріледі.
