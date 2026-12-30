import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      aria-describedby="confirm-dialog-desc"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div className="w-full max-w-md rounded-xl border border-[#26262D] bg-[#141418] p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <h2
            id="confirm-dialog-title"
            className="font-display text-xl font-medium tracking-tight text-[#F4F1EC]"
          >
            {title}
          </h2>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            aria-label="Close dialog"
            className="rounded-lg p-1.5 text-[#9E9990] transition-colors hover:bg-[#1C1C22] hover:text-[#F4F1EC] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <p id="confirm-dialog-desc" className="mt-3 text-sm leading-relaxed text-[#9E9990]">
          {description}
        </p>
        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            ref={cancelBtnRef}
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg border border-[#26262D] px-4 py-2 text-sm font-medium text-[#F4F1EC] transition-colors hover:bg-[#1C1C22] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={`rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] whitespace-nowrap shrink-0 disabled:opacity-50 ${
              destructive
                ? 'bg-[#B43C3C] text-[#F4F1EC] hover:bg-[#C64949]'
                : 'bg-[#C9A26B] text-[#0B0B0D] hover:bg-[#D8B580]'
            }`}
          >
            {busy ? 'Working...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
