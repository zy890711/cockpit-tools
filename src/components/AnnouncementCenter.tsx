import type { Page } from '../types/navigation';

interface AnnouncementCenterProps {
  onNavigate: (page: Page) => void;
  variant?: 'floating' | 'inline';
  trigger?: 'icon' | 'button';
}

export function AnnouncementCenter(_props: AnnouncementCenterProps) {
  return null;
}

export function AnnouncementHost(_props: Pick<AnnouncementCenterProps, 'onNavigate'>) {
  return null;
}
