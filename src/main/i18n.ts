import { translate, type Locale, type Translator } from '../shared/i18n';

let locale: Locale = 'en';
export const getLocale = (): Locale => locale;
export function setLocale(next: Locale): void { locale = next; }
export const t: Translator = (key, params) => translate(locale, key, params);
