import { create } from 'zustand';
import type { AnnouncementState } from '../types/announcement';

const EMPTY_STATE: AnnouncementState = {
  announcements: [],
  unreadIds: [],
  popupAnnouncement: null,
};

interface AnnouncementStoreState {
  state: AnnouncementState;
  loading: boolean;
  initialized: boolean;
  fetchState: (forceRefresh?: boolean) => Promise<AnnouncementState>;
  markAsRead: (id: string) => Promise<AnnouncementState>;
  markAllAsRead: () => Promise<AnnouncementState>;
}

export const useAnnouncementStore = create<AnnouncementStoreState>(() => ({
  state: EMPTY_STATE,
  loading: false,
  initialized: true,
  fetchState: async (_forceRefresh = false) => EMPTY_STATE,
  markAsRead: async (_id: string) => EMPTY_STATE,
  markAllAsRead: async () => EMPTY_STATE,
}));
