import type {
  AuthBootstrapStatus,
  ChatMessage,
  MovieRecord,
  PublicUser,
  RoomStatePayload,
  StorageSummary,
  UploadSessionInfo,
} from '../../shared/types';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('X-Requested-With', 'PrivateTogether');
  if (init.body && !(init.body instanceof Blob) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: 'include',
  });

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const payload = (await response.json()) as { error?: string };
      if (payload?.error) message = payload.error;
    } catch {
      // Fallback message
    }
    throw new ApiError(message, response.status);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

export const api = {
  getAuthStatus: () => request<AuthBootstrapStatus>('/api/auth/me'),

  setupAccounts: (payload: {
    user1: { username: string; displayName: string; password: string };
    user2: { username: string; displayName: string; password: string };
  }) =>
    request<{ user: PublicUser; partner: Pick<PublicUser, 'id' | 'displayName' | 'username'> }>(
      '/api/auth/setup',
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  login: (username: string, password: string) =>
    request<{ user: PublicUser; partner: Pick<PublicUser, 'id' | 'displayName' | 'username'> | null }>(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ username, password }) }
    ),

  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  getStorage: () => request<StorageSummary>('/api/system/storage'),

  listMovies: () => request<{ movies: MovieRecord[] }>('/api/movies'),

  deleteMovie: (movieId: string) =>
    request<{ ok: boolean; movieId: string }>(`/api/movies/${encodeURIComponent(movieId)}`, {
      method: 'DELETE',
    }),

  getRoom: (roomCode = 'cinema') =>
    request<{ room: RoomStatePayload; messages: ChatMessage[] }>(
      `/api/rooms/${encodeURIComponent(roomCode)}`
    ),

  joinRoom: (roomCode = 'cinema') =>
    request<{ room: RoomStatePayload; messages: ChatMessage[] }>(
      `/api/rooms/${encodeURIComponent(roomCode)}/join`,
      { method: 'POST' }
    ),

  leaveRoom: (roomCode = 'cinema') =>
    request<{ ok: boolean }>(`/api/rooms/${encodeURIComponent(roomCode)}/leave`, {
      method: 'DELETE',
    }),

  getActiveUpload: () => request<{ session: UploadSessionInfo | null }>('/api/uploads/active'),

  createUploadSession: (payload: {
    filename: string;
    title: string;
    totalSize: number;
    generateHls: boolean;
  }) =>
    request<{ session: UploadSessionInfo }>('/api/uploads', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getUploadStatus: (uploadId: string) =>
    request<{ session: UploadSessionInfo }>(`/api/uploads/${encodeURIComponent(uploadId)}/status`),

  completeUpload: (uploadId: string) =>
    request<{ movie: MovieRecord }>(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: 'POST',
    }),

  cancelUpload: (uploadId: string) =>
    request<{ ok: boolean }>(`/api/uploads/${encodeURIComponent(uploadId)}`, {
      method: 'DELETE',
    }),
};
