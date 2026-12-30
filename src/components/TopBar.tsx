interface TopBarProps {
  onHome: () => void;
  onOpenRoom: () => void;
  onOpenUpload: () => void;
  hasMovie: boolean;
}

export function TopBar({ onHome, onOpenRoom, onOpenUpload, hasMovie }: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-[#26262D]/80 bg-[#0B0B0D]/92 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
        <button
          type="button"
          onClick={onHome}
          className="font-display text-xl font-medium tracking-tight text-[#F4F1EC] transition-colors hover:text-[#D8B580] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] whitespace-nowrap shrink-0"
        >
          Everframe
        </button>

        <button
          type="button"
          onClick={hasMovie ? onOpenRoom : onOpenUpload}
          className="rounded-lg bg-[#C9A26B] px-4 py-2.5 text-sm font-medium text-[#0B0B0D] transition-colors hover:bg-[#D8B580] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] whitespace-nowrap shrink-0"
        >
          {hasMovie ? 'Our little corner' : 'Bring a movie'}
        </button>
      </div>
    </header>
  );
}
