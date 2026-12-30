import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Check, CheckCheck, Send, SmilePlus } from 'lucide-react';
import { ALLOWED_REACTIONS, type ChatMessage, type PublicUser, type ReactionEmoji, type RoomStatePayload } from '../../shared/types';
import { formatClockTime, getInitials } from '../../shared/format';

interface ChatPanelProps {
  user: PublicUser;
  partnerName: string;
  roomState: RoomStatePayload | null;
  messages: ChatMessage[];
  connected: boolean;
  cameraSlot?: ReactNode;
  onSendMessage: (message: string) => Promise<{ ok: boolean; error?: string }>;
  onReactMessage: (messageId: string, emoji: ReactionEmoji) => void;
}

export function ChatPanel({
  user,
  partnerName,
  roomState,
  messages,
  connected,
  cameraSlot,
  onSendMessage,
  onReactMessage,
}: ChatPanelProps) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openPickerId, setOpenPickerId] = useState<string | null>(null);
  const scrollEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  useEffect(() => {
    if (!openPickerId) return;
    const onDocClick = () => setOpenPickerId(null);
    window.addEventListener('click', onDocClick);
    return () => window.removeEventListener('click', onDocClick);
  }, [openPickerId]);

  const participants = roomState?.participants || [];
  const self = participants.find((p) => p.userId === user.id);
  const partner = participants.find((p) => p.userId !== user.id);

  function describeViewer(p: typeof self): string {
    if (!p || !p.connected) return 'Offline';
    if (!p.inRoom) return 'Away';
    if (p.buffering) return 'Buffering...';
    if (roomState?.status === 'playing') return 'Watching';
    return 'Ready';
  }

  const bothWatching =
    Boolean(self?.inRoom && partner?.inRoom && self.connected && partner.connected) &&
    !self?.buffering &&
    !partner?.buffering &&
    roomState?.status === 'playing';

  const partnerHere = Boolean(partner?.inRoom && partner?.connected);

  async function submitMessage() {
    const trimmed = draft.trim();
    if (!trimmed || sending) return;
    if (trimmed.length > 1000) {
      setError('Whispers cannot exceed 1,000 characters.');
      return;
    }
    setError(null);
    setSending(true);
    try {
      const res = await onSendMessage(trimmed);
      if (!res.ok) {
        setError(res.error || 'Whisper could not be sent.');
      } else {
        setDraft('');
      }
    } finally {
      setSending(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submitMessage();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitMessage();
    }
  }

  // Last outgoing message index for subtle seen label
  let lastMineId: string | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].senderId === user.id) {
      lastMineId = messages[i].id;
      break;
    }
  }

  return (
    <aside className="flex h-full min-h-0 flex-col bg-[#141418]">
      {/* Desktop Whispers header */}
      <div className="hidden shrink-0 border-b border-[#26262D] px-4 py-3.5 lg:block">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-display text-base font-medium text-[#F4F1EC]">Whispers</h2>
          <span className="text-xs text-[#9E9990]">
            {connected ? (bothWatching ? 'Watching together' : 'In sync') : 'Reconnecting'}
          </span>
        </div>

        <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#9E9990]">
          <span>
            You: <span className="text-[#F4F1EC]">{describeViewer(self)}</span>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {partnerName}:{' '}
            <span className={partner?.buffering ? 'text-[#C9A26B]' : 'text-[#F4F1EC]'}>
              {describeViewer(partner)}
            </span>
          </span>
        </div>
      </div>

      {/* Live camera view docked right above Whispers on desktop */}
      {cameraSlot}

      {/* Message list */}
      <div className="cinema-scroll flex-1 space-y-3.5 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <div className="flex h-full min-h-[150px] flex-col items-center justify-center px-3 text-center">
            <p className="text-sm leading-relaxed text-[#9E9990]">
              {partnerHere
                ? 'No whispers yet. Leave a note before the lights dim.'
                : `It's a little quiet here. Invite ${partnerName}.`}
            </p>
          </div>
        ) : (
          messages.map((msg, msgIndex) => {
            const isMine = msg.senderId === user.id;
            const reactionEntries = Object.entries(msg.reactions || {}).filter(
              ([, users]) => Array.isArray(users) && users.length > 0
            );
            const showSeenText = isMine && msg.id === lastMineId;

            return (
              <div
                key={msg.id}
                className={`group flex items-end gap-2 ${isMine ? 'flex-row-reverse' : 'flex-row'}`}
              >
                <div
                  aria-hidden="true"
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-medium ${
                    isMine
                      ? 'bg-[#C9A26B]/20 text-[#C9A26B]'
                      : 'bg-[#26262D] text-[#F4F1EC]'
                  }`}
                >
                  {getInitials(msg.senderName)}
                </div>

                <div className={`relative flex max-w-[79%] flex-col ${isMine ? 'items-end' : 'items-start'}`}>
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] text-[#9E9990]">
                    <span>{isMine ? 'You' : msg.senderName}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">{formatClockTime(msg.createdAt)}</span>
                  </div>

                  <div className={`relative flex items-center gap-1.5 ${isMine ? 'flex-row-reverse' : 'flex-row'}`}>
                    <div
                      className={`rounded-2xl px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap break-words ${
                        isMine
                          ? 'rounded-br-sm bg-[#C9A26B] text-[#0B0B0D]'
                          : 'rounded-bl-sm bg-[#1C1C22] text-[#F4F1EC]'
                      }`}
                    >
                      {msg.message}
                    </div>

                    {/* Reaction picker trigger */}
                    <button
                      type="button"
                      aria-label="React to message"
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpenPickerId((prev) => (prev === msg.id ? null : msg.id));
                      }}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[#9E9990] opacity-75 transition-opacity hover:bg-[#1C1C22] hover:text-[#F4F1EC] sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
                    >
                      <SmilePlus className="h-3.5 w-3.5" />
                    </button>

                    {openPickerId === msg.id && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        role="menu"
                        aria-label="Choose a reaction"
                        className={`absolute z-30 flex items-center gap-0.5 rounded-full border border-[#26262D] bg-[#0B0B0D] px-1.5 py-1 shadow-xl ${
                          msgIndex === 0 ? 'top-full mt-1.5' : 'bottom-full mb-1.5'
                        } ${isMine ? 'right-0' : 'left-0'}`}
                      >
                        {ALLOWED_REACTIONS.map((emoji) => {
                          const reactedByMe = Boolean(msg.reactions?.[emoji]?.includes(user.id));
                          return (
                            <button
                              key={emoji}
                              type="button"
                              role="menuitem"
                              aria-label={`React with ${emoji}`}
                              onClick={() => {
                                onReactMessage(msg.id, emoji);
                                setOpenPickerId(null);
                              }}
                              className={`flex h-8 w-8 items-center justify-center rounded-full text-base transition-transform hover:scale-115 ${
                                reactedByMe ? 'bg-[#C9A26B]/25' : 'hover:bg-[#1C1C22]'
                              }`}
                            >
                              {emoji}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Active reactions row */}
                  {reactionEntries.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1">
                      {reactionEntries.map(([emoji, userIds]) => {
                        const mine = userIds.includes(user.id);
                        return (
                          <button
                            key={emoji}
                            type="button"
                            onClick={() => onReactMessage(msg.id, emoji as ReactionEmoji)}
                            aria-label={`${emoji} reaction (${userIds.length}), toggle`}
                            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors ${
                              mine
                                ? 'border-[#C9A26B]/60 bg-[#C9A26B]/18 text-[#F4F1EC]'
                                : 'border-[#26262D] bg-[#0B0B0D] text-[#9E9990] hover:border-[#9E9990]/60'
                            }`}
                          >
                            <span>{emoji}</span>
                            <span className="font-mono text-[11px] tabular-nums">{userIds.length}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {/* Seen receipt on sender's messages */}
                  {isMine && (
                    <div className="mt-1 flex items-center gap-1 text-[11px] text-[#9E9990]">
                      {msg.seenAt ? (
                        <>
                          <CheckCheck className="h-3 w-3 text-[#C9A26B]" aria-hidden="true" />
                          <span>{showSeenText ? 'Seen' : ''}</span>
                          <span className="sr-only">Seen</span>
                        </>
                      ) : (
                        <>
                          <Check className="h-3 w-3" aria-hidden="true" />
                          <span>{showSeenText ? 'Sent' : ''}</span>
                          <span className="sr-only">Sent</span>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
        <div ref={scrollEndRef} />
      </div>

      {/* Composer with mobile safe-area inset */}
      <form
        onSubmit={handleSubmit}
        className="shrink-0 border-t border-[#26262D] bg-[#141418] p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      >
        {error && (
          <p role="alert" className="mb-2 text-xs text-[#F2B8B8]">
            {error}
          </p>
        )}
        <div className="flex items-end gap-2">
          <label htmlFor="chat-message-input" className="sr-only">
            Leave a whisper
          </label>
          <textarea
            id="chat-message-input"
            rows={1}
            value={draft}
            maxLength={1000}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Leave a whisper..."
            className="cinema-scroll max-h-24 min-h-[42px] flex-1 resize-none rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F1EC] placeholder:text-[#9E9990]/60 focus:border-[#C9A26B] focus:outline-none"
          />
          <button
            type="submit"
            disabled={!draft.trim() || sending}
            aria-label="Send whisper"
            className="flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-lg bg-[#C9A26B] text-[#0B0B0D] transition-colors hover:bg-[#D8B580] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] disabled:opacity-40"
          >
            <Send className="h-4 w-4" />
          </button>
        </div>
        {draft.length > 850 && (
          <p className="mt-1 text-right font-mono text-[11px] tabular-nums text-[#9E9990]">
            {draft.length} / 1000
          </p>
        )}
      </form>
    </aside>
  );
}
