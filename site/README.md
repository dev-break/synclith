# Website

<https://synclith.devbreak.dev>, in English, Russian and Kazakh. Built with VitePress.

| Path                      | Content                                                                 |
| ------------------------- | ----------------------------------------------------------------------- |
| `index.md`, `ru/`, `kk/`  | First page and translated documentation. The English one is in `/docs`. |
| `.vitepress/theme/home`   | First page. `texts.ts` has its words in all languages.                  |
| `.vitepress/theme/stage`  | The live demonstration: the real library with a simulated server        |
| `.vitepress/languages.ts` | How the language of a visitor is chosen                                 |
| `scripts`                 | Copies the English pages, checks the translations                       |
| `translations.json`       | Which version of each English page has been translated                  |

The measurements on the first page are read from `/benchmarks/results/client.json`.

How to run and test it is described in [CONTRIBUTING.md](../CONTRIBUTING.md#website), how to deploy it in
[docs/website.md](../docs/website.md).
