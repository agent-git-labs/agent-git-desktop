import tile from '../../build/icon.svg';
import mark from '../../build/mark.svg';

/** Shared product artwork; adjacent labels provide the accessible name. */
export function AppIcon({ size = 24, variant = 'tile' }: { size?: number; variant?: 'tile' | 'mark' }) {
  return <img className="app-icon" src={variant === 'mark' ? mark : tile} width={size} height={size} alt="" aria-hidden="true" draggable={false} />;
}
