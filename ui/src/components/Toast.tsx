import { createContext, useContext, useState, useCallback, useRef, ReactNode, useEffect } from "react";
import { randomId } from "../lib/types";
import { X, Info, AlertCircle, CheckCircle, Clock } from "react-feather";


export type ToastType = "info" | "success" | "error" | "warning";

/** Work done out of work to do. Units are the caller's; only the ratio is shown. */
export interface ToastProgress {
  done: number;
  total: number;
}

/** A button on the toast. Pressing it runs `onClick` and dismisses the toast. */
export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface Toast {
  id: string;
  message: string;
  type: ToastType;
  startTime?: number;
  shimmer?: boolean;
  progress?: ToastProgress;
  action?: ToastAction;
}

/** An identical auto-dismissing toast raised again within this window is the
 *  same notice, not a new one: the caller gets the existing toast's id. */
const RECENT_TOASTS_WINDOW = 1000; // 1 second

/** Surface, border and icon colour per type. Text stays `--text-main` so a
 *  notice has full contrast in either theme; the hue rides on the wash, the
 *  border and the icon. */
const TOAST_STYLES: Record<ToastType, { surface: string; icon: string }> = {
  error: {
    surface: "bg-[var(--accent-red-muted)] border-[var(--accent-red-border)]",
    icon: "text-[var(--accent-red)]",
  },
  success: {
    surface: "bg-[var(--accent-green-muted)] border-[var(--accent-green-border)]",
    icon: "text-[var(--accent-green)]",
  },
  warning: {
    surface: "bg-[var(--accent-amber-muted)] border-[var(--accent-amber-border)]",
    icon: "text-[var(--accent-amber)]",
  },
  info: {
    surface: "bg-[var(--bg-active)] border-[var(--border-main)]",
    icon: "text-[var(--accent-blue)]",
  },
};

interface ToastOptions {
  type?: ToastType;
  duration?: number;
  startTime?: number;
  shimmer?: boolean;
  action?: ToastAction;
}

interface ToastContextType {
  addToast: (message: string, options?: ToastOptions) => string;
  removeToast: (id: string) => void;
  /** Set how far a toast's work has got. Until the first count arrives a
   *  shimmering toast shimmers; after it, it shows a determinate bar. */
  setToastProgress: (id: string, progress: ToastProgress) => void;
  /** Show a persistent "working" toast immediately and return a dismisser to
   *  call once the async action settles. Reusable for any button whose result
   *  toast would otherwise be the first sign anything happened. */
  notifyPending: (message: string) => () => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

export function useToasts() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error("useToasts must be used within a ToastProvider");
  }
  return context;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const recentMessages = useRef<Record<string, { at: number; id: string }>>({});

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const addToast = useCallback((message: string, options: ToastOptions = {}) => {
    const { type = "info", duration = 5000, startTime, shimmer, action } = options;
    const now = Date.now();
    const key = `${type}:${message}`;
    
    // Only auto-dismissing toasts are merged. A persistent one is owned by a
    // caller that removes it by id (notifyPending's dismisser), and two callers
    // sharing one id would have the first dismissal end the second's notice.
    const dedupe = duration > 0;
    if (dedupe) {
      const recent = recentMessages.current[key];
      if (recent && now - recent.at < RECENT_TOASTS_WINDOW) {
        return recent.id;
      }
    }

    const id = randomId();
    setToasts((prev) => [...prev, { id, message, type, startTime, shimmer, action }]);
    if (dedupe) {
      recentMessages.current[key] = { at: now, id };
    }
    
    // Auto-remove if duration > 0
    if (duration > 0) {
      setTimeout(() => {
        removeToast(id);
      }, duration);
    }

    return id;
  }, [removeToast]);

  const setToastProgress = useCallback((id: string, progress: ToastProgress) => {
    setToasts((prev) => prev.map((t) => (t.id === id ? { ...t, progress } : t)));
  }, []);

  const notifyPending = useCallback(
    (message: string) => {
      const id = addToast(message, { type: "info", shimmer: true, duration: 0 });
      return () => removeToast(id);
    },
    [addToast, removeToast],
  );

  return (
    <ToastContext.Provider value={{ addToast, removeToast, setToastProgress, notifyPending }}>
      {children}
      <div
        role="status"
        aria-live="polite"
        className="fixed bottom-4 right-4 z-[200] flex flex-col gap-2 max-w-sm w-full"
      >
        {toasts.map((toast) => (
          <ToastItem key={toast.id} toast={toast} onRemove={removeToast} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

function ToastItem({ toast, onRemove }: { toast: Toast; onRemove: (id: string) => void }) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (toast.startTime === undefined) return;
    const interval = setInterval(() => {
      setElapsed(Math.floor((Date.now() - (toast.startTime || 0)) / 1000));
    }, 1000);
    return () => clearInterval(interval);
  }, [toast.startTime]);

  const formatElapsed = (s: number) => {
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  };

  const percent =
    toast.progress && toast.progress.total > 0
      ? Math.min(100, Math.floor((toast.progress.done / toast.progress.total) * 100))
      : null;

  return (
    <div
      className={`flex flex-col rounded-lg border shadow-lg animate-in slide-in-from-right-4 fade-in duration-300 overflow-hidden text-[var(--text-main)] ${TOAST_STYLES[toast.type].surface}`}
    >
      <div className="flex items-start gap-3 p-3">
        <div className={`mt-0.5 shrink-0 ${TOAST_STYLES[toast.type].icon}`} aria-hidden="true">
          {toast.type === "error" && <AlertCircle size={14} />}
          {toast.type === "success" && <CheckCircle size={14} />}
          {toast.type === "info" && <Info size={14} />}
          {toast.type === "warning" && <AlertCircle size={14} />}
        </div>
        <div className="flex flex-col gap-1 flex-1">
          <p className="text-xs font-medium">{toast.message}</p>
          {toast.startTime !== undefined && (
            <div className="flex items-center gap-1 text-[10px] font-mono opacity-70">
              <Clock size={10} />
              <span>Elapsed: {formatElapsed(elapsed)}</span>
              {percent !== null && <span data-testid="toast-progress-percent">· {percent}%</span>}
            </div>
          )}
          {toast.action && (
            <button
              type="button"
              onClick={() => {
                toast.action?.onClick();
                onRemove(toast.id);
              }}
              className="self-start mt-1 px-2 py-1 rounded text-[11px] font-semibold bg-[var(--accent-blue)] text-white hover:opacity-90 transition-opacity"
            >
              {toast.action.label}
            </button>
          )}
        </div>
        <button
          type="button"
          aria-label="Dismiss notification"
          onClick={() => onRemove(toast.id)}
          className="mt-0.5 text-[var(--text-dim)] hover:text-[var(--text-main)] transition-colors"
        >
          <X size={14} />
        </button>
      </div>
      {percent !== null ? (
        <div
          data-testid="toast-progress-bar"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="h-1.5 w-full relative overflow-hidden bg-[var(--accent-blue-muted)]/60"
        >
          <div
            className="absolute inset-y-0 left-0 bg-[var(--accent-blue)] transition-[width] duration-300"
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : toast.shimmer && (
        <div
          data-testid="toast-shimmer-bar"
          className="h-1.5 w-full relative overflow-hidden bg-[var(--accent-blue-muted)]/60"
        >
          <div className="absolute inset-0 bg-[var(--accent-blue)]/35" />
          <div
            className="absolute inset-y-0 w-1/3 min-w-10 -translate-x-full bg-[linear-gradient(90deg,transparent,rgba(255,255,255,0.9),transparent)]"
            style={{ animation: "shimmer 1.2s ease-in-out infinite" }}
          />
        </div>
      )}
    </div>
  );
}
