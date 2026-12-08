import enUi from './locales/en/ui';
import enRepository from './locales/en/repository';
import enHarness from './locales/en/harness';
import enSystem from './locales/en/system';
import zhUi from './locales/zh-CN/ui';
import zhRepository from './locales/zh-CN/repository';
import zhHarness from './locales/zh-CN/harness';
import zhSystem from './locales/zh-CN/system';
import deUi from './locales/de/ui';
import deRepository from './locales/de/repository';
import deHarness from './locales/de/harness';
import deSystem from './locales/de/system';

export const locales = ['en', 'zh-CN', 'de'] as const;
export type Locale = typeof locales[number];
export type LanguagePreference = Locale | 'system';
export interface LanguageSettings { preference: LanguagePreference; resolved: Locale }
export const localeNames: Record<Locale, string> = { en: 'English', 'zh-CN': '中文', de: 'Deutsch' };
export const catalogs = {
  en: { ...enUi, ...enRepository, ...enHarness, ...enSystem },
  'zh-CN': { ...zhUi, ...zhRepository, ...zhHarness, ...zhSystem },
  de: { ...deUi, ...deRepository, ...deHarness, ...deSystem },
};
export type TranslationKey = keyof typeof catalogs.en;
export type TranslationParams = Record<string, string | number>;
export type Translator = (key: TranslationKey, params?: TranslationParams) => string;

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === 'system' || locales.includes(value as Locale);
}
export function resolveLocale(preference: LanguagePreference, systemLocale: string): Locale {
  if (preference !== 'system') return preference;
  const language = systemLocale.toLowerCase().split(/[-_]/)[0];
  return language === 'zh' ? 'zh-CN' : language === 'de' ? 'de' : 'en';
}
export function translate(locale: Locale, key: TranslationKey, params: TranslationParams = {}): string {
  const messages: Record<string, string> = catalogs[locale];
  const fallback: Record<string, string> = catalogs.en;
  const template = messages[key] ?? fallback[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? typeof params[name] === 'number' ? formatNumber(locale, params[name]) : String(params[name]) : placeholder);
}
export const createTranslator = (locale: Locale): Translator => (key, params) => translate(locale, key, params);
export function formatNumber(locale: Locale, value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(value);
}
export function formatDate(locale: Locale, value: string | number | Date, options: Intl.DateTimeFormatOptions = {}): string {
  return new Intl.DateTimeFormat(locale, options).format(new Date(value));
}
