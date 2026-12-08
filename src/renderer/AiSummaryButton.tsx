import { LoaderCircle, Sparkles } from 'lucide-react';
import { HelpIconButton } from './HelpIconButton';
import { useAiLabels } from './ai-labels';

export function AiSummaryButton({ commit, generating, disabled, onGenerate }: {
  commit: boolean; generating?: boolean; disabled?: boolean; onGenerate: () => void;
}) {
  const labels = useAiLabels();
  const label = commit ? labels.summarizeCommit : labels.generateStep;
  const help = generating ? labels.summaryGenerating : commit ? labels.summarizeCommitHelp : labels.summarizeStepHelp;
  return <HelpIconButton label={label} help={help} disabled={disabled || generating} onClick={onGenerate}>
    {generating ? <LoaderCircle size={12} className="spin" /> : <Sparkles size={12} />}
  </HelpIconButton>;
}
