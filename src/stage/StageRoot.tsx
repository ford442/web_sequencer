import type { StageMode } from '@/stores/stageStore';
import { isE2eMode } from '@/e2e/probe';
import { StageLive } from './StageLive';
import { VideoExportPanel } from './export/VideoExportPanel';

if (isE2eMode()) void import('./e2eHook');

export default function StageRoot({ mode }: { mode: Exclude<StageMode, 'closed'> }) {
  return mode === 'live' ? <StageLive /> : <VideoExportPanel />;
}
