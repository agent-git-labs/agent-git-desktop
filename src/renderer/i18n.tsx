import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createTranslator, formatDate as localDate, formatNumber as localNumber, resolveLocale, type LanguagePreference, type LanguageSettings, type Locale, type Translator } from '../shared/i18n';
import { trackSettingsWrite } from './pendingSettings';

interface I18nContextValue {
  locale: Locale;
  preference: LanguagePreference;
  setLanguage: (preference: LanguagePreference) => Promise<void>;
  t: Translator;
  formatDate: (value: string | number | Date, options?: Intl.DateTimeFormatOptions) => string;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
}
const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<LanguageSettings>({ preference: 'system', resolved: resolveLocale('system', navigator.language) });
  const requestVersion = useRef(0);
  const [initializing, setInitializing] = useState(true);
  useEffect(() => {
    const request = ++requestVersion.current;
    if (!window.desktop) { setInitializing(false); return; }
    const unsubscribe = window.desktop.onAgentEvent?.(event => {
      if (event.type !== 'settings-changed' || !event.language) return;
      ++requestVersion.current;
      setSettings(event.language); setInitializing(false);
    });
    void window.desktop.getLanguage().then(next => {
      if (requestVersion.current === request) setSettings(next);
    }).catch(() => {}).finally(() => { if (requestVersion.current === request) setInitializing(false); });
    return () => { ++requestVersion.current; unsubscribe?.(); };
  }, []);
  useEffect(() => { document.documentElement.lang = settings.resolved; }, [settings.resolved]);
  const setLanguage = useCallback(async (preference: LanguagePreference) => {
    const request = ++requestVersion.current;
    const next = await trackSettingsWrite(window.desktop.setLanguage(preference));
    if (requestVersion.current === request) setSettings(next);
  }, []);
  const translator = useMemo(() => createTranslator(settings.resolved), [settings.resolved]);
  const value = useMemo<I18nContextValue>(() => ({
    locale: settings.resolved,
    preference: settings.preference,
    setLanguage,
    t: translator,
    formatDate: (date, options) => localDate(settings.resolved, date, options),
    formatNumber: (number, options) => localNumber(settings.resolved, number, options),
  }), [settings, setLanguage, translator]);
  return <I18nContext.Provider value={value}>{initializing ? null : children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) throw new Error('useI18n must be used within I18nProvider.');
  return context;
}
