import { LoaderCircle, Sparkles } from 'lucide-react';
import { HelpIconButton } from './HelpIconButton';
import { useAiLabels } from './ai-labels';

/**
 * Inline star that drafts a field with AI. It sits at the top-right of a form field
 * and explains itself on hover, matching the Step card summary control. While a draft
 * is in flight it turns into a spinner and clicking it stops the request.
 */
export function AiDraftButton({ label, help, generating, disabled, onGenerate, onStop }: {
  label: string; help: string; generating?: boolean; disabled?: boolean; onGenerate: () => void; onStop: () => void;
}) {
  const labels = useAiLabels();
  return <HelpIconButton
    label={generating ? labels.stop : label}
    help={generating ? labels.generatingDraft : help}
    disabled={disabled && !generating}
    onClick={generating ? onStop : onGenerate}
  >
    {generating ? <LoaderCircle size={12} className="spin" /> : <Sparkles size={12} />}
  </HelpIconButton>;
}
