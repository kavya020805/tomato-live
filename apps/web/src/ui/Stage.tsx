import {
  Bike,
  Check,
  CookingPot,
  Hourglass,
  Navigation,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { Stage } from '../replay/selectors.ts';

export const stageNames: Record<Stage, string> = {
  kitchen: 'Preparing',
  waiting: 'Waiting for rider',
  assigned: 'Rider assigned',
  onway: 'On the way',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

export const stageIcons: Record<Stage, LucideIcon> = {
  kitchen: CookingPot,
  waiting: Hourglass,
  assigned: Bike,
  onway: Navigation,
  delivered: Check,
  cancelled: X,
};

export function StageBadge({ stage }: { stage: Stage }) {
  const Icon = stageIcons[stage];
  return (
    <span className="stage" data-stage={stage}>
      <Icon size={14} strokeWidth={2.2} aria-hidden="true" />
      {stageNames[stage]}
    </span>
  );
}
