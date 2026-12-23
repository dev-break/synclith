/** Languages of the site. English has no prefix in the address. */
export const LANGUAGES = ['en', 'ru', 'kk'] as const;
export type Language = (typeof LANGUAGES)[number];

export const STORAGE_KEY = 'synclith-language';

/**
 * Runs in <head> before anything is painted. A visitor without a saved choice gets the
 * first language of the browser that the site offers, English otherwise. An address with a
 * language in it is always respected, and so is a choice made with the language menu.
 */
export const DETECT_LANGUAGE = `(function () {
  var path = location.pathname;
  if (/^\\/(ru|kk)(\\/|$)/.test(path)) return;
  var wanted = null;
  try { wanted = localStorage.getItem('${STORAGE_KEY}'); } catch (error) {}
  if (!wanted) {
    var preferred = navigator.languages || [navigator.language || ''];
    for (var i = 0; i < preferred.length && !wanted; i += 1) {
      var code = String(preferred[i]).toLowerCase().split('-')[0];
      if (code === 'en' || code === 'ru' || code === 'kk') wanted = code;
    }
  }
  if (wanted === 'ru' || wanted === 'kk') {
    location.replace('/' + wanted + path + location.search + location.hash);
  }
})();`;
