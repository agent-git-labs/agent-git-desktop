import type { ReactNode } from 'react';

export function IconButton({ title, onClick, disabled, children, className = '' }: { title: string; onClick: () => void; disabled?: boolean; children: ReactNode; className?: string }) {
  return <button type="button" className={`icon-button ${className}`} aria-label={title} title={title} onClick={onClick} disabled={disabled}>{children}</button>;
}
