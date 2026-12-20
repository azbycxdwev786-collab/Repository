import { Component, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'Unexpected error while loading Dubox Player.',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Dubox UI error:', error, info);
  }

  handleRecover = async () => {
    try {
      if ('caches' in window) {
        const keys = await window.caches.keys();
        await Promise.all(keys.map((k) => window.caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
    } catch {
      // ignore cleanup errors
    }
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#0B0D12] text-slate-100 flex flex-col items-center justify-center p-6 text-center gap-4">
          <div className="w-12 h-12 rounded-2xl bg-[#00D26A] text-[#07140D] flex items-center justify-center font-extrabold text-xl">
            D
          </div>
          <h1 className="text-lg font-bold">Dubox Player needs a quick refresh</h1>
          <p className="text-xs text-slate-400 max-w-sm">{this.state.message}</p>
          <button
            type="button"
            onClick={this.handleRecover}
            className="px-5 py-2.5 rounded-xl bg-[#00D26A] text-[#07140D] font-bold text-sm cursor-pointer"
          >
            Reload Dubox Player
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

if (import.meta.env.PROD) {
  registerSW({ immediate: true });
} else if (typeof window !== 'undefined') {
  if ('caches' in window) {
    window.caches
      .keys()
      .then((keys) => Promise.all(keys.map((k) => window.caches.delete(k))))
      .catch(() => undefined);
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  }
}

createRoot(document.getElementById('root')!).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>
);
