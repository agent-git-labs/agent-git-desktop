import { useCallback, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from './i18n';
import './ChannelControl.css';

const copy = {
  en: {
    title: 'Allow Agent Git to use the keychain',
    body: 'Agent Git keeps tokens such as {name} encrypted in the macOS Keychain so agents can use them safely without the value appearing in conversations, logs, or MCP results. macOS may ask you to allow access next; choose Always Allow.',
    allow: 'Continue', notNow: 'Not now',
  },
  'zh-CN': {
    title: '允许 Agent Git 使用钥匙串',
    body: 'Agent Git 把 {name} 等 token 加密保存在 macOS 钥匙串里，这样 agent 可以安全地使用它们，值不会出现在对话、日志或 MCP 结果里。接下来 macOS 可能会请求访问授权，请选择"始终允许"。',
    allow: '继续', notNow: '暂不',
  },
  de: {
    title: 'Agent Git den Schlüsselbund verwenden lassen',
    body: 'Agent Git speichert Tokens wie {name} verschlüsselt im macOS-Schlüsselbund, damit Agenten sie sicher nutzen können, ohne dass der Wert in Unterhaltungen, Protokollen oder MCP-Ergebnissen erscheint. macOS fragt danach eventuell nach der Berechtigung; wähle „Immer erlauben“.',
    allow: 'Fortfahren', notNow: 'Jetzt nicht',
  },
};

/** The main process rejects with this message until the user agreed to keychain use (SecretConsentRequired). */
export function isConsentRequired(cause: unknown): boolean {
  return /Allow Agent Git to use the keychain/.test(cause instanceof Error ? cause.message : String(cause));
}

/**
 * Asks once, in the app's own words, before Agent Git decrypts a stored secret. `withConsent` runs an action;
 * if it needs consent, the dialog explains why, and on Continue consent is granted and the action is retried.
 */
export function useKeychainConsent(): { withConsent: <T>(action: () => Promise<T>, name?: string) => Promise<T | undefined>; dialog: ReactNode } {
  const { locale } = useI18n(), c = copy[locale];
  const id = useId();
  const [pending, setPending] = useState<{ name: string; host: HTMLElement | null } | null>(null);
  const resolver = useRef<((allowed: boolean) => void) | null>(null);

  // Modal <dialog> sheets sit in the browser top layer, so the prompt must render inside the open one to be clickable.
  const ask = useCallback((name: string) => new Promise<boolean>(resolve => {
    resolver.current = resolve;
    const open = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1) ?? null;
    setPending({ name, host: open });
  }), []);
  const answer = (allowed: boolean) => { const resolve = resolver.current; resolver.current = null; setPending(null); resolve?.(allowed); };

  const withConsent = useCallback(async <T,>(action: () => Promise<T>, name = 'DISCORD_BOT_TOKEN'): Promise<T | undefined> => {
    try { return await action(); }
    catch (cause) {
      if (!isConsentRequired(cause)) throw cause;
      if (!await ask(name)) return undefined;
      await window.desktop.secrets.grantConsent();
      return action();
    }
  }, [ask]);

  const dialog = pending ? createPortal(<div className="channel-consent-backdrop" data-part="keychain-consent" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}>
    <div className="channel-consent">
      <h3 id={`${id}-title`}>{c.title}</h3>
      <p>{c.body.replace('{name}', pending.name)}</p>
      <div className="channel-consent-actions">
        <button type="button" className="button" onClick={() => answer(false)}>{c.notNow}</button>
        <button type="button" className="button primary" autoFocus onClick={() => answer(true)}>{c.allow}</button>
      </div>
    </div>
  </div>, pending.host ?? document.body) : null;
  return { withConsent, dialog };
}
